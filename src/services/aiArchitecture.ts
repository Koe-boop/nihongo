import { ChunkProgressStats, ChunkStatusSummary, TranscriptProcessingStage } from '../types';
import { getApiUrl } from '../utils/apiConfig';
import { parseYouTubeUrl } from '../utils/format';

/**
 * Throws for a non-OK HTTP response, reading the body at most once and
 * preserving the backend's message when available: JSON `{ "error": ... }`,
 * NDJSON `{ "stage": "failed", "error": ... }` lines, or plain text
 * (e.g. a dev-server 404 page). Falls back to the HTTP status otherwise.
 * Aborts are re-thrown unchanged so cancellation behavior is preserved.
 */
async function throwHttpResponseError(
  response: Response,
  fallbackMessage: string,
  signal?: AbortSignal
): Promise<never> {
  let raw = '';
  try {
    raw = (await response.text()).trim();
  } catch (err) {
    if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      throw err;
    }
    // Body unreadable; fall back to the HTTP status below.
  }
  let message = '';
  const pickError = (value: unknown): string => {
    if (!value || typeof value !== 'object') return '';
    const err = (value as { error?: unknown }).error;
    return typeof err === 'string' ? err : '';
  };
  if (raw) {
    try {
      message = pickError(JSON.parse(raw));
    } catch {
      for (const line of raw.split('\n')) {
        const trimmedLine = line.trim();
        if (!trimmedLine) continue;
        try {
          message = pickError(JSON.parse(trimmedLine)) || message;
        } catch {
          // Non-JSON line (e.g. HTML error page); keep scanning.
        }
      }
    }
    if (!message) {
      // JSON/NDJSON bodies without an error field get a clear status message;
      // plain text (e.g. proxy 404 pages) is surfaced as-is.
      const looksJson = raw.startsWith('{') || raw.startsWith('[');
      message = looksJson
        ? `${fallbackMessage} (HTTP ${response.status}).`
        : raw.length > 300
          ? `${raw.slice(0, 300)}...`
          : raw;
    }
  }
  throw new Error(message || `${fallbackMessage} (HTTP ${response.status}).`);
}

export interface TranscribedSentencePayload {
  id?: string;
  sentenceId: string;
  japanese: string;
  hiragana: string;
  romaji: string;
  burmese: string;
  startTime: number | null;
  endTime: number | null;
  timestampsAvailable?: boolean;
  confidence?: number;
}

export interface TranscribeProgressEvent {
  stage: TranscriptProcessingStage;
  message?: string;
  error?: string;
  jobId?: string;
  mediaKey?: string;
  durationSeconds?: number;
  processingPercent?: number;
  chunkProgress?: ChunkProgressStats;
  chunks?: ChunkStatusSummary[];
  videoId?: string;
  videoTitle?: string;
  language?: string;
  timestampsAvailable?: boolean;
  sentences?: TranscribedSentencePayload[];
}

export interface UploadedMediaResponse {
  mediaKey: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  durationSeconds: number;
  hasAudio: boolean;
  hasVideo: boolean;
}

const DEFAULT_UPLOAD_SLICE_BYTES = 8 * 1024 * 1024;

export async function checkServerMediaExists(mediaKey: string): Promise<boolean> {
  try {
    const resp = await fetch(getApiUrl(`/api/media/${encodeURIComponent(mediaKey)}`), { method: 'HEAD' });
    return resp.ok;
  } catch {
    return false;
  }
}

export async function uploadLargeMediaStream(
  file: Blob,
  onUploadProgress: (loadedBytes: number, totalBytes: number, percent: number) => void,
  fileName?: string,
  mimeType?: string,
  signal?: AbortSignal
): Promise<UploadedMediaResponse> {
  const resolvedName = fileName || (file instanceof File ? file.name : 'uploaded_video.webm');
  const resolvedMime = mimeType || file.type || 'application/octet-stream';
  const totalBytes = file.size;

  const initResp = await fetch(getApiUrl('/api/media/upload-init'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      fileName: resolvedName,
      mimeType: resolvedMime,
      totalSizeBytes: totalBytes,
    }),
  });

  if (!initResp.ok) {
    const errBody = (await initResp.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || `Upload initialization failed (HTTP ${initResp.status}).`);
  }

  const { uploadId, chunkSizeBytes } = (await initResp.json()) as {
    uploadId: string;
    chunkSizeBytes: number;
  };
  const sliceSize = chunkSizeBytes || DEFAULT_UPLOAD_SLICE_BYTES;
  const totalSlices = Math.max(1, Math.ceil(totalBytes / sliceSize));

  let uploadedBytes = 0;
  for (let idx = 0; idx < totalSlices; idx++) {
    if (signal?.aborted) {
      throw new DOMException('Media upload cancelled by user.', 'AbortError');
    }
    const start = idx * sliceSize;
    const end = Math.min(totalBytes, start + sliceSize);
    const slice = file.slice(start, end);

    let lastErr: Error | null = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const chunkResp = await fetch(getApiUrl('/api/media/upload-chunk'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'x-upload-id': uploadId,
            'x-chunk-index': String(idx),
          },
          body: slice,
          signal,
        });

        if (!chunkResp.ok) {
          const errBody = (await chunkResp.json().catch(() => ({}))) as { error?: string };
          throw new Error(errBody.error || `Chunk ${idx + 1} upload failed (HTTP ${chunkResp.status}).`);
        }
        lastErr = null;
        break;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          throw err;
        }
        lastErr = err instanceof Error ? err : new Error('Chunk upload failed.');
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 800));
        }
      }
    }

    if (lastErr) {
      throw lastErr;
    }

    uploadedBytes = end;
    const pct = Math.min(100, Math.round((uploadedBytes / Math.max(1, totalBytes)) * 100));
    onUploadProgress(uploadedBytes, totalBytes, pct);
  }

  const completeResp = await fetch(getApiUrl('/api/media/upload-complete'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({ uploadId }),
  });

  const completeBody = (await completeResp.json().catch(() => ({}))) as Partial<UploadedMediaResponse> & {
    error?: string;
  };
  if (!completeResp.ok || !completeBody.mediaKey) {
    throw new Error(completeBody.error || `Failed to finalize uploaded media (HTTP ${completeResp.status}).`);
  }

  return completeBody as UploadedMediaResponse;
}

