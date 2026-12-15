import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { execFile, spawn } from 'child_process';
import crypto from 'crypto';
import type { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import {
  buildSafePublicError,
  loadProductionConfig,
  type StorageHealthReport,
} from './productionConfig.ts';

const execFileAsync = promisify(execFile);

/**
 * Ephemeral temporary server storage directories for active uploads & FFmpeg job processing.
 * IMPORTANT: Never treat temporary server disk storage as permanent user storage.
 * Future Phase (Cloudflare R2 + PostgreSQL) will persist user media blobs in R2 object storage.
 */
const initialConfig = loadProductionConfig();
export const MEDIA_DIR = path.join(initialConfig.mediaTempDir, 'nihongo_studio_media');
export const JOBS_DIR = path.join(initialConfig.mediaTempDir, 'nihongo_studio_jobs');

let lastCleanupAt: string | null = null;
let lastCleanupRemovedCount = 0;

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB streaming cap
const CHUNK_DURATION_SECONDS = 240; // 4 minutes per chunk (~7.6k audio tokens, 5 chunks for 19:14)
const CHUNK_OVERLAP_SECONDS = 8; // 8 seconds overlap between adjacent chunks
const MAX_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB safe request limit per chunk
const UPLOAD_SLICE_BYTES = 8 * 1024 * 1024; // 8 MB per HTTP upload slice (well below Cloud Run 32 MiB limit)
const INLINE_THRESHOLD_BYTES = 10 * 1024 * 1024; // 10 MB

const ALLOWED_EXTENSIONS = new Set([
  '.mp4',
  '.webm',
  '.m4v',
  '.mov',
  '.mkv',
  '.mp3',
  '.m4a',
  '.wav',
  '.aac',
  '.ogg',
  '.flac',
  '.opus',
]);

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;

export interface StoredMediaMeta {
  mediaKey: string;
  fileName: string;
  ext: string;
  mimeType: string;
  sizeBytes: number;
  durationSeconds: number;
  hasAudio: boolean;
  hasVideo: boolean;
  filePath: string;
  extractedAudioPath?: string;
  createdAt: string;
}

export interface ChunkSentenceItem {
  sentenceId: string;
  japanese: string;
  hiragana: string;
  romaji: string;
  burmese: string;
  startTime: number | null;
  endTime: number | null;
  timestampsAvailable: boolean;
  confidence?: number;
}

export interface ChunkRecord {
  index: number;
  startOffset: number;
  endOffset: number;
  duration: number;
  fileName: string;
  filePath: string;
  sizeBytes: number;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  error?: string;
  sentences?: ChunkSentenceItem[];
}

export interface JobManifest {
  jobId: string;
  mediaKey: string;
  originalFileName: string;
  totalDurationSeconds: number;
  extractedAudioPath: string;
  extractedAudioSizeBytes: number;
  chunkDurationSeconds: number;
  overlapSeconds: number;
  chunks: ChunkRecord[];
  updatedAt: string;
}

function ensureStorageDirs(mediaDir = MEDIA_DIR, jobsDir = JOBS_DIR): void {
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.mkdirSync(jobsDir, { recursive: true });
}

export async function cleanupExpiredTempStorage(options?: {
  mediaDir?: string;
  jobsDir?: string;
  ttlHours?: number;
  nowMs?: number;
}): Promise<{ removedCount: number; inspectedCount: number; errors: number }> {
  const runtimeCfg = loadProductionConfig();
  const mediaDir = options?.mediaDir ?? MEDIA_DIR;
  const jobsDir = options?.jobsDir ?? JOBS_DIR;
  const ttlHours = options?.ttlHours ?? runtimeCfg.mediaTempTtlHours;
  const nowMs = options?.nowMs ?? Date.now();
  const cutoffMs = nowMs - ttlHours * 60 * 60 * 1000;

  let removedCount = 0;
  let inspectedCount = 0;
  let errors = 0;

  const isExpired = (mtimeMs: number) => mtimeMs < cutoffMs;

  if (fs.existsSync(mediaDir)) {
    const entries = await fs.promises.readdir(mediaDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      inspectedCount += 1;
      const fullPath = path.join(mediaDir, entry.name);
      try {
        const stat = await fs.promises.stat(fullPath);
        if (entry.isDirectory()) {
          if (isExpired(stat.mtimeMs)) {
            await fs.promises.rm(fullPath, { recursive: true, force: true });
            removedCount += 1;
          }
          continue;
        }
        if (isExpired(stat.mtimeMs)) {
          if (entry.name.endsWith('.json') && entry.name.startsWith('m_')) {
            try {
              const rawMeta = JSON.parse(await fs.promises.readFile(fullPath, 'utf8')) as {
                filePath?: string;
                extractedAudioPath?: string;
              };
              if (rawMeta.filePath && path.dirname(rawMeta.filePath) === path.resolve(mediaDir)) {
                await fs.promises.unlink(rawMeta.filePath).catch(() => {});
              }
              if (rawMeta.extractedAudioPath && fs.existsSync(rawMeta.extractedAudioPath)) {
                await fs.promises.unlink(rawMeta.extractedAudioPath).catch(() => {});
              }
            } catch {
              // Best-effort linked file cleanup
            }
          }
          await fs.promises.unlink(fullPath).catch(() => {});
          removedCount += 1;
        }
      } catch (statOrCleanErr) {
        const errCode = (statOrCleanErr as NodeJS.ErrnoException)?.code;
        if (errCode !== 'ENOENT') {
          errors += 1;
        }
      }
    }
  }

  if (fs.existsSync(jobsDir)) {
    const entries = await fs.promises.readdir(jobsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      inspectedCount += 1;
      const fullPath = path.join(jobsDir, entry.name);
      try {
        let activityMtimeMs = (await fs.promises.stat(fullPath)).mtimeMs;
        if (entry.isDirectory()) {
          const manifestPath = path.join(fullPath, 'manifest.json');
          if (fs.existsSync(manifestPath)) {
            const manifestStat = await fs.promises.stat(manifestPath).catch(() => null);
            if (manifestStat) {
              activityMtimeMs = Math.max(activityMtimeMs, manifestStat.mtimeMs);
            }
          }
          if (isExpired(activityMtimeMs)) {
            await fs.promises.rm(fullPath, { recursive: true, force: true });
            removedCount += 1;
          }
        } else if (isExpired(activityMtimeMs)) {
          await fs.promises.unlink(fullPath).catch(() => {});
          removedCount += 1;
        }
      } catch (statOrCleanErr) {
        const errCode = (statOrCleanErr as NodeJS.ErrnoException)?.code;
        if (errCode !== 'ENOENT') {
          errors += 1;
        }
      }
    }
  }

  if (!options?.mediaDir && !options?.jobsDir) {
    lastCleanupAt = new Date(nowMs).toISOString();
    lastCleanupRemovedCount = removedCount;
  }

  return { removedCount, inspectedCount, errors };
}

export function startTempStorageCleanupScheduler(ttlHours?: number): () => void {
  const resolvedTtl = ttlHours ?? loadProductionConfig().mediaTempTtlHours;
  void cleanupExpiredTempStorage({ ttlHours: resolvedTtl }).catch(() => {});
  const timer = setInterval(() => {
    void cleanupExpiredTempStorage({ ttlHours: resolvedTtl }).catch(() => {});
  }, 60 * 60 * 1000);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}

export async function getTempStorageHealth(options?: {
  mediaDir?: string;
  jobsDir?: string;
  ttlHours?: number;
}): Promise<StorageHealthReport> {
  const cfg = loadProductionConfig();
  const mediaDir = options?.mediaDir ?? MEDIA_DIR;
  const jobsDir = options?.jobsDir ?? JOBS_DIR;
  const ttlHours = options?.ttlHours ?? cfg.mediaTempTtlHours;

  let mediaDirReady = false;
  let jobsDirReady = false;
  let activeMediaFiles = 0;
  let pendingUploads = 0;
  let activeJobs = 0;

  try {
    await fs.promises.mkdir(mediaDir, { recursive: true });
    await fs.promises.access(mediaDir, fs.constants.W_OK | fs.constants.R_OK);
    mediaDirReady = true;
    const mediaEntries = await fs.promises.readdir(mediaDir, { withFileTypes: true });
    for (const entry of mediaEntries) {
      if (entry.isFile() && entry.name.startsWith('m_') && entry.name.endsWith('.json')) {
        activeMediaFiles += 1;
      } else if (entry.isFile() && entry.name.endsWith('.upload.json')) {
        pendingUploads += 1;
      }
    }
  } catch {
    mediaDirReady = false;
  }

  try {
    await fs.promises.mkdir(jobsDir, { recursive: true });
    await fs.promises.access(jobsDir, fs.constants.W_OK | fs.constants.R_OK);
    jobsDirReady = true;
    const jobEntries = await fs.promises.readdir(jobsDir, { withFileTypes: true });
    activeJobs = jobEntries.filter((e) => e.isDirectory()).length;
  } catch {
    jobsDirReady = false;
  }

  return {
    mode: cfg.storageMode,
    persistent: false,
    writable: mediaDirReady && jobsDirReady,
    mediaDirReady,
    jobsDirReady,
    ttlHours,
    activeMediaFiles,
    pendingUploads,
    activeJobs,
    lastCleanupAt,
    lastCleanupRemovedCount,
  };
}

function assertSafeId(id: string, label: string): string {
  if (!SAFE_ID_REGEX.test(id)) {
    throw new Error(`Invalid ${label}.`);
  }
  return id;
}

function resolveInside(rootDir: string, fileName: string): string {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(root, fileName);
  if (!resolved.startsWith(root + path.sep)) {
    throw new Error('Unsafe path resolution blocked.');
  }
  return resolved;
}

function inferMimeFromExtension(ext: string, fallbackMime?: string): string {
  switch (ext.toLowerCase()) {
    case '.mp4':
      return 'video/mp4';
    case '.m4v':
      return 'video/x-m4v';
    case '.webm':
      return fallbackMime?.startsWith('audio/') ? 'audio/webm' : 'video/webm';
    case '.mov':
      return 'video/quicktime';
    case '.mkv':
      return 'video/x-matroska';
    case '.mp3':
      return 'audio/mpeg';
    case '.m4a':
      return 'audio/mp4';
    case '.wav':
      return 'audio/wav';
    case '.aac':
      return 'audio/aac';
    case '.ogg':
      return 'audio/ogg';
    case '.flac':
      return 'audio/flac';
    case '.opus':
      return 'audio/opus';
    default:
      return fallbackMime || 'application/octet-stream';
  }
}

async function checkDiskHeadroom(dirPath: string, neededBytes: number): Promise<{
  ok: boolean;
  availableBytes: number;
}> {
  try {
    const stats = await fs.promises.statfs(dirPath);
    const availableBytes = Number(stats.bavail) * Number(stats.bsize);
    const requiredWithBuffer = Math.max(neededBytes * 1.25, 0) + 64 * 1024 * 1024;
    return {
      ok: availableBytes >= requiredWithBuffer,
      availableBytes,
    };
  } catch {
    return { ok: true, availableBytes: Number.MAX_SAFE_INTEGER };
  }
}

export async function probeMediaWithFFprobe(filePath: string): Promise<{
  durationSeconds: number;
  hasAudio: boolean;
  hasVideo: boolean;
}> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { shell: false, maxBuffer: 4 * 1024 * 1024 }
  );

  const parsed = JSON.parse(stdout || '{}') as {
    format?: { duration?: string };
    streams?: Array<{ codec_type?: string; duration?: string }>;
  };

  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const hasAudio = streams.some((s) => s.codec_type === 'audio');
  const hasVideo = streams.some((s) => s.codec_type === 'video');

  let duration = Number(parsed.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) {
    for (const s of streams) {
      const sd = Number(s.duration);
      if (Number.isFinite(sd) && sd > 0) {
        duration = sd;
        break;
      }
    }
  }

  return {
    durationSeconds: Number.isFinite(duration) && duration > 0 ? Number(duration.toFixed(2)) : 0,
    hasAudio,
    hasVideo,
  };
}

