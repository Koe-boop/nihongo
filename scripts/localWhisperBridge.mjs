import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const BRIDGE_PORT = 43187;
export const MAX_REQUEST_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
export const ALLOWED_ORIGINS = Object.freeze([
  'https://nihongo-wxkg.onrender.com',
  'http://127.0.0.1:3000',
]);

const ALLOWED_EXTENSIONS = new Set([
  '.mp3', '.m4a', '.wav', '.aac', '.ogg', '.flac', '.opus',
  '.mp4', '.webm', '.m4v', '.mov', '.mkv',
]);
const ALLOWED_REQUEST_HEADERS = new Set(['authorization', 'content-type', 'x-file-name']);

export function isAllowedOrigin(origin, allowedOrigins = ALLOWED_ORIGINS) {
  return typeof origin === 'string' && allowedOrigins.includes(origin);
}

export function isValidUploadName(encodedName) {
  if (typeof encodedName !== 'string' || encodedName.length > 1024) return false;
  let name;
  try {
    name = decodeURIComponent(encodedName);
  } catch {
    return false;
  }
  const leafName = path.posix.basename(name.replaceAll('\\', '/'));
  return leafName.length > 0 && ALLOWED_EXTENSIONS.has(path.extname(leafName).toLowerCase());
}

export function tokenMatches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const providedBytes = Buffer.from(provided);
  const expectedBytes = Buffer.from(expected);
  return providedBytes.length === expectedBytes.length && timingSafeEqual(providedBytes, expectedBytes);
}