export interface PreparedJobResult {
  jobId: string;
  mediaKey: string;
  durationSeconds: number;
  chunks: ChunkStatusSummary[];
  chunkProgress?: ChunkProgressStats;
}

export async function prepareVideoTranscriptionJob(
  mediaKey: string,
  options: { jobId?: string; reuseExisting?: boolean },
  onProgress: (event: TranscribeProgressEvent) => void,
  signal?: AbortSignal
): Promise<PreparedJobResult> {
  const response = await fetch(getApiUrl('/api/jobs/prepare'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      mediaKey,
      jobId: options.jobId,
      reuseExisting: Boolean(options.reuseExisting),
    }),
  });

  if (!response.ok) {
    await throwHttpResponseError(response, 'Audio preparation failed', signal);
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error('Streaming response unavailable from audio preparation endpoint.');
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let prepared: PreparedJobResult | null = null;
  let failureMessage: string | null = null;

  const consumeLine = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    const evt = JSON.parse(trimmed) as Omit<TranscribeProgressEvent, 'stage'> & {
      stage: TranscriptProcessingStage | 'prepared';
    };
    if (evt.stage === 'prepared') {
      prepared = {
        jobId: evt.jobId || options.jobId || '',
        mediaKey: evt.mediaKey || mediaKey,
        durationSeconds: evt.durationSeconds || 0,
        chunks: evt.chunks || [],
        chunkProgress: evt.chunkProgress,
      };
      onProgress({
        ...evt,
        stage: 'processing_audio',
      });
      return;
    }
    onProgress(evt as TranscribeProgressEvent);
    if (evt.stage === 'failed') {
      failureMessage = evt.error || 'Audio preparation failed.';
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      consumeLine(line);
    }
  }

  if (buffer.trim()) {
    consumeLine(buffer);
  }

  if (failureMessage) {
    throw new Error(failureMessage);
  }
  const resolved = prepared as PreparedJobResult | null;
  if (!resolved || !resolved.jobId) {
    throw new Error('Server did not return a prepared transcription job.');
  }
  return resolved;
}

export async function processVideoJobChunk(
  jobId: string,
  chunkIndex: number,
  signal?: AbortSignal
): Promise<{
  jobId: string;
  chunk: ChunkStatusSummary;
  sentenceCount: number;
  chunkProgress: ChunkProgressStats;
  chunks: ChunkStatusSummary[];
}> {
  const response = await fetch(
    getApiUrl(`/api/jobs/${encodeURIComponent(jobId)}/chunk/${encodeURIComponent(String(chunkIndex))}`),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
    }
  );
  const body = (await response.json().catch(() => ({}))) as {
    error?: string;
    jobId?: string;
    chunk?: ChunkStatusSummary;
    sentenceCount?: number;
    chunkProgress?: ChunkProgressStats;
    chunks?: ChunkStatusSummary[];
  };
  if (!response.ok || !body.chunk) {
    const err = new Error(body.error || `Chunk ${chunkIndex + 1} failed (HTTP ${response.status}).`) as Error & {
      chunks?: ChunkStatusSummary[];
      chunkProgress?: ChunkProgressStats;
    };
    err.chunks = body.chunks;
    err.chunkProgress = body.chunkProgress;
    throw err;
  }
  return {
    jobId: body.jobId || jobId,
    chunk: body.chunk,
    sentenceCount: body.sentenceCount || 0,
    chunkProgress: body.chunkProgress!,
    chunks: body.chunks || [],
  };
}

export async function mergeVideoJobTranscript(
  jobId: string,
  signal?: AbortSignal
): Promise<{
  jobId: string;
  mediaKey: string;
  durationSeconds: number;
  timestampsAvailable: boolean;
  chunks: ChunkStatusSummary[];
  chunkProgress?: ChunkProgressStats;
  sentences: TranscribedSentencePayload[];
}> {
  const response = await fetch(getApiUrl(`/api/jobs/${encodeURIComponent(jobId)}/merge`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
  });
  const body = (await response.json().catch(() => ({}))) as {
    error?: string;
    jobId?: string;
    mediaKey?: string;
    durationSeconds?: number;
    timestampsAvailable?: boolean;
    chunks?: ChunkStatusSummary[];
    chunkProgress?: ChunkProgressStats;
    sentences?: TranscribedSentencePayload[];
  };
  if (!response.ok || !Array.isArray(body.sentences)) {
    throw new Error(body.error || `Transcript merge failed (HTTP ${response.status}).`);
  }
  return {
    jobId: body.jobId || jobId,
    mediaKey: body.mediaKey || '',
    durationSeconds: body.durationSeconds || 0,
    timestampsAvailable: Boolean(body.timestampsAvailable),
    chunks: body.chunks || [],
    chunkProgress: body.chunkProgress,
    sentences: body.sentences,
  };
}