function runFFmpegAudioExtract(
  inputPath: string,
  outputPath: string,
  totalDurationSeconds: number,
  onProgressPercent?: (pct: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = [
      '-y',
      '-i',
      inputPath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '32k',
      '-progress',
      'pipe:1',
      '-nostats',
      outputPath,
    ];

    const proc = spawn('ffmpeg', args, { shell: false });
    let stderrTail = '';
    let lastReportedPct = -1;

    proc.stdout.on('data', (chunk: Buffer) => {
      if (!onProgressPercent || totalDurationSeconds <= 0) return;
      const text = chunk.toString('utf8');
      const match = text.match(/out_time_ms=(\d+)/g);
      if (match && match.length > 0) {
        const lastToken = match[match.length - 1];
        const outMicros = Number(lastToken.split('=')[1]);
        if (Number.isFinite(outMicros)) {
          const pct = Math.min(99, Math.max(0, Math.round((outMicros / 1_000_000 / totalDurationSeconds) * 100)));
          if (pct - lastReportedPct >= 5) {
            lastReportedPct = pct;
            onProgressPercent(pct);
          }
        }
      }
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
    });

    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0) {
        onProgressPercent?.(100);
        resolve();
      } else {
        reject(new Error(`FFmpeg audio extraction failed (exit ${code}): ${stderrTail.trim() || 'Unknown FFmpeg error'}`));
      }
    });
  });
}