function sendJson(res, statusCode, value) {
  const body = JSON.stringify(value);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function writeEvent(res, value) {
  if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(value)}\n`);
}

function safeError(error, stage) {
  if ((error?.code === 'ENOENT' && stage === 'ffmpeg') || error?.code === 'ERR_FFMPEG_MISSING') {
    return 'FFmpeg could not be started. Check the configured FFmpeg executable path.';
  }
  if ((error?.code === 'ENOENT' && stage === 'whisper') || error?.code === 'ERR_WHISPER_MISSING') {
    return 'whisper-cli could not be started. Check the configured executable and model paths.';
  }
  if (error?.code === 'ERR_MEDIA_TOO_LARGE') return 'The selected file exceeds the 2 GB local processing limit.';
  if (error?.code === 'ERR_UNSUPPORTED_MEDIA') return 'Choose a supported audio or video file.';
  if (error?.code === 'ERR_EMPTY_MEDIA') return 'The selected file is empty.';
  if (error?.code === 'ERR_FFMPEG_FAILED') return 'FFmpeg could not decode or convert this media file.';
  if (error?.code === 'ERR_WHISPER_FAILED') return 'whisper-cli could not transcribe this audio.';
  if (error?.code === 'ERR_EMPTY_TRANSCRIPT') return 'Whisper returned no timestamped Japanese subtitles.';
  if (error?.code === 'ERR_TRANSCRIPT_TOO_LARGE') return 'The generated subtitle file exceeds the 2 MB import limit.';
  if (error?.name === 'TimeoutError') return 'Local transcription timed out. Try a shorter media file.';
  return 'Local transcription failed. Check the selected media, FFmpeg, and Whisper setup, then retry.';
}

function runChild(command, args, { signal, onStderr, timeoutMs, stage }) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderrTail = '';
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      error ? reject(error) : resolve(stderrTail);
    };
    const abort = () => {
      child.kill();
      finish(new DOMException('Aborted', 'AbortError'));
    };
    const timeout = setTimeout(() => {
      child.kill();
      const error = new Error('Local process timed out.');
      error.name = 'TimeoutError';
      finish(error);
    }, timeoutMs);
    signal.addEventListener('abort', abort, { once: true });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-8192);
      onStderr?.(chunk);
    });
    child.once('error', (error) => {
      if (error.code === 'ENOENT') error.code = stage === 'ffmpeg' ? 'ERR_FFMPEG_MISSING' : 'ERR_WHISPER_MISSING';
      finish(error);
    });
    child.once('close', (code) => {
      if (code === 0) finish();
      else {
        const error = new Error('Local process returned a nonzero exit code.');
        error.code = command.toLowerCase().includes('ffmpeg') ? 'ERR_FFMPEG_FAILED' : 'ERR_WHISPER_FAILED';
        finish(error);
      }
    });
  });
}

async function runLocalTranscription({ inputPath, tempDir, signal, config, onProgress }) {
  const wavPath = path.join(tempDir, 'audio-16k-mono.wav');
  const outputPrefix = path.join(tempDir, 'whisper-ja');
  const srtPath = `${outputPrefix}.srt`;

  onProgress({ stage: 'converting', message: 'Converting selected media to mono 16 kHz WAV with FFmpeg.' });
  try {
    await runChild(config.ffmpegPath, [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
      '-i', inputPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath,
    ], { signal, timeoutMs: config.ffmpegTimeoutMs, stage: 'ffmpeg' });
  } catch (error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') throw error;
    error.code ??= 'ERR_FFMPEG_FAILED';
    throw error;
  }

  onProgress({ stage: 'transcribing', message: 'Transcribing Japanese locally with whisper-cli.' });
  try {
    await runChild(config.whisperPath, [
      '-m', config.modelPath, '-f', wavPath, '-l', 'ja', '-osrt', '-of', outputPrefix, '-np',
    ], { signal, timeoutMs: config.whisperTimeoutMs, stage: 'whisper' });
  } catch (error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') throw error;
    error.code ??= 'ERR_WHISPER_FAILED';
    throw error;
  }

  let srt;
  try {
    const stat = await import('node:fs/promises').then(({ stat }) => stat(srtPath));
    if (stat.size > MAX_TRANSCRIPT_BYTES) {
      const error = new Error('Generated transcript exceeds import limit.');
      error.code = 'ERR_TRANSCRIPT_TOO_LARGE';
      throw error;
    }
    srt = await readFile(srtPath, 'utf8');
  } catch (error) {
    if (error.code === 'ERR_TRANSCRIPT_TOO_LARGE') throw error;
    const emptyError = new Error('Whisper did not create an SRT result.');
    emptyError.code = 'ERR_EMPTY_TRANSCRIPT';
    throw emptyError;
  }
  if (!srt.trim()) {
    const error = new Error('Whisper returned an empty SRT result.');
    error.code = 'ERR_EMPTY_TRANSCRIPT';
    throw error;
  }
  return srt;
}

export function createBridgeServer({
  token,
  allowedOrigins = ALLOWED_ORIGINS,
  maxRequestBytes = MAX_REQUEST_BYTES,
  transcribe = runLocalTranscription,
  config = null,
} = {}) {
  if (!token || Buffer.byteLength(token) < 32) throw new Error('Bridge token must contain at least 256 bits of entropy.');
  let activeRequest = false;
  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    res.setHeader('Vary', 'Origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');

    if (!isAllowedOrigin(origin, allowedOrigins)) {
      sendJson(res, 403, { error: 'Origin is not allowed.' });
      return;
    }
    if (req.headers.host !== `127.0.0.1:${server.address()?.port}`) {
      sendJson(res, 403, { error: 'Requests must use the local loopback address.' });
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', origin);

    if (req.method === 'OPTIONS') {
      const requestedMethod = req.headers['access-control-request-method'] || '';
      const requestedHeaders = (req.headers['access-control-request-headers'] || '')
        .split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
      if (!['GET', 'POST'].includes(requestedMethod.toUpperCase()) || requestedHeaders.some((header) => !ALLOWED_REQUEST_HEADERS.has(header))) {
        sendJson(res, 403, { error: 'Preflight request is not allowed.' });
        return;
      }
      const privateNetworkRequested = req.headers['access-control-request-private-network'];
      if (privateNetworkRequested && privateNetworkRequested !== 'true') {
        sendJson(res, 403, { error: 'Private network preflight is not allowed.' });
        return;
      }
      const preflightHeaders = {
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-File-Name',
        'Access-Control-Max-Age': '300',
      };
      if (privateNetworkRequested === 'true') preflightHeaders['Access-Control-Allow-Private-Network'] = 'true';
      res.writeHead(204, preflightHeaders);
      res.end();
      return;
    }

    const authorization = req.headers.authorization || '';
    const suppliedToken = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (!tokenMatches(suppliedToken, token)) {
      sendJson(res, 401, { error: 'Local bridge authentication failed.' });
      return;
    }

    const requestPath = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && requestPath === '/health') {
      sendJson(res, 200, { ok: true, engine: 'whisper-cli', language: 'ja' });
      return;
    }
    if (req.method !== 'POST' || requestPath !== '/transcribe') {
      sendJson(res, 404, { error: 'Endpoint not found.' });
      return;
    }
    if (activeRequest) {
      sendJson(res, 409, { error: 'A local transcription is already running.' });
      return;
    }
    const contentType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/octet-stream') {
      sendJson(res, 415, { error: 'Send the selected media as application/octet-stream.' });
      return;
    }
    if (!isValidUploadName(req.headers['x-file-name'])) {
      sendJson(res, 415, { error: 'Choose a supported audio or video file.' });
      return;
    }
    const declaredLength = Number(req.headers['content-length'] || 0);
    if (declaredLength > maxRequestBytes) {
      sendJson(res, 413, { error: 'The selected file exceeds the local processing size limit.' });
      return;
    }

    activeRequest = true;
    const controller = new AbortController();
    let tempDir;
    let currentStage = 'upload';
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      const ext = path.extname(decodeURIComponent(req.headers['x-file-name'])).toLowerCase();
      tempDir = await mkdtemp(path.join(os.tmpdir(), 'nihongo-local-whisper-'));
      const inputPath = path.join(tempDir, `selected-media${ext}`);
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'X-Accel-Buffering': 'no',
      });
      writeEvent(res, { stage: 'receiving', message: 'Receiving selected media on this device.' });

      let receivedBytes = 0;
      const sizeGuard = new Transform({
        transform(chunk, encoding, callback) {
          receivedBytes += chunk.length;
          if (receivedBytes > maxRequestBytes) {
            const error = new Error('Request exceeds the local processing limit.');
            error.code = 'ERR_MEDIA_TOO_LARGE';
            callback(error);
          } else callback(null, chunk);
        },
      });
      try {
        await pipeline(req, sizeGuard, createWriteStream(inputPath, { flags: 'wx' }), { signal: controller.signal });
      } catch (error) {
        if (error.name === 'AbortError' || controller.signal.aborted) throw error;
        if (error.code === 'ERR_MEDIA_TOO_LARGE') throw error;
        throw Object.assign(new Error('The media upload was interrupted.'), { code: 'ERR_EMPTY_MEDIA' });
      }
      if (receivedBytes === 0) {
        const error = new Error('Empty media upload.');
        error.code = 'ERR_EMPTY_MEDIA';
        throw error;
      }

      currentStage = 'transcribe';
      const srt = await transcribe({
        inputPath,
        tempDir,
        signal: controller.signal,
        config,
        onProgress: (event) => writeEvent(res, event),
      });
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
      activeRequest = false;
      writeEvent(res, { stage: 'completed', srt });
      res.end();
    } catch (error) {
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
        tempDir = undefined;
      }
      activeRequest = false;
      if (!controller.signal.aborted && !res.destroyed && !res.writableEnded) {
        writeEvent(res, { stage: 'failed', error: safeError(error, currentStage) });
        res.end();
      }
    } finally {
      controller.abort();
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      activeRequest = false;
    }
  });
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  return server;
}

async function startBridge() {
  const whisperPath = process.env.WHISPER_CLI_PATH;
  const modelPath = process.env.WHISPER_MODEL_PATH;
  const ffmpegPath = process.env.FFMPEG_PATH;
  if (!whisperPath || !modelPath || !ffmpegPath) {
    throw new Error('Set WHISPER_CLI_PATH, WHISPER_MODEL_PATH, and FFMPEG_PATH before starting the bridge.');
  }
  const paths = [whisperPath, modelPath, ffmpegPath];
  await Promise.all(paths.map(async (filePath) => {
    await access(filePath);
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error(`Configured local Whisper path is not a file: ${path.basename(filePath)}`);
  }));

  const token = randomBytes(32).toString('base64url');
  const config = {
    whisperPath,
    modelPath,
    ffmpegPath,
    ffmpegTimeoutMs: 20 * 60 * 1000,
    whisperTimeoutMs: 6 * 60 * 60 * 1000,
  };
  const server = createBridgeServer({ token, config });
  const port = Number(process.env.LOCAL_WHISPER_BRIDGE_PORT || BRIDGE_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('LOCAL_WHISPER_BRIDGE_PORT must be a valid TCP port.');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  process.stdout.write(`Local Whisper Bridge listening on http://127.0.0.1:${port}\n`);
  process.stdout.write(`Allowed origins: ${ALLOWED_ORIGINS.join(', ')}\n`);
  process.stdout.write(`One-time Listening Studio token: ${token}\n`);
  process.stdout.write('Keep this token private. It is not stored by the application or written to request logs.\n');

  const shutdown = () => server.close(() => process.exit(0));
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (invokedPath === import.meta.url) {
  startBridge().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'Unable to start Local Whisper Bridge.'}\n`);
    process.exitCode = 1;
  });
}