export async function runLargeVideoTranscriptionJob(
  mediaKey: string,
  options: {
    jobId?: string;
    retryFailedOnly?: boolean;
  },
  onProgress: (event: TranscribeProgressEvent) => void,
  signal?: AbortSignal
): Promise<{
  jobId: string;
  mediaKey: string;
  durationSeconds: number;
  timestampsAvailable: boolean;
  chunks: ChunkStatusSummary[];
  chunkProgress?: ChunkProgressStats;
  sentences: TranscribedSentencePayload[];
}> {
  const response = await fetch(getApiUrl('/api/jobs/video-transcribe'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      mediaKey,
      jobId: options.jobId,
      retryFailedOnly: Boolean(options.retryFailedOnly),
    }),
  });

  if (!response.ok) {
    await throwHttpResponseError(response, 'Video transcription job failed', signal);
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error('Streaming response unavailable from video transcription endpoint.');
  }

  const decoder = new TextDecoder();
  let buffer = '';

  interface CompletedJobResult {
    jobId: string;
    mediaKey: string;
    durationSeconds: number;
    timestampsAvailable: boolean;
    chunks: ChunkStatusSummary[];
    chunkProgress?: ChunkProgressStats;
    sentences: TranscribedSentencePayload[];
  }

  let completedResult: CompletedJobResult | null = null;
  let failureMessage: string | null = null;

  const consumeLine = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    const evt = JSON.parse(trimmed) as TranscribeProgressEvent;
    onProgress(evt);
    if (evt.stage === 'completed' && Array.isArray(evt.sentences)) {
      completedResult = {
        jobId: evt.jobId || options.jobId || '',
        mediaKey: evt.mediaKey || mediaKey,
        durationSeconds: evt.durationSeconds || 0,
        timestampsAvailable: Boolean(evt.timestampsAvailable),
        chunks: evt.chunks || [],
        chunkProgress: evt.chunkProgress,
        sentences: evt.sentences,
      };
    } else if (evt.stage === 'failed') {
      failureMessage = evt.error || 'Video transcription failed.';
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      consumeLine(line);
    }
  }

  if (buffer.trim()) {
    consumeLine(buffer);
  }

  if (failureMessage) {
    throw new Error(failureMessage);
  }

  const resolved = completedResult as CompletedJobResult | null;
  if (!resolved || resolved.sentences.length === 0) {
    throw new Error('No transcript sentences were returned from the video audio track.');
  }

  return resolved;
}

export async function deleteServerMedia(mediaKey: string): Promise<void> {
  try {
    await fetch(getApiUrl(`/api/media/${encodeURIComponent(mediaKey)}`), { method: 'DELETE' });
  } catch {
    // Best-effort cleanup
  }
}

export async function transcribeMediaFile(
  blob: Blob,
  fileName: string,
  mimeType: string,
  durationSeconds: number,
  onProgress: (event: TranscribeProgressEvent) => void,
  signal?: AbortSignal
): Promise<TranscribedSentencePayload[]> {
  onProgress({
    stage: 'uploading',
    message: 'Uploading media securely to transcription pipeline...',
  });

  const response = await fetch(getApiUrl('/api/transcribe'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'x-file-name': encodeURIComponent(fileName),
      'x-mime-type': mimeType || blob.type || 'audio/mpeg',
      'x-duration-seconds': String(durationSeconds || 0),
    },
    body: blob,
    signal,
  });

  if (!response.ok) {
    await throwHttpResponseError(response, 'Transcription request failed', signal);
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error('Streaming response unavailable from transcription endpoint.');
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let finalSentences: TranscribedSentencePayload[] | null = null;
  let failureMessage: string | null = null;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const evt = JSON.parse(trimmed) as TranscribeProgressEvent;
      onProgress(evt);
      if (evt.stage === 'completed' && Array.isArray(evt.sentences)) {
        finalSentences = evt.sentences;
      } else if (evt.stage === 'failed') {
        failureMessage = evt.error || 'Transcription failed.';
      }
    }
  }

  if (buffer.trim()) {
    const evt = JSON.parse(buffer.trim()) as TranscribeProgressEvent;
    onProgress(evt);
    if (evt.stage === 'completed' && Array.isArray(evt.sentences)) {
      finalSentences = evt.sentences;
    } else if (evt.stage === 'failed') {
      failureMessage = evt.error || 'Transcription failed.';
    }
  }

  if (failureMessage) {
    throw new Error(failureMessage);
  }

  if (!finalSentences || finalSentences.length === 0) {
    throw new Error('No transcript sentences were returned.');
  }

  return finalSentences;
}

interface YouTubeMetadataResult {
  videoId: string;
  canonicalUrl: string;
  title: string | null;
}

export class YouTubeMetadataRequestError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'YouTubeMetadataRequestError';
    this.code = code;
  }
}

function isMetadataRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function metadataErrorMessage(status: number, code?: string): string {
  switch (code) {
    case 'INVALID_YOUTUBE_URL':
      return 'Invalid YouTube URL.';
    case 'YOUTUBE_METADATA_NOT_FOUND':
      return 'YouTube video metadata was not found.';
    case 'YOUTUBE_METADATA_RATE_LIMITED':
      return 'YouTube metadata rate limit reached. Please try again later.';
    case 'YOUTUBE_METADATA_FORBIDDEN':
      return 'YouTube metadata access was denied.';
    case 'YOUTUBE_METADATA_TIMEOUT':
      return 'YouTube metadata request timed out.';
    case 'YOUTUBE_METADATA_UNAVAILABLE':
      return 'YouTube metadata provider is temporarily unavailable.';
    case 'YOUTUBE_METADATA_INVALID_RESPONSE':
      return 'YouTube metadata returned an invalid response.';
    case 'YOUTUBE_METADATA_NETWORK_ERROR':
      return 'Could not reach YouTube metadata provider.';
    case 'YOUTUBE_METADATA_PROVIDER_ERROR':
      return 'YouTube metadata provider returned an error.';
  }
  if (status === 400) return 'Invalid YouTube URL.';
  if (status === 404) return 'YouTube video metadata was not found.';
  if (status === 408) return 'YouTube metadata request timed out.';
  if (status === 429) return 'YouTube metadata rate limit reached. Please try again later.';
  if (status >= 500) return 'YouTube metadata service is temporarily unavailable.';
  return 'YouTube metadata request failed.';
}

export interface YouTubeMetadataDiagnostic {
  stage: 'metadata';
  code: string;
  elapsedMs: number;
}

export async function fetchYouTubeMetadata(
  url: string,
  onDiagnostic?: (event: YouTubeMetadataDiagnostic) => void,
): Promise<YouTubeMetadataResult> {
  const requested = parseYouTubeUrl(url);
  const requestedVideoId = requested.videoId;
  const requestedCanonicalUrl = requested.canonicalUrl;
  if (!requested.valid || !requestedVideoId || !requestedCanonicalUrl) {
    throw new YouTubeMetadataRequestError('INVALID_YOUTUBE_URL', 'Invalid YouTube URL.');
  }

  const startedAt = Date.now();
  const emitTimeoutDiagnostic = () => {
    try {
      onDiagnostic?.({
        stage: 'metadata',
        code: 'YOUTUBE_METADATA_TIMEOUT',
        elapsedMs: Math.max(0, Date.now() - startedAt),
      });
    } catch {
      // Diagnostics must never change metadata behavior.
    }
  };
  let resp: Response;
  try {
    resp = await fetch(getApiUrl(`/api/youtube/metadata?url=${encodeURIComponent(requestedCanonicalUrl)}`));
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      emitTimeoutDiagnostic();
      throw new YouTubeMetadataRequestError('YOUTUBE_METADATA_TIMEOUT', 'YouTube metadata request timed out.');
    }
    throw new YouTubeMetadataRequestError('YOUTUBE_METADATA_NETWORK_ERROR', 'Could not reach YouTube metadata service. Please try again.');
  }

  if (!resp.ok) {
    let payload: unknown = null;
    try {
      payload = await resp.json();
    } catch {
      // Status-based fallback below is sufficient when the body is not JSON.
    }
    const code = isMetadataRecord(payload) && typeof payload.code === 'string'
      ? payload.code
      : undefined;
    if (code === 'YOUTUBE_METADATA_TIMEOUT' || (!code && resp.status === 408)) {
      emitTimeoutDiagnostic();
    }
    throw new YouTubeMetadataRequestError(
      code ?? (resp.status === 400 ? 'INVALID_YOUTUBE_URL' : 'YOUTUBE_METADATA_PROVIDER_ERROR'),
      metadataErrorMessage(resp.status, code),
    );
  }

  let data: unknown;
  try {
    data = await resp.json();
  } catch {
    throw new YouTubeMetadataRequestError('YOUTUBE_METADATA_INVALID_RESPONSE', 'YouTube metadata returned an invalid response.');
  }
  if (!isMetadataRecord(data)) {
    throw new YouTubeMetadataRequestError('YOUTUBE_METADATA_INVALID_RESPONSE', 'YouTube metadata returned an invalid response.');
  }
  const videoId = data.videoId;
  const canonicalUrl = data.canonicalUrl;
  const title = data.title;
  if (
    typeof videoId !== 'string' || !videoId.trim() ||
    typeof canonicalUrl !== 'string' || !canonicalUrl.trim() ||
    videoId !== requestedVideoId ||
    canonicalUrl !== requestedCanonicalUrl ||
    (title !== undefined && title !== null && typeof title !== 'string')
  ) {
    throw new YouTubeMetadataRequestError('YOUTUBE_METADATA_INVALID_RESPONSE', 'YouTube metadata returned an invalid response.');
  }
  return {
    videoId,
    canonicalUrl,
    title: typeof title === 'string' && title.trim() ? title.trim() : null,
  };
}

export interface TranscribeTextResult {
  language: "ja" | "en" | "my" | "mixed";
  sentences: Array<{
    sentenceId: string;
    originalText: string;
    language: "ja" | "en" | "my";
    japanese: string;
    hiragana: string;
    burmese: string;
    english?: string;
    startTime: number | null;
    endTime: number | null;
    timestampsAvailable: boolean;
    confidence?: number;
  }>;
}