function runFFmpegChunkSlice(
  inputAudioPath: string,
  outputChunkPath: string,
  startOffsetSeconds: number,
  durationSeconds: number
): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = [
      '-y',
      '-ss',
      startOffsetSeconds.toFixed(2),
      '-t',
      durationSeconds.toFixed(2),
      '-i',
      inputAudioPath,
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '32k',
      outputChunkPath,
    ];

    const proc = spawn('ffmpeg', args, { shell: false });
    let stderrTail = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1500);
    });
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg chunk split failed (exit ${code}): ${stderrTail.trim()}`));
    });
  });
}

export async function handleMediaUploadStream(req: Request, res: Response): Promise<void> {
  ensureStorageDirs();

  let rawFileName = 'uploaded_video.webm';
  try {
    rawFileName = decodeURIComponent(String(req.headers['x-file-name'] || 'uploaded_video.webm'));
  } catch {
    rawFileName = 'uploaded_video.webm';
  }
  const safeBaseName = path.basename(rawFileName).replace(/[^\w.\-()\s\u3000-\u9faf]/g, '_') || 'media.webm';
  const ext = path.extname(safeBaseName).toLowerCase() || '.webm';

  if (!ALLOWED_EXTENSIONS.has(ext)) {
    res.status(400).json({
      error: `Unsupported format (${ext}). Supported formats: MP4, WEBM, M4V, MOV, MKV, MP3, M4A, WAV, AAC, OGG, FLAC.`,
    });
    return;
  }

  const contentLengthHeader = Number(req.headers['content-length'] || 0);
  if (contentLengthHeader > MAX_UPLOAD_BYTES) {
    res.status(413).json({ error: 'File exceeds the 2 GB server upload limit.' });
    return;
  }

  const spaceCheck = await checkDiskHeadroom(MEDIA_DIR, contentLengthHeader);
  if (!spaceCheck.ok) {
    const availMb = (spaceCheck.availableBytes / (1024 * 1024)).toFixed(1);
    res.status(507).json({
      error: `Insufficient server storage space (${availMb} MB available). Please free up space or try a smaller file.`,
    });
    return;
  }

  const mediaKey = `m_${crypto.randomUUID().replace(/-/g, '')}`;
  const targetFilePath = resolveInside(MEDIA_DIR, `${mediaKey}${ext}`);
  const metaPath = resolveInside(MEDIA_DIR, `${mediaKey}.json`);
  const rawMime = String(req.headers['x-mime-type'] || req.headers['content-type'] || '');
  const mimeType = inferMimeFromExtension(
    ext,
    rawMime.split(';')[0].trim().toLowerCase()
  );

  let receivedBytes = 0;
  let aborted = false;
  let finished = false;
  const writeStream = fs.createWriteStream(targetFilePath);
  const isProd = loadProductionConfig().isProduction;

  const cleanupTemp = () => {
    fs.promises.unlink(targetFilePath).catch(() => {});
    fs.promises.unlink(metaPath).catch(() => {});
  };

  req.on('data', (chunk: Buffer) => {
    if (aborted) return;
    receivedBytes += chunk.length;
    if (receivedBytes > MAX_UPLOAD_BYTES) {
      aborted = true;
      writeStream.destroy();
      cleanupTemp();
      if (!res.headersSent) {
        res.status(413).json({ error: 'Upload stream exceeded the 2 GB size limit.' });
      }
      req.destroy();
    }
  });

  req.on('aborted', () => {
    aborted = true;
    writeStream.destroy();
    cleanupTemp();
  });

  req.on('close', () => {
    if (!finished && !aborted) {
      aborted = true;
      writeStream.destroy();
      cleanupTemp();
    }
  });

  writeStream.on('error', (err) => {
    aborted = true;
    cleanupTemp();
    if (!res.headersSent) {
      res.status(500).json({
        error: buildSafePublicError(err, 'Failed to write uploaded media to disk.', isProd),
      });
    }
  });

  req.pipe(writeStream);

  writeStream.on('finish', async () => {
    finished = true;
    if (aborted) return;
    if (receivedBytes === 0) {
      cleanupTemp();
      res.status(400).json({ error: 'Uploaded file is empty.' });
      return;
    }

    try {
      const probe = await probeMediaWithFFprobe(targetFilePath);
      if (!probe.hasAudio) {
        cleanupTemp();
        res.status(400).json({
          error: 'No audio track was detected in this file. Please choose a video or audio file containing spoken audio.',
        });
        return;
      }

      const meta: StoredMediaMeta = {
        mediaKey,
        fileName: safeBaseName,
        ext,
        mimeType,
        sizeBytes: receivedBytes,
        durationSeconds: probe.durationSeconds,
        hasAudio: probe.hasAudio,
        hasVideo: probe.hasVideo,
        filePath: targetFilePath,
        createdAt: new Date().toISOString(),
      };

      await fs.promises.writeFile(metaPath, JSON.stringify(meta, null, 2));
      res.json({
        mediaKey,
        fileName: safeBaseName,
        mimeType,
        sizeBytes: receivedBytes,
        durationSeconds: probe.durationSeconds,
        hasAudio: probe.hasAudio,
        hasVideo: probe.hasVideo,
      });
    } catch (err) {
      cleanupTemp();
      res.status(400).json({
        error: buildSafePublicError(err, 'Unable to inspect media container with FFprobe.', isProd),
      });
    }
  });
}

export interface PendingUploadMeta {
  uploadId: string;
  fileName: string;
  ext: string;
  mimeType: string;
  totalSizeBytes: number;
  chunkSizeBytes: number;
  partPath: string;
  createdAt: string;
}

export async function handleMediaUploadInit(req: Request, res: Response): Promise<void> {
  ensureStorageDirs();
  try {
    const rawFileName = String(req.body?.fileName || 'uploaded_video.webm');
    const safeBaseName =
      path.basename(rawFileName).replace(/[^\w.\-()\s\u3000-\u9faf]/g, '_') || 'media.webm';
    const ext = path.extname(safeBaseName).toLowerCase() || '.webm';

    if (!ALLOWED_EXTENSIONS.has(ext)) {
      res.status(400).json({
        error: `Unsupported format (${ext}). Supported formats: MP4, WEBM, M4V, MOV, MKV, MP3, M4A, WAV, AAC, OGG, FLAC.`,
      });
      return;
    }

    const totalSizeBytes = Number(req.body?.totalSizeBytes || 0);
    if (!Number.isFinite(totalSizeBytes) || totalSizeBytes <= 0) {
      res.status(400).json({ error: 'Invalid file size for chunked upload.' });
      return;
    }
    if (totalSizeBytes > MAX_UPLOAD_BYTES) {
      res.status(413).json({ error: 'File exceeds the 2 GB server upload limit.' });
      return;
    }

    const spaceCheck = await checkDiskHeadroom(MEDIA_DIR, totalSizeBytes);
    if (!spaceCheck.ok) {
      const availMb = (spaceCheck.availableBytes / (1024 * 1024)).toFixed(1);
      res.status(507).json({
        error: `Insufficient server storage space (${availMb} MB available). Please free up space or try a smaller file.`,
      });
      return;
    }

    const uploadId = `u_${crypto.randomUUID().replace(/-/g, '')}`;
    const partPath = resolveInside(MEDIA_DIR, `${uploadId}.part`);
    const uploadMetaPath = resolveInside(MEDIA_DIR, `${uploadId}.upload.json`);
    const rawMime = String(req.body?.mimeType || '');
    const mimeType = inferMimeFromExtension(
      ext,
      rawMime.split(';')[0].trim().toLowerCase()
    );

    await fs.promises.writeFile(partPath, Buffer.alloc(0));
    const uploadMeta: PendingUploadMeta = {
      uploadId,
      fileName: safeBaseName,
      ext,
      mimeType,
      totalSizeBytes,
      chunkSizeBytes: UPLOAD_SLICE_BYTES,
      partPath,
      createdAt: new Date().toISOString(),
    };
    await fs.promises.writeFile(uploadMetaPath, JSON.stringify(uploadMeta, null, 2));

    res.json({
      uploadId,
      chunkSizeBytes: UPLOAD_SLICE_BYTES,
    });
  } catch (err) {
    res.status(500).json({
      error: buildSafePublicError(
        err,
        'Failed to initialize chunked media upload.',
        loadProductionConfig().isProduction
      ),
    });
  }
}

export async function handleMediaUploadChunk(req: Request, res: Response): Promise<void> {
  ensureStorageDirs();
  try {
    const uploadId = assertSafeId(String(req.headers['x-upload-id'] || ''), 'uploadId');
    const chunkIndex = Number(req.headers['x-chunk-index']);
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
      res.status(400).json({ error: 'Invalid x-chunk-index header.' });
      return;
    }

    const uploadMetaPath = resolveInside(MEDIA_DIR, `${uploadId}.upload.json`);
    let uploadMeta: PendingUploadMeta;
    try {
      uploadMeta = JSON.parse(await fs.promises.readFile(uploadMetaPath, 'utf8')) as PendingUploadMeta;
    } catch {
      res.status(404).json({ error: 'Upload session not found or expired.' });
      return;
    }

    const chunkBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (chunkBuffer.length === 0) {
      res.status(400).json({ error: 'Empty upload chunk received.' });
      return;
    }
    if (chunkBuffer.length > uploadMeta.chunkSizeBytes + 1024) {
      res.status(413).json({ error: 'Upload slice exceeds server chunk limit.' });
      return;
    }

    const offset = chunkIndex * uploadMeta.chunkSizeBytes;
    if (offset + chunkBuffer.length > uploadMeta.totalSizeBytes + 1024) {
      res.status(413).json({ error: 'Upload chunk exceeds declared total file size.' });
      return;
    }

    const fh = await fs.promises.open(uploadMeta.partPath, 'r+');
    try {
      await fh.write(chunkBuffer, 0, chunkBuffer.length, offset);
    } finally {
      await fh.close();
    }

    res.json({
      ok: true,
      chunkIndex,
      bytesWritten: chunkBuffer.length,
    });
  } catch (err) {
    res.status(400).json({
      error: buildSafePublicError(
        err,
        'Failed to write media upload chunk.',
        loadProductionConfig().isProduction
      ),
    });
  }
}

export async function handleMediaUploadComplete(req: Request, res: Response): Promise<void> {
  ensureStorageDirs();
  let partPathToCleanup: string | null = null;
  let uploadMetaPathToCleanup: string | null = null;

  try {
    const uploadId = assertSafeId(String(req.body?.uploadId || ''), 'uploadId');
    const uploadMetaPath = resolveInside(MEDIA_DIR, `${uploadId}.upload.json`);
    uploadMetaPathToCleanup = uploadMetaPath;

    let uploadMeta: PendingUploadMeta;
    try {
      uploadMeta = JSON.parse(await fs.promises.readFile(uploadMetaPath, 'utf8')) as PendingUploadMeta;
    } catch {
      res.status(404).json({ error: 'Upload session not found.' });
      return;
    }

    partPathToCleanup = uploadMeta.partPath;
    const stat = await fs.promises.stat(uploadMeta.partPath);
    if (stat.size === 0) {
      await fs.promises.unlink(uploadMeta.partPath).catch(() => {});
      await fs.promises.unlink(uploadMetaPath).catch(() => {});
      res.status(400).json({ error: 'Uploaded file is empty.' });
      return;
    }

    const mediaKey = `m_${crypto.randomUUID().replace(/-/g, '')}`;
    const targetFilePath = resolveInside(MEDIA_DIR, `${mediaKey}${uploadMeta.ext}`);
    const metaPath = resolveInside(MEDIA_DIR, `${mediaKey}.json`);

    await fs.promises.rename(uploadMeta.partPath, targetFilePath);
    await fs.promises.unlink(uploadMetaPath).catch(() => {});
    partPathToCleanup = targetFilePath;

    const probe = await probeMediaWithFFprobe(targetFilePath);
    if (!probe.hasAudio) {
      await fs.promises.unlink(targetFilePath).catch(() => {});
      res.status(400).json({
        error: 'No audio track was detected in this file. Please choose a video or audio file containing spoken audio.',
      });
      return;
    }

    const meta: StoredMediaMeta = {
      mediaKey,
      fileName: uploadMeta.fileName,
      ext: uploadMeta.ext,
      mimeType: uploadMeta.mimeType,
      sizeBytes: stat.size,
      durationSeconds: probe.durationSeconds,
      hasAudio: probe.hasAudio,
      hasVideo: probe.hasVideo,
      filePath: targetFilePath,
      createdAt: new Date().toISOString(),
    };

    await fs.promises.writeFile(metaPath, JSON.stringify(meta, null, 2));
    res.json({
      mediaKey,
      fileName: uploadMeta.fileName,
      mimeType: uploadMeta.mimeType,
      sizeBytes: stat.size,
      durationSeconds: probe.durationSeconds,
      hasAudio: probe.hasAudio,
      hasVideo: probe.hasVideo,
    });
  } catch (err) {
    if (partPathToCleanup) {
      await fs.promises.unlink(partPathToCleanup).catch(() => {});
    }
    if (uploadMetaPathToCleanup) {
      await fs.promises.unlink(uploadMetaPathToCleanup).catch(() => {});
    }
    res.status(400).json({
      error: buildSafePublicError(
        err,
        'Unable to inspect or finalize uploaded media container.',
        loadProductionConfig().isProduction
      ),
    });
  }
}

export async function handleMediaHead(req: Request, res: Response): Promise<void> {
  try {
    const mediaKey = assertSafeId(String(req.params.mediaKey || ''), 'mediaKey');
    const meta = await readMediaMeta(mediaKey);
    if (!meta) {
      res.status(404).end();
      return;
    }
    const stat = await fs.promises.stat(meta.filePath).catch(() => null);
    if (!stat) {
      res.status(404).end();
      return;
    }
    res.status(200);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', meta.mimeType);
    res.setHeader('Content-Length', String(stat.size));
    res.end();
  } catch {
    res.status(400).end();
  }
}

async function readMediaMeta(mediaKey: string): Promise<StoredMediaMeta | null> {
  const safeKey = assertSafeId(mediaKey, 'mediaKey');
  const metaPath = resolveInside(MEDIA_DIR, `${safeKey}.json`);
  try {
    const raw = await fs.promises.readFile(metaPath, 'utf8');
    return JSON.parse(raw) as StoredMediaMeta;
  } catch {
    return null;
  }
}

export async function handleMediaStreamGet(req: Request, res: Response): Promise<void> {
  try {
    const mediaKey = assertSafeId(String(req.params.mediaKey || ''), 'mediaKey');
    const meta = await readMediaMeta(mediaKey);
    if (!meta) {
      res.status(404).json({ error: 'Media file not found on server.' });
      return;
    }

    const useExtractedAudio = req.query.track === 'audio' && meta.extractedAudioPath;
    const targetPath = useExtractedAudio ? meta.extractedAudioPath! : meta.filePath;
    const contentType = useExtractedAudio ? 'audio/mpeg' : meta.mimeType;

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(targetPath);
    } catch {
      res.status(404).json({ error: 'Stored media file is missing from disk.' });
      return;
    }

    const fileSize = stat.size;
    const range = req.headers.range;

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, max-age=3600');

    if (range) {
      const match = range.match(/^bytes=(\d*)-(\d*)$/);
      if (!match) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
        return;
      }
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(fileSize - 1, Number(match[2])) : fileSize - 1;

      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= fileSize) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
        return;
      }

      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      res.setHeader('Content-Length', String(chunkSize));
      const stream = fs.createReadStream(targetPath, { start, end });
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
      });
      stream.pipe(res);
      return;
    }

    res.status(200);
    res.setHeader('Content-Length', String(fileSize));
    const stream = fs.createReadStream(targetPath);
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
    });
    stream.pipe(res);
  } catch (err) {
    res.status(400).json({
      error: buildSafePublicError(
        err,
        'Invalid media request.',
        loadProductionConfig().isProduction
      ),
    });
  }
}

export async function handleMediaDelete(req: Request, res: Response): Promise<void> {
  try {
    const mediaKey = assertSafeId(String(req.params.mediaKey || ''), 'mediaKey');
    const meta = await readMediaMeta(mediaKey);
    if (meta) {
      await fs.promises.unlink(meta.filePath).catch(() => {});
      if (meta.extractedAudioPath) {
        await fs.promises.unlink(meta.extractedAudioPath).catch(() => {});
      }
    }
    const metaPath = resolveInside(MEDIA_DIR, `${mediaKey}.json`);
    await fs.promises.unlink(metaPath).catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({
      error: buildSafePublicError(err, 'Invalid mediaKey.', loadProductionConfig().isProduction),
    });
  }
}

// --- Overlap Deduplication & Sentence Alignment ---

function normalizeJapaneseForDedup(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s。．.、，,！!？?「」『』（）()・…〜~\-—―ー]/g, '');
}

function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const bigramsA = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) || 0) + 1);
  }
  let matches = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const count = bigramsA.get(bg) || 0;
    if (count > 0) {
      matches++;
      bigramsA.set(bg, count - 1);
    }
  }
  return (2 * matches) / (a.length - 1 + (b.length - 1));
}

function isDuplicateOverlapSentence(prev: ChunkSentenceItem, curr: ChunkSentenceItem): boolean {
  const normPrev = normalizeJapaneseForDedup(prev.japanese);
  const normCurr = normalizeJapaneseForDedup(curr.japanese);
  if (!normPrev || !normCurr) return false;

  const timesClose =
    prev.startTime === null ||
    curr.startTime === null ||
    Math.abs(prev.startTime - curr.startTime) <= 10.5 ||
    (prev.endTime !== null && curr.startTime <= prev.endTime + 2.5 && curr.startTime >= prev.startTime - 2.5);

  if (!timesClose) return false;

  if (normPrev === normCurr) return true;
  const minLen = Math.min(normPrev.length, normCurr.length);
  if (minLen >= 4 && (normPrev.includes(normCurr) || normCurr.includes(normPrev))) {
    return true;
  }
  return diceSimilarity(normPrev, normCurr) >= 0.72;
}

export function mergeChunkTranscripts(chunks: ChunkRecord[]): {
  sentences: ChunkSentenceItem[];
  timestampsAvailable: boolean;
} {
  const sortedChunks = [...chunks].sort((a, b) => a.index - b.index);
  const merged: ChunkSentenceItem[] = [];

  for (let cIdx = 0; cIdx < sortedChunks.length; cIdx++) {
    const chunk = sortedChunks[cIdx];
    const items = chunk.sentences ?? [];
    const prevChunk = cIdx > 0 ? sortedChunks[cIdx - 1] : null;
    const overlapZoneEnd = prevChunk ? prevChunk.endOffset + 4 : -1;
    const prevMergedCountAtSeam = merged.length;

    for (let sIdx = 0; sIdx < items.length; sIdx++) {
      const candidate = { ...items[sIdx] };

      const inOverlapWindow =
        prevChunk !== null &&
        (sIdx < 4 ||
          (candidate.startTime !== null && candidate.startTime <= overlapZoneEnd));

      if (inOverlapWindow && merged.length > 0) {
        const tailStart = Math.max(0, prevMergedCountAtSeam - 5);
        let duplicateIndex = -1;
        for (let mIdx = tailStart; mIdx < merged.length; mIdx++) {
          const existing = merged[mIdx];
          if (isDuplicateOverlapSentence(existing, candidate)) {
            duplicateIndex = mIdx;
            break;
          }
          // Seam guard: first sentences of current chunk vs last sentences of previous chunk
          if (sIdx < 4 && mIdx < prevMergedCountAtSeam) {
            const normPrev = normalizeJapaneseForDedup(existing.japanese);
            const normCurr = normalizeJapaneseForDedup(candidate.japanese);
            const sim = diceSimilarity(normPrev, normCurr);
            const isAtTightSeam = sIdx < 3 && mIdx >= Math.max(0, prevMergedCountAtSeam - 3);
            const prevHasRepeatedTime =
              mIdx > 0 &&
              existing.startTime !== null &&
              merged[mIdx - 1].startTime === existing.startTime;
            if (
              normPrev &&
              normCurr &&
              ((isAtTightSeam && (normPrev === normCurr || sim >= 0.85)) ||
                ((normPrev === normCurr || sim >= 0.82) &&
                  (prevHasRepeatedTime || existing.startTime === null || candidate.startTime === null)))
            ) {
              duplicateIndex = mIdx;
              break;
            }
          }
        }

        if (duplicateIndex !== -1) {
          const existing = merged[duplicateIndex];
          const existingHasRepeatedTime =
            duplicateIndex > 0 &&
            existing.startTime !== null &&
            merged[duplicateIndex - 1].startTime === existing.startTime;
          const candidateInSeam =
            prevChunk !== null &&
            candidate.startTime !== null &&
            candidate.startTime >= chunk.startOffset - 1 &&
            candidate.startTime <= prevChunk.endOffset + 2;
          const existingInSeam =
            prevChunk !== null &&
            existing.startTime !== null &&
            existing.startTime >= chunk.startOffset - 1 &&
            existing.startTime <= prevChunk.endOffset + 2;
          const candidateLen = normalizeJapaneseForDedup(candidate.japanese).length;
          const existingLen = normalizeJapaneseForDedup(existing.japanese).length;
          // Prefer seam-aligned timestamp, non-collapsed timestamp, or longer unclipped sentence
          if (
            (candidateInSeam && !existingInSeam) ||
            existingHasRepeatedTime ||
            candidateLen > existingLen
          ) {
            merged[duplicateIndex] = candidate;
          }
          continue;
        }
      }

      // Ensure monotonic ordering when timestamps exist
      if (merged.length > 0) {
        const prev = merged[merged.length - 1];
        if (
          candidate.timestampsAvailable &&
          candidate.startTime !== null &&
          candidate.endTime !== null &&
          prev.startTime !== null &&
          candidate.startTime < prev.startTime
        ) {
          const clampedStart = prev.startTime;
          candidate.startTime = clampedStart;
          if (candidate.endTime <= clampedStart) {
            candidate.endTime = Number((clampedStart + 0.8).toFixed(2));
          }
        }
      }

      merged.push(candidate);
    }
  }

  const reindexed = merged.map((item, idx) => ({
    ...item,
    sentenceId: `s${String(idx + 1).padStart(3, '0')}`,
  }));

  return {
    sentences: reindexed,
    timestampsAvailable: reindexed.some((s) => s.timestampsAvailable),
  };
}

function summarizeChunks(chunks: ChunkRecord[]) {
  return chunks.map((c) => ({
    index: c.index,
    startOffset: c.startOffset,
    endOffset: c.endOffset,
    status: c.status,
    error: c.error,
    sentenceCount: c.sentences?.length,
  }));
}

function getChunkStats(chunks: ChunkRecord[], currentOneBased: number) {
  return {
    current: currentOneBased,
    total: chunks.length,
    completed: chunks.filter((c) => c.status === 'completed').length,
    failed: chunks.filter((c) => c.status === 'failed').length,
  };
}

function parseSecondsToken(token: unknown): number | null {
  if (typeof token === 'number') {
    return Number.isFinite(token) && token >= 0 ? Number(token.toFixed(2)) : null;
  }
  if (typeof token !== 'string') return null;
  const clean = token.trim().replace(/s$/i, '');
  if (!clean || /unavailable|unknown|n\/a/i.test(clean)) return null;
  if (clean.includes(':')) {
    const parts = clean.split(':').map((p) => Number(p));
    if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
    if (parts.length === 2) return Number((parts[0] * 60 + parts[1]).toFixed(2));
    if (parts.length === 3) return Number((parts[0] * 3600 + parts[1] * 60 + parts[2]).toFixed(2));
    return null;
  }
  const num = Number(clean);
  return Number.isFinite(num) && num >= 0 ? Number(num.toFixed(2)) : null;
}

async function transcribeSingleChunk(
  chunk: ChunkRecord,
  ai: GoogleGenAI,
  v1betaAi: GoogleGenAI,
  withGeminiRetry: <T>(fn: () => Promise<T>, maxAttempts?: number) => Promise<T>,
  onPhaseChange: (stage: 'transcribing_japanese' | 'translating_burmese', message: string) => void
): Promise<ChunkSentenceItem[]> {
  const stat = await fs.promises.stat(chunk.filePath);
  let uploadedName: string | null = null;

  try {
    let mediaPart:
      | { inlineData: { mimeType: string; data: string } }
      | { fileData: { fileUri: string; mimeType: string } };

    if (stat.size <= INLINE_THRESHOLD_BYTES) {
      const audioBuf = await fs.promises.readFile(chunk.filePath);
      mediaPart = {
        inlineData: {
          mimeType: 'audio/mpeg',
          data: audioBuf.toString('base64'),
        },
      };
    } else {
      const uploaded = await ai.files.upload({
        file: chunk.filePath,
        config: { mimeType: 'audio/mpeg' },
      });
      uploadedName = uploaded.name ?? null;
      let current = uploaded;
      let tries = 0;
      while (current.state === 'PROCESSING' && tries < 25) {
        await new Promise((r) => setTimeout(r, 1200));
        current = await ai.files.get({ name: current.name! });
        tries++;
      }
      if (current.state === 'FAILED' || !current.uri) {
        throw new Error('Gemini Files service failed while reading audio chunk.');
      }
      mediaPart = {
        fileData: {
          fileUri: current.uri,
          mimeType: current.mimeType || 'audio/mpeg',
        },
      };
    }

    onPhaseChange(
      'transcribing_japanese',
      `Transcribing Japanese speech (Chunk ${chunk.index + 1}: ${Math.floor(chunk.startOffset / 60)}m${String(Math.floor(chunk.startOffset % 60)).padStart(2, '0')}s – ${Math.floor(chunk.endOffset / 60)}m${String(Math.floor(chunk.endOffset % 60)).padStart(2, '0')}s)...`
    );

    let rawTranscriptText = '';
    try {
      const transcribeResp = await withGeminiRetry(() =>
        v1betaAi.models.generateContent({
          model: 'gemini-3.5-transcribe',
          contents: {
            parts: [
              mediaPart,
              {
                text: [
                  `This audio chunk has a duration of ${chunk.duration.toFixed(1)} seconds.`,
                  'Transcribe all spoken Japanese dialogue accurately in natural Japanese (Kanji/Kana).',
                  'Break into natural spoken sentences with local start and end timestamps in seconds relative to THIS audio chunk (0.0 to ' +
                    chunk.duration.toFixed(1) +
                    ') using the format: [start_sec - end_sec] Japanese sentence',
                  'If timestamps cannot be reliably determined for a line, write [unavailable] Japanese sentence.',
                  'If there is no spoken Japanese speech in this audio segment (for example silence or instrumental music only), respond with: NO_JAPANESE_SPEECH',
                ].join('\n'),
              },
            ],
          },
        })
      );
      rawTranscriptText = (transcribeResp.text || '').trim();
    } catch (transcribeErr) {
      const msg = transcribeErr instanceof Error ? transcribeErr.message : String(transcribeErr);
      const canFallback =
        msg.includes('429') ||
        msg.includes('RESOURCE_EXHAUSTED') ||
        msg.includes('503') ||
        msg.includes('UNAVAILABLE') ||
        msg.includes('500') ||
        msg.includes('INTERNAL');
      if (!canFallback) {
        throw transcribeErr;
      }
      // Fall back to direct multimodal audio transcription + segmentation in Pass 2
      rawTranscriptText = '';
    }

    if (/^NO_JAPANESE_SPEECH\b/i.test(rawTranscriptText) && rawTranscriptText.length < 60) {
      return [];
    }

    onPhaseChange(
      'translating_burmese',
      `Generating Hiragana, Romaji & Burmese translation (Chunk ${chunk.index + 1})...`
    );

    const buildPass2Request = (modelName: string) => ({
      model: modelName,
      contents: {
        parts: [
          mediaPart,
          {
            text: [
              'Listen directly to all spoken Japanese in this audio chunk.',
              rawTranscriptText
                ? `First-pass transcript reference (verify carefully against the audio):\n${rawTranscriptText}`
                : 'Transcribe all spoken Japanese directly from the audio.',
              '',
              `Chunk duration: ${chunk.duration.toFixed(1)} seconds (valid local timeline range: 0.0 to ${chunk.duration.toFixed(1)}s).`,
              'Divide spoken Japanese dialogue into natural spoken sentences.',
              'Rules:',
              '- Listen carefully to exact speech onset and offset in the audio track and assign accurate local startTime and endTime in seconds (0.0 to ' +
                chunk.duration.toFixed(1) +
                '). Each subsequent sentence must advance in time cleanly with endTime > startTime—do NOT collapse multiple sentences onto the same timestamp.',
              '- NEVER invent or guess timestamps by dividing duration equally. If exact timestamps cannot be reliably determined for a sentence, set startTime: null, endTime: null, and timestampsAvailable: false.',
              '- Provide natural Japanese (japanese), full Hiragana reading (hiragana), Hepburn Romaji (romaji), and natural accurate Burmese translation (burmese).',
              '- If there is no spoken Japanese speech in this chunk at all, return an empty array [].',
            ].join('\n'),
          },
        ],
      },
      config: {
        ...(modelName.startsWith('gemini-4')
          ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
          : {}),
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              sentenceId: { type: Type.STRING },
              japanese: { type: Type.STRING },
              hiragana: { type: Type.STRING },
              romaji: { type: Type.STRING },
              burmese: { type: Type.STRING },
              startTime: { type: Type.NUMBER, nullable: true },
              endTime: { type: Type.NUMBER, nullable: true },
              timestampsAvailable: { type: Type.BOOLEAN },
              confidence: { type: Type.NUMBER },
            },
            required: [
              'japanese',
              'hiragana',
              'romaji',
              'burmese',
              'startTime',
              'endTime',
              'timestampsAvailable',
            ],
          },
        },
      },
    });

    let structuredResp;
    try {
      structuredResp = await withGeminiRetry(() =>
        ai.models.generateContent(buildPass2Request('gemini-4-hydrogen'))
      );
    } catch (pass2Err) {
      const msg = pass2Err instanceof Error ? pass2Err.message : String(pass2Err);
      const canFallback =
        msg.includes('429') ||
        msg.includes('RESOURCE_EXHAUSTED') ||
        msg.includes('503') ||
        msg.includes('UNAVAILABLE') ||
        msg.includes('500') ||
        msg.includes('INTERNAL');
      if (!canFallback) {
        throw pass2Err;
      }
      structuredResp = await withGeminiRetry(() =>
        ai.models.generateContent(buildPass2Request('gemini-3.5-flash-lite'))
      );
    }

    const parsed = JSON.parse((structuredResp.text || '[]').trim()) as Array<{
      sentenceId?: string;
      japanese?: string;
      hiragana?: string;
      romaji?: string;
      burmese?: string;
      startTime?: number | string | null;
      endTime?: number | string | null;
      timestampsAvailable?: boolean;
      confidence?: number;
    }>;

    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed
      .filter((item) => item && typeof item.japanese === 'string' && item.japanese.trim().length > 0)
      .map((item, idx) => {
        const localStart = parseSecondsToken(item.startTime);
        const localEnd = parseSecondsToken(item.endTime);
        const hasValidTiming =
          item.timestampsAvailable !== false &&
          localStart !== null &&
          localEnd !== null &&
          localEnd > localStart &&
          localStart <= chunk.duration + 2;

        const globalStart = hasValidTiming
          ? Number((chunk.startOffset + Math.max(0, localStart!)).toFixed(2))
          : null;
        const globalEnd = hasValidTiming
          ? Number((chunk.startOffset + Math.min(chunk.duration + 2, localEnd!)).toFixed(2))
          : null;

        return {
          sentenceId: item.sentenceId || `c${chunk.index}_s${idx + 1}`,
          japanese: item.japanese!.trim(),
          hiragana: (item.hiragana || '').trim(),
          romaji: (item.romaji || '').trim(),
          burmese: (item.burmese || '').trim(),
          startTime: globalStart,
          endTime: globalEnd,
          timestampsAvailable: hasValidTiming,
          confidence:
            typeof item.confidence === 'number' && Number.isFinite(item.confidence)
              ? Math.max(0, Math.min(1, Number(item.confidence.toFixed(2))))
              : undefined,
        };
      });
  } finally {
    if (uploadedName) {
      ai.files.delete({ name: uploadedName }).catch(() => {});
    }
  }
}

export async function handleVideoTranscribeJob(
  req: Request,
  res: Response,
  deps: {
    ai: GoogleGenAI;
    v1betaAi: GoogleGenAI;
    withGeminiRetry: <T>(fn: () => Promise<T>, maxAttempts?: number) => Promise<T>;
    getFriendlyGeminiError: (err: unknown) => string;
  }
): Promise<void> {
  ensureStorageDirs();
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');

  const emit = (payload: Record<string, unknown>) => {
    if (!res.writableEnded) {
      res.write(`${JSON.stringify(payload)}\n`);
    }
  };

  let createdFreshJobDir: string | null = null;
  let manifestPersisted = false;

  try {
    if (!process.env.GEMINI_API_KEY) {
      emit({
        stage: 'failed',
        error: 'GEMINI_API_KEY is not configured in Settings > Secrets.',
      });
      res.end();
      return;
    }

    const mediaKey = assertSafeId(String(req.body?.mediaKey || ''), 'mediaKey');
    const requestedJobId =
      typeof req.body?.jobId === 'string' && req.body.jobId.trim()
        ? assertSafeId(req.body.jobId.trim(), 'jobId')
        : null;
    const retryFailedOnly = Boolean(req.body?.retryFailedOnly);

    const meta = await readMediaMeta(mediaKey);
    if (!meta) {
      emit({
        stage: 'failed',
        error: 'Uploaded media file could not be found on server. Please re-import the video.',
      });
      res.end();
      return;
    }

    const jobId = requestedJobId || `job_${crypto.randomUUID().replace(/-/g, '')}`;
    const jobDir = resolveInside(JOBS_DIR, jobId);
    const manifestPath = resolveInside(jobDir, 'manifest.json');
    const dirExistedBefore = fs.existsSync(jobDir);
    fs.mkdirSync(jobDir, { recursive: true });
    if (!dirExistedBefore) {
      createdFreshJobDir = jobDir;
    }

    let manifest: JobManifest | null = null;
    if (retryFailedOnly && fs.existsSync(manifestPath)) {
      try {
        manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8')) as JobManifest;
      } catch {
        manifest = null;
      }
    }

    if (!manifest) {
      const extractedAudioPath = resolveInside(jobDir, 'extracted_audio.mp3');
      const totalDuration = meta.durationSeconds || 0;

      emit({
        stage: 'extracting_audio',
        jobId,
        mediaKey,
        processingPercent: 0,
        message: `Extracting audio track from ${meta.fileName} via FFmpeg...`,
      });

      await runFFmpegAudioExtract(meta.filePath, extractedAudioPath, totalDuration, (pct) => {
        emit({
          stage: 'extracting_audio',
          jobId,
          mediaKey,
          processingPercent: pct,
          message: `Extracting audio track via FFmpeg (${pct}%)...`,
        });
      });

      // Save reference on media metadata for optional audio-only fallback playback (e.g. MKV)
      meta.extractedAudioPath = extractedAudioPath;
      const metaPath = resolveInside(MEDIA_DIR, `${mediaKey}.json`);
      await fs.promises.writeFile(metaPath, JSON.stringify(meta, null, 2));

      const audioProbe = await probeMediaWithFFprobe(extractedAudioPath);
      const audioStat = await fs.promises.stat(extractedAudioPath);
      const resolvedDuration = audioProbe.durationSeconds || totalDuration;

      emit({
        stage: 'splitting_audio',
        jobId,
        mediaKey,
        message: 'Splitting extracted audio into timeline chunks with 8s overlap...',
      });

      // Calculate safe chunk duration (default 300s, reduced if bitrate/size would exceed 8 MB)
      let chunkDuration = CHUNK_DURATION_SECONDS;
      if (resolvedDuration > 0 && audioStat.size > MAX_CHUNK_BYTES) {
        const bytesPerSec = audioStat.size / resolvedDuration;
        const maxSecsForSize = Math.max(45, Math.floor((MAX_CHUNK_BYTES * 0.85) / Math.max(1, bytesPerSec)));
        chunkDuration = Math.min(CHUNK_DURATION_SECONDS, maxSecsForSize);
      }

      const chunks: ChunkRecord[] = [];
      if (resolvedDuration <= chunkDuration && audioStat.size <= MAX_CHUNK_BYTES) {
        const chunkPath = resolveInside(jobDir, 'chunk_000.mp3');
        await fs.promises.copyFile(extractedAudioPath, chunkPath);
        const cStat = await fs.promises.stat(chunkPath);
        chunks.push({
          index: 0,
          startOffset: 0,
          endOffset: Number(resolvedDuration.toFixed(2)),
          duration: Number(resolvedDuration.toFixed(2)),
          fileName: 'chunk_000.mp3',
          filePath: chunkPath,
          sizeBytes: cStat.size,
          status: 'pending',
        });
      } else {
        const overlap = Math.min(CHUNK_OVERLAP_SECONDS, Math.floor(chunkDuration * 0.15));
        const step = Math.max(30, chunkDuration - overlap);
        let offset = 0;
        let idx = 0;
        while (offset < resolvedDuration - 0.5) {
          const end = Math.min(resolvedDuration, offset + chunkDuration);
          const dur = Math.max(1, Number((end - offset).toFixed(2)));
          const fileName = `chunk_${String(idx).padStart(3, '0')}.mp3`;
          const chunkPath = resolveInside(jobDir, fileName);

          await runFFmpegChunkSlice(extractedAudioPath, chunkPath, offset, dur);
          const cStat = await fs.promises.stat(chunkPath);

          chunks.push({
            index: idx,
            startOffset: Number(offset.toFixed(2)),
            endOffset: Number(end.toFixed(2)),
            duration: dur,
            fileName,
            filePath: chunkPath,
            sizeBytes: cStat.size,
            status: 'pending',
          });

          emit({
            stage: 'splitting_audio',
            jobId,
            mediaKey,
            message: `Prepared Chunk ${idx + 1} (${Math.floor(offset / 60)}m${String(Math.floor(offset % 60)).padStart(2, '0')}s – ${Math.floor(end / 60)}m${String(Math.floor(end % 60)).padStart(2, '0')}s)...`,
            chunks: summarizeChunks(chunks),
          });

          if (end >= resolvedDuration) break;
          offset += step;
          idx++;
        }
      }

      manifest = {
        jobId,
        mediaKey,
        originalFileName: meta.fileName,
        totalDurationSeconds: resolvedDuration,
        extractedAudioPath,
        extractedAudioSizeBytes: audioStat.size,
        chunkDurationSeconds: chunkDuration,
        overlapSeconds: CHUNK_OVERLAP_SECONDS,
        chunks,
        updatedAt: new Date().toISOString(),
      };
      await fs.promises.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
      manifestPersisted = true;
    } else {
      manifestPersisted = true;
    }

    // Emit current chunk overview before transcribing
    emit({
      stage: 'transcribing_japanese',
      jobId,
      mediaKey,
      message: `Starting transcription across ${manifest.chunks.length} audio chunk${manifest.chunks.length === 1 ? '' : 's'}...`,
      chunkProgress: getChunkStats(manifest.chunks, 1),
      chunks: summarizeChunks(manifest.chunks),
    });

    for (let i = 0; i < manifest.chunks.length; i++) {
      const chunk = manifest.chunks[i];
      if (retryFailedOnly && chunk.status === 'completed' && Array.isArray(chunk.sentences)) {
        continue;
      }

      chunk.status = 'processing';
      chunk.error = undefined;
      manifest.updatedAt = new Date().toISOString();
      await fs.promises.writeFile(manifestPath, JSON.stringify(manifest, null, 2));

      try {
        const sentences = await transcribeSingleChunk(
          chunk,
          deps.ai,
          deps.v1betaAi,
          deps.withGeminiRetry,
          (stage, message) => {
            emit({
              stage,
              jobId,
              mediaKey,
              message,
              chunkProgress: getChunkStats(manifest!.chunks, i + 1),
              chunks: summarizeChunks(manifest!.chunks),
            });
          }
        );

        chunk.status = 'completed';
        chunk.sentences = sentences;
        chunk.error = undefined;
      } catch (chunkErr) {
        chunk.status = 'failed';
        chunk.error = deps.getFriendlyGeminiError(chunkErr);
      }

      manifest.updatedAt = new Date().toISOString();
      await fs.promises.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    }

    const failedChunks = manifest.chunks.filter((c) => c.status === 'failed');
    if (failedChunks.length > 0) {
      const firstErr = failedChunks[0].error || 'One or more chunks failed during transcription.';
      emit({
        stage: 'failed',
        jobId,
        mediaKey,
        error: `${failedChunks.length} of ${manifest.chunks.length} audio chunk(s) failed: ${firstErr}`,
        chunkProgress: getChunkStats(manifest.chunks, manifest.chunks.length),
        chunks: summarizeChunks(manifest.chunks),
      });
      res.end();
      return;
    }

    emit({
      stage: 'merging_transcript',
      jobId,
      mediaKey,
      message: 'Merging chunks, removing overlap duplicates & aligning timeline...',
      chunkProgress: getChunkStats(manifest.chunks, manifest.chunks.length),
      chunks: summarizeChunks(manifest.chunks),
    });

    const merged = mergeChunkTranscripts(manifest.chunks);

    if (merged.sentences.length === 0) {
      emit({
        stage: 'failed',
        jobId,
        mediaKey,
        error: 'No spoken Japanese dialogue was detected in the extracted audio track.',
        chunkProgress: getChunkStats(manifest.chunks, manifest.chunks.length),
        chunks: summarizeChunks(manifest.chunks),
      });
      res.end();
      return;
    }

    emit({
      stage: 'saving_material',
      jobId,
      mediaKey,
      message: `Saving ${merged.sentences.length} synchronized sentences to library...`,
      chunkProgress: getChunkStats(manifest.chunks, manifest.chunks.length),
      chunks: summarizeChunks(manifest.chunks),
    });

    emit({
      stage: 'completed',
      jobId,
      mediaKey,
      durationSeconds: manifest.totalDurationSeconds,
      timestampsAvailable: merged.timestampsAvailable,
      chunkProgress: getChunkStats(manifest.chunks, manifest.chunks.length),
      chunks: summarizeChunks(manifest.chunks),
      sentences: merged.sentences,
    });
    res.end();
  } catch (err) {
    if (!manifestPersisted && createdFreshJobDir) {
      await fs.promises.rm(createdFreshJobDir, { recursive: true, force: true }).catch(() => {});
    }
    emit({
      stage: 'failed',
      error: buildSafePublicError(
        err,
        deps.getFriendlyGeminiError(err),
        loadProductionConfig().isProduction
      ),
    });
    res.end();
  }
}

export async function handleJobPrepare(
  req: Request,
  res: Response,
  deps: {
    getFriendlyGeminiError: (err: unknown) => string;
  }
): Promise<void> {
  ensureStorageDirs();
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');

  const emit = (payload: Record<string, unknown>) => {
    if (!res.writableEnded) {
      res.write(`${JSON.stringify(payload)}\n`);
    }
  };

  let createdFreshJobDir: string | null = null;
  let manifestPersisted = false;

  try {
    const mediaKey = assertSafeId(String(req.body?.mediaKey || ''), 'mediaKey');
    const requestedJobId =
      typeof req.body?.jobId === 'string' && req.body.jobId.trim()
        ? assertSafeId(req.body.jobId.trim(), 'jobId')
        : null;
    const reuseExisting = Boolean(req.body?.reuseExisting);

    const meta = await readMediaMeta(mediaKey);
    if (!meta || !fs.existsSync(meta.filePath)) {
      emit({
        stage: 'failed',
        error: 'Uploaded media file could not be found on server.',
      });
      res.end();
      return;
    }

    const jobId = requestedJobId || `job_${crypto.randomUUID().replace(/-/g, '')}`;
    const jobDir = resolveInside(JOBS_DIR, jobId);
    const manifestPath = resolveInside(jobDir, 'manifest.json');
    const dirExistedBefore = fs.existsSync(jobDir);
    fs.mkdirSync(jobDir, { recursive: true });
    if (!dirExistedBefore) {
      createdFreshJobDir = jobDir;
    }

    if (reuseExisting && fs.existsSync(manifestPath)) {
      try {
        const existing = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8')) as JobManifest;
        if (
          existing.mediaKey === mediaKey &&
          Array.isArray(existing.chunks) &&
          existing.chunks.length > 0 &&
          existing.chunks.every((c) => fs.existsSync(c.filePath))
        ) {
          emit({
            stage: 'prepared',
            jobId,
            mediaKey,
            durationSeconds: existing.totalDurationSeconds,
            chunks: summarizeChunks(existing.chunks),
            chunkProgress: getChunkStats(existing.chunks, 1),
            message: `Resuming prepared audio (${existing.chunks.length} chunks ready).`,
          });
          res.end();
          return;
        }
      } catch {
        // Fall through and prepare fresh
      }
    }

    const extractedAudioPath = resolveInside(jobDir, 'extracted_audio.mp3');
    const totalDuration = meta.durationSeconds || 0;

    emit({
      stage: 'extracting_audio',
      jobId,
      mediaKey,
      processingPercent: 0,
      message: `Extracting audio track from ${meta.fileName} via FFmpeg...`,
    });

    await runFFmpegAudioExtract(meta.filePath, extractedAudioPath, totalDuration, (pct) => {
      emit({
        stage: 'extracting_audio',
        jobId,
        mediaKey,
        processingPercent: pct,
        message: `Extracting audio track via FFmpeg (${pct}%)...`,
      });
    });

    meta.extractedAudioPath = extractedAudioPath;
    const metaPath = resolveInside(MEDIA_DIR, `${mediaKey}.json`);
    await fs.promises.writeFile(metaPath, JSON.stringify(meta, null, 2));

    const audioProbe = await probeMediaWithFFprobe(extractedAudioPath);
    const audioStat = await fs.promises.stat(extractedAudioPath);
    const resolvedDuration = audioProbe.durationSeconds || totalDuration;

    emit({
      stage: 'processing_audio',
      jobId,
      mediaKey,
      message: `Splitting ${(audioStat.size / (1024 * 1024)).toFixed(2)} MB extracted audio into timeline chunks with ${CHUNK_OVERLAP_SECONDS}s overlap...`,
    });

    let chunkDuration = CHUNK_DURATION_SECONDS;
    if (resolvedDuration > 0 && audioStat.size > MAX_CHUNK_BYTES) {
      const bytesPerSec = audioStat.size / resolvedDuration;
      const maxSecsForSize = Math.max(45, Math.floor((MAX_CHUNK_BYTES * 0.85) / Math.max(1, bytesPerSec)));
      chunkDuration = Math.min(CHUNK_DURATION_SECONDS, maxSecsForSize);
    }

    const chunks: ChunkRecord[] = [];
    if (resolvedDuration <= chunkDuration && audioStat.size <= MAX_CHUNK_BYTES) {
      const chunkPath = resolveInside(jobDir, 'chunk_000.mp3');
      await fs.promises.copyFile(extractedAudioPath, chunkPath);
      const cStat = await fs.promises.stat(chunkPath);
      chunks.push({
        index: 0,
        startOffset: 0,
        endOffset: Number(resolvedDuration.toFixed(2)),
        duration: Number(resolvedDuration.toFixed(2)),
        fileName: 'chunk_000.mp3',
        filePath: chunkPath,
        sizeBytes: cStat.size,
        status: 'pending',
      });
    } else {
      const overlap = Math.min(CHUNK_OVERLAP_SECONDS, Math.floor(chunkDuration * 0.15));
      const step = Math.max(30, chunkDuration - overlap);
      let offset = 0;
      let idx = 0;
      while (offset < resolvedDuration - 0.5) {
        const end = Math.min(resolvedDuration, offset + chunkDuration);
        const dur = Math.max(1, Number((end - offset).toFixed(2)));
        const fileName = `chunk_${String(idx).padStart(3, '0')}.mp3`;
        const chunkPath = resolveInside(jobDir, fileName);

        await runFFmpegChunkSlice(extractedAudioPath, chunkPath, offset, dur);
        const cStat = await fs.promises.stat(chunkPath);

        chunks.push({
          index: idx,
          startOffset: Number(offset.toFixed(2)),
          endOffset: Number(end.toFixed(2)),
          duration: dur,
          fileName,
          filePath: chunkPath,
          sizeBytes: cStat.size,
          status: 'pending',
        });

        emit({
          stage: 'processing_audio',
          jobId,
          mediaKey,
          message: `Prepared Chunk ${idx + 1} (${Math.floor(offset / 60)}m${String(Math.floor(offset % 60)).padStart(2, '0')}s – ${Math.floor(end / 60)}m${String(Math.floor(end % 60)).padStart(2, '0')}s, ${(cStat.size / 1024).toFixed(0)} KB)...`,
          chunks: summarizeChunks(chunks),
        });

        if (end >= resolvedDuration) break;
        offset += step;
        idx++;
      }
    }

    const manifest: JobManifest = {
      jobId,
      mediaKey,
      originalFileName: meta.fileName,
      totalDurationSeconds: resolvedDuration,
      extractedAudioPath,
      extractedAudioSizeBytes: audioStat.size,
      chunkDurationSeconds: chunkDuration,
      overlapSeconds: CHUNK_OVERLAP_SECONDS,
      chunks,
      updatedAt: new Date().toISOString(),
    };
    await fs.promises.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    manifestPersisted = true;

    emit({
      stage: 'prepared',
      jobId,
      mediaKey,
      durationSeconds: resolvedDuration,
      chunks: summarizeChunks(chunks),
      chunkProgress: getChunkStats(chunks, 1),
      message: `Prepared ${chunks.length} audio chunk${chunks.length === 1 ? '' : 's'} for transcription.`,
    });
    res.end();
  } catch (err) {
    if (!manifestPersisted && createdFreshJobDir) {
      await fs.promises.rm(createdFreshJobDir, { recursive: true, force: true }).catch(() => {});
    }
    emit({
      stage: 'failed',
      error: buildSafePublicError(
        err,
        deps.getFriendlyGeminiError(err),
        loadProductionConfig().isProduction
      ),
    });
    res.end();
  }
}

export async function handleJobChunk(
  req: Request,
  res: Response,
  deps: {
    ai: GoogleGenAI;
    v1betaAi: GoogleGenAI;
    withGeminiRetry: <T>(fn: () => Promise<T>, maxAttempts?: number) => Promise<T>;
    getFriendlyGeminiError: (err: unknown) => string;
  }
): Promise<void> {
  ensureStorageDirs();
  try {
    if (!process.env.GEMINI_API_KEY) {
      res.status(503).json({ error: 'GEMINI_API_KEY is not configured in Settings > Secrets.' });
      return;
    }

    const jobId = assertSafeId(String(req.params.jobId || ''), 'jobId');
    const chunkIndex = Number(req.params.chunkIndex);
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
      res.status(400).json({ error: 'Invalid chunkIndex.' });
      return;
    }

    const jobDir = resolveInside(JOBS_DIR, jobId);
    const manifestPath = resolveInside(jobDir, 'manifest.json');
    let manifest: JobManifest;
    try {
      manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8')) as JobManifest;
    } catch {
      res.status(404).json({ error: 'Transcription job manifest not found.' });
      return;
    }

    const chunk = manifest.chunks.find((c) => c.index === chunkIndex);
    if (!chunk) {
      res.status(404).json({ error: `Chunk ${chunkIndex} not found in job manifest.` });
      return;
    }
    if (!fs.existsSync(chunk.filePath)) {
      res.status(404).json({ error: `Audio chunk file ${chunk.fileName} is missing from disk.` });
      return;
    }

    chunk.status = 'processing';
    chunk.error = undefined;
    manifest.updatedAt = new Date().toISOString();
    await fs.promises.writeFile(manifestPath, JSON.stringify(manifest, null, 2));

    try {
      const sentences = await transcribeSingleChunk(
        chunk,
        deps.ai,
        deps.v1betaAi,
        deps.withGeminiRetry,
        () => {}
      );
      chunk.status = 'completed';
      chunk.sentences = sentences;
      chunk.error = undefined;
      manifest.updatedAt = new Date().toISOString();
      await fs.promises.writeFile(manifestPath, JSON.stringify(manifest, null, 2));

      res.json({
        jobId,
        chunk: summarizeChunks([chunk])[0],
        sentenceCount: sentences.length,
        chunkProgress: getChunkStats(manifest.chunks, chunkIndex + 1),
        chunks: summarizeChunks(manifest.chunks),
      });
    } catch (chunkErr) {
      const friendly = deps.getFriendlyGeminiError(chunkErr);
      chunk.status = 'failed';
      chunk.error = friendly;
      manifest.updatedAt = new Date().toISOString();
      await fs.promises.writeFile(manifestPath, JSON.stringify(manifest, null, 2));

      res.status(502).json({
        error: friendly,
        jobId,
        chunk: summarizeChunks([chunk])[0],
        chunkProgress: getChunkStats(manifest.chunks, chunkIndex + 1),
        chunks: summarizeChunks(manifest.chunks),
      });
    }
  } catch (err) {
    res.status(400).json({
      error: buildSafePublicError(
        err,
        deps.getFriendlyGeminiError(err),
        loadProductionConfig().isProduction
      ),
    });
  }
}

export async function handleJobMerge(
  req: Request,
  res: Response,
  deps: {
    getFriendlyGeminiError: (err: unknown) => string;
  }
): Promise<void> {
  ensureStorageDirs();
  try {
    const jobId = assertSafeId(String(req.params.jobId || ''), 'jobId');
    const jobDir = resolveInside(JOBS_DIR, jobId);
    const manifestPath = resolveInside(jobDir, 'manifest.json');

    let manifest: JobManifest;
    try {
      manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8')) as JobManifest;
    } catch {
      res.status(404).json({ error: 'Transcription job manifest not found.' });
      return;
    }

    const failedChunks = manifest.chunks.filter((c) => c.status !== 'completed');
    if (failedChunks.length > 0) {
      res.status(409).json({
        error: `${failedChunks.length} of ${manifest.chunks.length} audio chunk(s) have not completed yet.`,
        chunks: summarizeChunks(manifest.chunks),
        chunkProgress: getChunkStats(manifest.chunks, manifest.chunks.length),
      });
      return;
    }

    const merged = mergeChunkTranscripts(manifest.chunks);
    if (merged.sentences.length === 0) {
      res.status(422).json({
        error: 'No spoken Japanese dialogue was detected in the extracted audio track.',
        chunks: summarizeChunks(manifest.chunks),
      });
      return;
    }

    res.json({
      jobId,
      mediaKey: manifest.mediaKey,
      durationSeconds: manifest.totalDurationSeconds,
      timestampsAvailable: merged.timestampsAvailable,
      chunkProgress: getChunkStats(manifest.chunks, manifest.chunks.length),
      chunks: summarizeChunks(manifest.chunks),
      sentences: merged.sentences,
    });
  } catch (err) {
    res.status(400).json({
      error: buildSafePublicError(
        err,
        deps.getFriendlyGeminiError(err),
        loadProductionConfig().isProduction
      ),
    });
  }
}
