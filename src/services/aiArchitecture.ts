import { ChunkProgressStats, ChunkStatusSummary, TranscriptProcessingStage } from '../types';
import { getApiUrl } from '../utils/apiConfig';
import { parseYouTubeUrl } from '../utils/format';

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

  if (!response.ok && !response.body) {
    throw new Error(`Audio preparation failed (HTTP ${response.status}).`);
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

  if (!response.ok && !response.body) {
    throw new Error(`Video transcription job failed (HTTP ${response.status}).`);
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

  if (!response.ok && !response.body) {
    throw new Error(`Transcription request failed (HTTP ${response.status}).`);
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