export async function transcribeText(
  text: string,
  language?: "ja" | "en" | "my" | "mixed",
): Promise<TranscribeTextResult> {
  const response = await fetch(getApiUrl("/api/transcribe-text"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, language }),
  });

  const data = (await response.json().catch(() => ({}))) as Partial<TranscribeTextResult> & {
    error?: string;
  };
  if (!response.ok || !Array.isArray(data.sentences)) {
    throw new Error(data.error || `Text transcription failed (HTTP ${response.status}).`);
  }

  return {
    language: data.language ?? "mixed",
    sentences: data.sentences,
  };
}

export class YouTubeGeminiRequestError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'YouTubeGeminiRequestError';
    this.code = code;
    this.status = status;
  }
}

export interface TranscribeYouTubeGeminiInput {
  videoUrl?: string;
  videoId?: string;
  metadata?: { title?: string };
}

export interface TranscribeYouTubeGeminiOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchFn?: (path: string, init?: RequestInit) => Promise<Response>;
}

function isYouTubeGeminiRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function youtubeGeminiErrorMessage(status: number, code?: string): string {
  switch (code) {
    case 'INVALID_YOUTUBE_URL':
    case 'MISSING_VIDEO_ID':
    case 'VIDEO_ID_MISMATCH':
      return 'Invalid YouTube URL or video ID.';
    case 'INVALID_METADATA':
      return 'Invalid YouTube transcription request payload.';
    case 'GEMINI_INTERACTIONS_UNAVAILABLE':
      return 'Gemini video transcription is not available on this server yet.';
    case 'INCOMPLETE_GEMINI_INTERACTION':
    case 'INCOMPLETE_TRANSCRIPT':
      return 'Gemini did not finish the video transcript. Please try again.';
    case 'GEMINI_INTERACTION_FAILED':
      return 'Gemini could not complete this video transcript. Please try again later.';
    case 'GEMINI_LOCATION_UNSUPPORTED':
      return 'Gemini video processing is not available from this server region.';
    case 'GEMINI_AUTHENTICATION_FAILED':
      return 'Gemini authentication failed on the server.';
    case 'GEMINI_PERMISSION_DENIED':
      return 'Gemini denied permission for this request.';
    case 'GEMINI_QUOTA_EXCEEDED':
      return 'Gemini API quota or rate limit was reached. Please try again later.';
    case 'YOUTUBE_VIDEO_UNAVAILABLE':
      return 'This YouTube video is unavailable to Gemini.';
    case 'YOUTUBE_VIDEO_ACCESS_DENIED':
      return 'Gemini is not allowed to access this YouTube video.';
    case 'YOUTUBE_VIDEO_PROCESSING_FAILED':
      return 'Gemini could not finish processing this YouTube video.';
    case 'GEMINI_UNSUPPORTED_INPUT':
      return 'Gemini does not support this video input.';
    case 'GEMINI_INTERACTION_TIMEOUT':
      return 'Gemini video processing timed out. Please try again.';
    case 'GEMINI_UNKNOWN_ERROR':
      return 'Gemini returned an unexpected error.';
    case 'VIDEO_ACCESS_RESTRICTED':
      return 'Gemini cannot access this YouTube video. It may be private, unlisted, region-restricted, or age-restricted.';
    case 'EMPTY_MEDIA':
      return 'No media file was selected.';
    case 'UNSUPPORTED_MEDIA_TYPE':
      return 'Unsupported media type. Upload MP3, M4A, WAV, OGG, FLAC, WEBM, or MP4.';
    case 'GEMINI_MEDIA_UPLOAD_FAILED':
      return 'Gemini could not process the uploaded media file. Please try another file.';
    case 'GEMINI_FILES_UNAVAILABLE':
      return 'The media upload service is temporarily unavailable. Please try again later.';
    case 'REQUEST_TOO_LARGE':
      return 'YouTube transcription request is too large.';
    case 'VIDEO_INPUT_UNSUPPORTED':
      return 'Gemini could not access this YouTube video. Make sure it is public and try again.';
    case 'UNAUTHENTICATED':
    case 'SESSION_INVALID':
    case 'SESSION_EXPIRED':
      return 'Authentication is required. Please sign in again.';
    case 'GEMINI_AUTH_FAILED':
    case 'GEMINI_AUTH_ERROR':
      return 'Gemini is not authorized to process video requests on this server.';
    case 'RATE_LIMITED':
    case 'GEMINI_RATE_LIMITED':
      return 'Gemini API rate limit or quota reached. Please try again later.';
    case 'GEMINI_MODEL_UNAVAILABLE':
    case 'GEMINI_MODEL_NOT_FOUND':
      return 'Gemini model is temporarily unavailable. Please try again later.';
    case 'GEMINI_NETWORK_ERROR':
      return 'Could not reach Gemini. Please try again.';
    case 'GEMINI_TIMEOUT':
      return 'YouTube transcript processing timed out. Please try again.';
    case 'INVALID_GEMINI_RESPONSE':
    case 'INVALID_TIMESTAMPS':
      return 'Gemini returned an invalid transcript response.';
    case 'EMPTY_TRANSCRIPT':
      return 'Gemini returned no transcript sentences for this video.';
  }
  if (status === 400 || status === 422) return 'Invalid YouTube transcription request.';
  if (status === 401 || status === 403) return 'Authentication is required. Please sign in again.';
  if (status === 429) return 'Gemini API rate limit or quota reached. Please try again later.';
  if (status === 503) return 'Gemini is temporarily unavailable. Please try again later.';
  if (status === 504) return 'YouTube transcript processing timed out. Please try again.';
  if (status >= 500) return 'YouTube Gemini processing is temporarily unavailable.';
  return 'YouTube Gemini processing failed.';
}

function validateYouTubeGeminiResponse(
  data: unknown,
  expected: { videoId: string; canonicalUrl: string },
): TranscribeTextResult & { videoId: string; canonicalUrl: string } {
  if (
    !isYouTubeGeminiRecord(data) ||
    data.videoId !== expected.videoId ||
    data.canonicalUrl !== expected.canonicalUrl ||
    (data.language !== 'ja' && data.language !== 'en' && data.language !== 'my' && data.language !== 'mixed') ||
    !Array.isArray(data.sentences) ||
    data.sentences.length === 0
  ) {
    throw new YouTubeGeminiRequestError(
      'INVALID_GEMINI_RESPONSE',
      'Gemini returned an invalid transcript response.',
      502,
    );
  }

  for (const sentence of data.sentences) {
    if (
      !isYouTubeGeminiRecord(sentence) ||
      typeof sentence.sentenceId !== 'string' ||
      typeof sentence.originalText !== 'string' ||
      typeof sentence.japanese !== 'string' ||
      typeof sentence.hiragana !== 'string' ||
      typeof sentence.burmese !== 'string' ||
      (sentence.language !== 'ja' && sentence.language !== 'en' && sentence.language !== 'my') ||
      typeof sentence.startTime !== 'number' ||
      typeof sentence.endTime !== 'number' ||
      !Number.isFinite(sentence.startTime) ||
      !Number.isFinite(sentence.endTime) ||
      sentence.startTime < 0 ||
      sentence.endTime < sentence.startTime
    ) {
      throw new YouTubeGeminiRequestError(
        'INVALID_GEMINI_RESPONSE',
        'Gemini returned an invalid transcript response.',
        502,
      );
    }
  }

  return data as unknown as TranscribeTextResult & { videoId: string; canonicalUrl: string };
}

export async function transcribeYouTubeWithGemini(
  input: TranscribeYouTubeGeminiInput,
  options: TranscribeYouTubeGeminiOptions = {},
): Promise<TranscribeTextResult & { videoId: string; canonicalUrl: string }> {
  if (!isYouTubeGeminiRecord(input)) {
    throw new YouTubeGeminiRequestError('INVALID_REQUEST', 'Request body must be a JSON object.');
  }
  const rawUrl = input.videoUrl;
  const rawId = input.videoId;
  if (rawUrl !== undefined && typeof rawUrl !== 'string') {
    throw new YouTubeGeminiRequestError('INVALID_YOUTUBE_URL', 'Invalid YouTube URL.');
  }
  if (rawId !== undefined && typeof rawId !== 'string') {
    throw new YouTubeGeminiRequestError('MISSING_VIDEO_ID', 'A valid YouTube URL or video ID is required.');
  }

  const candidateUrl = rawUrl?.trim() ||
    (rawId?.trim() ? `https://www.youtube.com/watch?v=${rawId.trim()}` : '');
  const parsed = parseYouTubeUrl(candidateUrl);
  if (!parsed.valid || !parsed.videoId || !parsed.canonicalUrl) {
    const code = !rawUrl?.trim() && !rawId?.trim() ? 'MISSING_VIDEO_ID' : 'INVALID_YOUTUBE_URL';
    throw new YouTubeGeminiRequestError(
      code,
      code === 'MISSING_VIDEO_ID'
        ? 'A valid YouTube URL or video ID is required.'
        : 'Invalid YouTube URL.',
    );
  }
  if (rawId?.trim() && rawId.trim() !== parsed.videoId) {
    throw new YouTubeGeminiRequestError('VIDEO_ID_MISMATCH', 'YouTube videoId does not match videoUrl.');
  }
  const expected = { videoId: parsed.videoId, canonicalUrl: parsed.canonicalUrl };
  const controller = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => controller.abort();
  if (options.signal?.aborted) throw new YouTubeGeminiRequestError('REQUEST_CANCELLED', 'Request cancelled.', 499);
  options.signal?.addEventListener('abort', onCallerAbort, { once: true });
  const timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0
    ? options.timeoutMs!
    : 130_000;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const requestFetch: NonNullable<TranscribeYouTubeGeminiOptions['fetchFn']> = options.fetchFn ??
    ((path, init) => fetch(getApiUrl(path), { ...init, credentials: 'include' }));

  let response: Response;
  try {
    response = await requestFetch('/api/listening-studio/youtube/transcribe', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'NihongoStudio',
      },
      body: JSON.stringify({
        videoUrl: expected.canonicalUrl,
        videoId: expected.videoId,
        metadata: input.metadata,
      }),
      signal: controller.signal,
    });
  } catch (error) {
    if (options.signal?.aborted) {
      throw new YouTubeGeminiRequestError('REQUEST_CANCELLED', 'Request cancelled.', 499);
    }
    if (timedOut || (error instanceof Error && error.name === 'AbortError')) {
      throw new YouTubeGeminiRequestError('GEMINI_TIMEOUT', 'YouTube transcript processing timed out. Please try again.', 504);
    }
    throw new YouTubeGeminiRequestError('GEMINI_NETWORK_ERROR', 'Could not reach YouTube transcript service. Please try again.', 503);
  } finally {
    clearTimeout(timeoutId);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }

  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  const responseCode = isYouTubeGeminiRecord(data)
    ? (typeof data.classification === 'string'
      ? data.classification
      : typeof data.code === 'string' ? data.code : undefined)
    : undefined;
  if (!response.ok) {
    throw new YouTubeGeminiRequestError(
      responseCode ?? 'YOUTUBE_GEMINI_REQUEST_FAILED',
      youtubeGeminiErrorMessage(response.status, responseCode),
      response.status,
    );
  }
  return validateYouTubeGeminiResponse(data, expected);
}

export const YOUTUBE_GEMINI_MEDIA_MAX_BYTES = 50 * 1024 * 1024;

export interface TranscribeYouTubeMediaOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchFn?: (path: string, init?: RequestInit) => Promise<Response>;
}

// User-authorized media upload fallback for YouTube videos without captions.
// The media bytes come from the user's own file; the YouTube URL is only
// identifying metadata and is never sent to Gemini as a fileUri.
export async function transcribeYouTubeMediaWithGemini(
  media: Blob,
  fileName: string,
  mimeType: string,
  durationSeconds: number,
  input: { videoUrl: string; videoId: string; metadata?: { title?: string } },
  options: TranscribeYouTubeMediaOptions = {},
): Promise<TranscribeTextResult & { videoId: string; canonicalUrl: string }> {
  if (!media || media.size === 0) {
    throw new YouTubeGeminiRequestError('EMPTY_MEDIA', 'No media file was selected.', 400);
  }
  if (media.size > YOUTUBE_GEMINI_MEDIA_MAX_BYTES) {
    throw new YouTubeGeminiRequestError('REQUEST_TOO_LARGE', 'The media file exceeds the 50 MB upload limit.', 413);
  }
  const looksSupported =
    /^(audio|video)\//.test(mimeType) ||
    /\.(mp3|m4a|wav|ogg|flac|webm|mp4|mov|mkv|avi)$/i.test(fileName);
  if (!looksSupported) {
    throw new YouTubeGeminiRequestError(
      'UNSUPPORTED_MEDIA_TYPE',
      'Unsupported media type. Upload MP3, M4A, WAV, OGG, FLAC, WEBM, or MP4.',
      400,
    );
  }

  const candidateUrl = input.videoUrl?.trim() ||
    (input.videoId?.trim() ? `https://www.youtube.com/watch?v=${input.videoId.trim()}` : '');
  const parsed = parseYouTubeUrl(candidateUrl);
  if (!parsed.valid || !parsed.videoId || !parsed.canonicalUrl) {
    throw new YouTubeGeminiRequestError('INVALID_YOUTUBE_URL', 'Invalid YouTube URL.', 400);
  }
  if (input.videoId?.trim() && input.videoId.trim() !== parsed.videoId) {
    throw new YouTubeGeminiRequestError('VIDEO_ID_MISMATCH', 'YouTube videoId does not match videoUrl.', 400);
  }
  const expected = { videoId: parsed.videoId, canonicalUrl: parsed.canonicalUrl };

  const controller = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => controller.abort();
  if (options.signal?.aborted) throw new YouTubeGeminiRequestError('REQUEST_CANCELLED', 'Request cancelled.', 499);
  options.signal?.addEventListener('abort', onCallerAbort, { once: true });
  const timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0
    ? options.timeoutMs!
    : 300_000;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const requestFetch: NonNullable<TranscribeYouTubeMediaOptions['fetchFn']> = options.fetchFn ??
    ((path, init) => fetch(getApiUrl(path), { ...init, credentials: 'include' }));

  let response: Response;
  try {
    response = await requestFetch('/api/listening-studio/youtube/transcribe-media', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Requested-With': 'NihongoStudio',
        'x-file-name': encodeURIComponent(fileName),
        'x-mime-type': mimeType || 'application/octet-stream',
        'x-duration-seconds': String(durationSeconds || 0),
        'x-video-url': encodeURIComponent(expected.canonicalUrl),
        'x-video-id': parsed.videoId,
        ...(input.metadata?.title ? { 'x-video-title': encodeURIComponent(input.metadata.title) } : {}),
      },
      body: media,
      signal: controller.signal,
    });
  } catch (error) {
    if (options.signal?.aborted) {
      throw new YouTubeGeminiRequestError('REQUEST_CANCELLED', 'Request cancelled.', 499);
    }
    if (timedOut || (error instanceof Error && error.name === 'AbortError')) {
      throw new YouTubeGeminiRequestError('GEMINI_TIMEOUT', 'YouTube transcript processing timed out. Please try again.', 504);
    }
    throw new YouTubeGeminiRequestError('GEMINI_NETWORK_ERROR', 'Could not reach YouTube transcript service. Please try again.', 503);
  } finally {
    clearTimeout(timeoutId);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }

  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  const responseCode = isYouTubeGeminiRecord(data)
    ? (typeof data.classification === 'string'
      ? data.classification
      : typeof data.code === 'string' ? data.code : undefined)
    : undefined;
  if (!response.ok) {
    throw new YouTubeGeminiRequestError(
      responseCode ?? 'YOUTUBE_GEMINI_REQUEST_FAILED',
      youtubeGeminiErrorMessage(response.status, responseCode),
      response.status,
    );
  }
  return validateYouTubeGeminiResponse(data, expected);
}

export async function enrichSubtitleSentences(
  sentences: Array<{ id: string; japanese: string }>,
  language: 'ja' | 'en' | 'my' | 'mixed' = 'ja'
): Promise<Array<{ id: string; hiragana: string; romaji: string; burmese: string }>> {
  const response = await fetch(getApiUrl('/api/translate-sentences'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sentences, language }),
  });

  if (!response.ok) {
    const data = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || `Subtitle translation failed (HTTP ${response.status}).`);
  }

  const data = (await response.json()) as {
    sentences?: Array<{ id: string; hiragana: string; romaji: string; burmese: string }>;
  };
  return data.sentences ?? [];
}

export async function enrichJapaneseUtterance(
  japanese: string,
  speaker: 'user' | 'assistant',
  mode: string,
  level: string
): Promise<{
  hiragana: string;
  romaji: string;
  burmese: string;
  grammarNote?: string;
  naturalSuggestion?: string;
}> {
  const response = await fetch(getApiUrl('/api/kaiwa/enrich'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ japanese, speaker, mode, level }),
  });

  if (!response.ok) {
    const data = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || `Enrichment failed (HTTP ${response.status}).`);
  }

  return (await response.json()) as {
    hiragana: string;
    romaji: string;
    burmese: string;
    grammarNote?: string;
    naturalSuggestion?: string;
  };
}

export interface SpeakingEvaluationResult {
  heardJapanese: string;
  heardHiragana: string;
  matchLevel: 'accurate' | 'close' | 'needs_practice';
  pronunciationFeedback: string;
  grammarFeedback: string;
  naturalSuggestion: string;
  burmeseExplanation: string;
}

export async function evaluateSpeakingRecording(
  blob: Blob,
  targetJapanese: string,
  recognizedTranscript: string,
  level: string
): Promise<SpeakingEvaluationResult> {
  const response = await fetch(getApiUrl('/api/speaking/evaluate'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'x-mime-type': blob.type || 'audio/webm',
      'x-target-japanese': encodeURIComponent(targetJapanese),
      'x-recognized-text': encodeURIComponent(recognizedTranscript || ''),
      'x-level': encodeURIComponent(level || 'Intermediate'),
    },
    body: blob,
  });

  const data = (await response.json().catch(() => ({}))) as Partial<SpeakingEvaluationResult> & {
    error?: string;
  };
  if (!response.ok || !data.pronunciationFeedback) {
    throw new Error(data.error || `Speaking evaluation failed (HTTP ${response.status}).`);
  }

  return {
    heardJapanese: data.heardJapanese || '',
    heardHiragana: data.heardHiragana || '',
    matchLevel: data.matchLevel || 'close',
    pronunciationFeedback: data.pronunciationFeedback,
    grammarFeedback: data.grammarFeedback || '',
    naturalSuggestion: data.naturalSuggestion || '',
    burmeseExplanation: data.burmeseExplanation || '',
  };
}

export interface KaiwaChatTurnResult {
  japanese: string;
  hiragana: string;
  romaji: string;
  burmese: string;
  grammarNote: string;
  naturalSuggestion: string;
  userHiragana: string;
  userRomaji: string;
  userBurmese: string;
}

export async function sendKaiwaTextTurn(
  mode: string,
  level: string,
  message: string,
  history: Array<{ role: 'user' | 'assistant'; japanese: string }>
): Promise<KaiwaChatTurnResult> {
  const response = await fetch(getApiUrl('/api/kaiwa/chat'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode, level, message, history }),
  });

  const data = (await response.json().catch(() => ({}))) as Partial<KaiwaChatTurnResult> & {
    error?: string;
  };
  if (!response.ok || !data.japanese) {
    throw new Error(data.error || `Kaiwa chat turn failed (HTTP ${response.status}).`);
  }

  return {
    japanese: data.japanese,
    hiragana: data.hiragana || '',
    romaji: data.romaji || '',
    burmese: data.burmese || '',
    grammarNote: data.grammarNote || '',
    naturalSuggestion: data.naturalSuggestion || '',
    userHiragana: data.userHiragana || '',
    userRomaji: data.userRomaji || '',
    userBurmese: data.userBurmese || '',
  };
}

export interface ExtractedVocabItem {
  word: string;
  hiragana: string;
  romaji: string;
  burmeseMeaning: string;
  englishMeaning: string;
  jlptLevel: 'N5' | 'N4' | 'N3' | 'N2' | 'N1';
}

export async function extractVocabularyFromSentence(
  japanese: string,
  burmese?: string,
  language: 'ja' | 'en' | 'my' | 'mixed' = 'ja'
): Promise<ExtractedVocabItem[]> {
  const response = await fetch(getApiUrl('/api/vocab/extract'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ japanese, burmese, language }),
  });

  const data = (await response.json().catch(() => ({}))) as {
    items?: ExtractedVocabItem[];
    error?: string;
  };
  if (!response.ok) {
    throw new Error(data.error || `Vocabulary extraction failed (HTTP ${response.status}).`);
  }

  return data.items ?? [];
}

