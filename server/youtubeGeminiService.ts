import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { batchConvertJapaneseToHiragana } from '../src/services/japaneseMorphology.ts';

const DEFAULT_MODEL = process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite';
const DEFAULT_TIMEOUT_MS = 120_000;
const RETRY_DELAYS_MS = [2_000, 4_000] as const;
const MAX_METADATA_TITLE_CHARS = 200;
const INTERACTION_POLL_INTERVAL_MS = 1_500;

// Media ingestion limits for the user-authorized upload fallback. These mirror
// the existing /api/transcribe pipeline: 50 MB request cap, Files API upload for
// video or files above 10 MB, inline base64 data for small audio.
const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
const INLINE_DATA_MAX_BYTES = 10 * 1024 * 1024;
const MEDIA_POLL_ATTEMPTS = 25;
const MEDIA_POLL_INTERVAL_MS = 1_200;
const ALLOWED_MEDIA_MIME_PREFIXES = ['audio/', 'video/'] as const;

const EXTENSION_MIME_TYPES: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
};

export interface YouTubeGeminiSentence {
  sentenceId: string;
  originalText: string;
  language: 'ja' | 'en' | 'my';
  japanese: string;
  hiragana: string;
  burmese: string;
  english?: string;
  startTime: number;
  endTime: number;
  timestampsAvailable: true;
}

export interface YouTubeGeminiResult {
  videoId: string;
  canonicalUrl: string;
  language: 'ja' | 'en' | 'my' | 'mixed';
  sentences: YouTubeGeminiSentence[];
}

export interface YouTubeGeminiRequestInput {
  videoUrl?: unknown;
  videoId?: unknown;
  metadata?: unknown;
}

export interface YouTubeGeminiMediaInput {
  videoUrl?: unknown;
  videoId?: unknown;
  metadata?: unknown;
}

export interface YouTubeGeminiMediaFile {
  data: Uint8Array;
  mimeType: string;
  fileName: string;
}

export interface YouTubeGeminiFilesApi {
  upload: (params: {
    file: string;
    config?: { mimeType?: string };
  }) => Promise<{
    name?: string;
    uri?: string;
    state?: string;
    mimeType?: string;
  }>;
  get: (params: { name: string }) => Promise<{
    name?: string;
    uri?: string;
    state?: string;
    mimeType?: string;
  }>;
}

export interface YouTubeGeminiAiClient {
  models: {
    generateContent: (params: any) => Promise<{ text?: string }>;
  };
  interactions?: {
    create: (params: any, options?: any) => Promise<YouTubeGeminiInteraction>;
    get?: (id: string, params?: any, options?: any) => Promise<YouTubeGeminiInteraction>;
    cancel?: (id: string, params?: any, options?: any) => Promise<unknown>;
  };
  files?: YouTubeGeminiFilesApi;
}

export interface YouTubeGeminiInteraction {
  id?: string;
  status?: string;
  output_text?: string;
  steps?: Array<{
    type?: string;
    content?: Array<{ type?: string; text?: string }>;
  }>;
}

export interface YouTubeGeminiServiceOptions {
  ai?: YouTubeGeminiAiClient;
  model?: string;
  timeoutMs?: number;
  maxRetries?: number;
  signal?: AbortSignal;
  retrySleep?: (ms: number) => Promise<void>;
  requestId?: string;
  diagnostic?: (diagnostic: YouTubeGeminiDiagnostic) => void;
}

export type YouTubeGeminiProviderClassification =
  | 'GEMINI_LOCATION_UNSUPPORTED'
  | 'GEMINI_AUTHENTICATION_FAILED'
  | 'GEMINI_PERMISSION_DENIED'
  | 'GEMINI_QUOTA_EXCEEDED'
  | 'YOUTUBE_VIDEO_UNAVAILABLE'
  | 'YOUTUBE_VIDEO_ACCESS_DENIED'
  | 'YOUTUBE_VIDEO_PROCESSING_FAILED'
  | 'GEMINI_UNSUPPORTED_INPUT'
  | 'GEMINI_INTERACTION_TIMEOUT'
  | 'GEMINI_NETWORK_ERROR'
  | 'GEMINI_MODEL_UNAVAILABLE'
  | 'GEMINI_UNKNOWN_ERROR';

export interface YouTubeGeminiProviderConfig {
  enterprise: boolean;
  project?: string;
  location?: string;
  apiKey?: string;
}

export interface YouTubeGeminiMediaOptions
  extends Omit<YouTubeGeminiServiceOptions, 'ai'> {
  ai?: YouTubeGeminiAiClient;
  media: YouTubeGeminiMediaFile;
  tempDir?: string;
  maxMediaBytes?: number;
}

export class YouTubeGeminiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly providerStatus?: number;
  readonly providerCode?: string;
  readonly stage?: YouTubeGeminiDiagnosticStage;
  readonly classification?: YouTubeGeminiProviderClassification;

  constructor(status: number, code: string, message: string, details: { providerStatus?: number; providerCode?: string; stage?: YouTubeGeminiDiagnosticStage; classification?: YouTubeGeminiProviderClassification } = {}) {
    super(message);
    this.name = 'YouTubeGeminiError';
    this.status = status;
    this.code = code;
    this.providerStatus = details.providerStatus;
    this.providerCode = details.providerCode;
    this.stage = details.stage;
    this.classification = details.classification;
  }
}

export type YouTubeGeminiDiagnosticStage =
  | 'INTERACTION_CREATION'
  | 'BACKGROUND_POLLING'
  | 'VIDEO_PROCESSING'
  | 'TRANSCRIPT_GENERATION';

export interface YouTubeGeminiDiagnostic {
  requestId?: string;
  videoId?: string;
  model: string;
  stage: YouTubeGeminiDiagnosticStage;
  interactionId?: string;
  providerHttpStatus?: number;
  providerCode?: string;
  providerStatus?: string;
  sanitizedMessage: string;
  internalCode: string;
  providerClassification?: YouTubeGeminiProviderClassification;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseYouTubeVideoInput(
  videoUrl: unknown,
  videoId: unknown,
): { videoId: string; canonicalUrl: string } {
  if (videoUrl !== undefined && videoUrl !== null && typeof videoUrl !== 'string') {
    throw new YouTubeGeminiError(400, 'INVALID_YOUTUBE_URL', 'YouTube URL must be a string.');
  }
  if (videoId !== undefined && videoId !== null && typeof videoId !== 'string') {
    throw new YouTubeGeminiError(400, 'MISSING_VIDEO_ID', 'A valid YouTube URL or video ID is required.');
  }

  const idPattern = /^[a-zA-Z0-9_-]{11}$/;
  if (typeof videoUrl === 'string' && videoUrl.trim()) {
    const trimmed = videoUrl.trim();
    if (trimmed.length > 2_048) {
      throw new YouTubeGeminiError(400, 'INVALID_YOUTUBE_URL', 'YouTube URL is too long.');
    }
    try {
      const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
      const parsed = new URL(withProtocol);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
        throw new Error('Invalid protocol or authority');
      }
      const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
      let extracted: string | null = null;
      if (host === 'youtube.com' || host === 'm.youtube.com') {
        if (parsed.pathname === '/watch' || parsed.pathname === '/watch/') {
          const ids = parsed.searchParams.getAll('v');
          if (ids.length === 1) extracted = ids[0];
        } else {
          extracted = parsed.pathname.match(/^\/(?:shorts|embed|live)\/([a-zA-Z0-9_-]+)\/?$/)?.[1] ?? null;
        }
      } else if (host === 'youtu.be') {
        extracted = parsed.pathname.match(/^\/([a-zA-Z0-9_-]+)\/?$/)?.[1] ?? null;
      }
      if (!extracted || !idPattern.test(extracted)) {
        throw new Error('Invalid YouTube video ID');
      }
      if (typeof videoId === 'string' && videoId.trim() && videoId.trim() !== extracted) {
        throw new YouTubeGeminiError(400, 'VIDEO_ID_MISMATCH', 'YouTube videoId does not match videoUrl.');
      }
      return {
        videoId: extracted,
        canonicalUrl: `https://www.youtube.com/watch?v=${extracted}`,
      };
    } catch (err) {
      if (err instanceof YouTubeGeminiError) throw err;
      throw new YouTubeGeminiError(400, 'INVALID_YOUTUBE_URL', 'Invalid YouTube URL.');
    }
  }

  if (typeof videoId === 'string' && idPattern.test(videoId.trim())) {
    const cleanId = videoId.trim();
    return {
      videoId: cleanId,
      canonicalUrl: `https://www.youtube.com/watch?v=${cleanId}`,
    };
  }

  throw new YouTubeGeminiError(400, 'MISSING_VIDEO_ID', 'A valid YouTube URL or video ID is required.');
}

function parseMetadataTitle(metadata: unknown): string {
  if (metadata === undefined || metadata === null) return '';
  if (!isRecord(metadata)) {
    throw new YouTubeGeminiError(400, 'INVALID_METADATA', 'Metadata must be a JSON object.');
  }
  const rawTitle = metadata.title;
  if (rawTitle !== undefined && typeof rawTitle !== 'string') {
    throw new YouTubeGeminiError(400, 'INVALID_METADATA', 'Metadata title must be a string.');
  }
  const title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
  if (title.length > MAX_METADATA_TITLE_CHARS) {
    throw new YouTubeGeminiError(400, 'INVALID_METADATA', 'Metadata title is too long.');
  }
  return title;
}

function stripJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

export function validateYouTubeGeminiSegments(
  rawText: string,
  options: { requireHiragana?: boolean } = {},
): { language: 'ja' | 'en' | 'my' | 'mixed'; items: Array<{ sentenceId: string; startTime: number; endTime: number; originalText: string; language: 'ja' | 'en' | 'my'; japanese: string; hiragana: string; burmese: string }> } {
  if (!rawText.trim()) {
    throw new YouTubeGeminiError(502, 'INVALID_GEMINI_RESPONSE', 'Gemini returned an empty response.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonFence(rawText));
  } catch {
    throw new YouTubeGeminiError(502, 'INVALID_GEMINI_RESPONSE', 'Gemini returned invalid transcript JSON.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new YouTubeGeminiError(502, 'INVALID_GEMINI_RESPONSE', 'Gemini returned an invalid transcript structure.');
  }

  const record = parsed as { language?: unknown; sentences?: unknown };
  if (!Array.isArray(record.sentences)) {
    throw new YouTubeGeminiError(502, 'INVALID_GEMINI_RESPONSE', 'Gemini returned an invalid transcript structure.');
  }
  if (record.sentences.length === 0) {
    throw new YouTubeGeminiError(422, 'EMPTY_TRANSCRIPT', 'Gemini returned no transcript sentences for this video.');
  }

  const items: Array<{
    sentenceId: string;
    startTime: number;
    endTime: number;
    originalText: string;
    language: 'ja' | 'en' | 'my';
    japanese: string;
    hiragana: string;
    burmese: string;
  }> = [];
  const seenSentenceIds = new Set<string>();
  let prevStart = -1;

  for (let i = 0; i < record.sentences.length; i += 1) {
    const raw = record.sentences[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new YouTubeGeminiError(502, 'INVALID_GEMINI_RESPONSE', 'Malformed transcript sentence from Gemini.');
    }
    const item = raw as Record<string, unknown>;
    const startTime = item.startTime;
    const endTime = item.endTime;
    if (
      typeof startTime !== 'number' ||
      typeof endTime !== 'number' ||
      !Number.isFinite(startTime) ||
      !Number.isFinite(endTime) ||
      startTime < 0 ||
      endTime < startTime ||
      startTime < prevStart
    ) {
      throw new YouTubeGeminiError(
        422,
        'INVALID_TIMESTAMPS',
        'Gemini returned missing, non-chronological, or invalid timestamps.',
      );
    }
    prevStart = startTime;

    const sentenceId = typeof item.sentenceId === 'string' && item.sentenceId.trim()
      ? item.sentenceId.trim()
      : `s${String(i + 1).padStart(3, '0')}`;
    if (seenSentenceIds.has(sentenceId)) {
      throw new YouTubeGeminiError(502, 'INVALID_GEMINI_RESPONSE', 'Gemini returned duplicate sentence IDs.');
    }
    seenSentenceIds.add(sentenceId);

    const originalText = typeof item.originalText === 'string' ? item.originalText.trim() : '';
    const japanese = typeof item.japanese === 'string' ? item.japanese.trim() : originalText;
    const hiragana = typeof item.hiragana === 'string' ? item.hiragana.trim() : '';
    const burmese = typeof item.burmese === 'string' ? item.burmese.trim() : '';
    if (!originalText && !japanese) {
      throw new YouTubeGeminiError(422, 'INVALID_GEMINI_RESPONSE', 'Gemini returned an empty transcript sentence.');
    }
    const lang = item.language === 'en' || item.language === 'my' ? item.language : 'ja';
    if (options.requireHiragana && lang === 'ja' && !hiragana) {
      throw new YouTubeGeminiError(502, 'INVALID_GEMINI_RESPONSE', 'Gemini omitted the Hiragana reading.');
    }
    items.push({
      sentenceId,
      startTime: Number(startTime.toFixed(2)),
      endTime: Number(endTime.toFixed(2)),
      originalText: originalText || japanese,
      language: lang,
      japanese: japanese || originalText,
      hiragana,
      burmese,
    });
  }

  const topLang =
    record.language === 'ja' ||
    record.language === 'en' ||
    record.language === 'my' ||
    record.language === 'mixed'
      ? record.language
      : 'ja';

  return { language: topLang, items };
}

type ProviderErrorCategory =
  | 'LOCATION_RESTRICTED'
  | 'ACCESS_RESTRICTED'
  | 'AUTHENTICATION'
  | 'PERMISSION_DENIED'
  | 'RATE_LIMITED'
  | 'MODEL_UNAVAILABLE'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'UNSUPPORTED'
  | 'INVALID_REQUEST'
  | 'NOT_FOUND'
  | 'PROVIDER_ERROR'
  | 'UNKNOWN';

function providerErrorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current !== undefined && current !== null && chain.length < 3 && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = isRecord(current) ? current.cause : undefined;
  }
  return chain;
}

function providerStatus(error: unknown): number | null {
  for (const item of providerErrorChain(error)) {
    if (!isRecord(item)) continue;
    const rawStatus = item.status ?? item.statusCode;
    if (rawStatus === undefined || rawStatus === null) continue;
    const status = Number(rawStatus);
    if (Number.isFinite(status) && status > 0) return status;
  }
  return null;
}

function providerSignature(error: unknown): string {
  const parts: string[] = [];
  for (const item of providerErrorChain(error)) {
    if (typeof item === 'string') {
      parts.push(item.slice(0, 1_024));
      continue;
    }
    if (!isRecord(item)) continue;
    const name = typeof item.name === 'string' ? item.name.slice(0, 128) : '';
    const code = typeof item.code === 'string' || typeof item.code === 'number'
      ? String(item.code).slice(0, 128)
      : '';
    const message = item instanceof Error
      ? item.message.slice(0, 1_024)
      : typeof item.message === 'string'
        ? item.message.slice(0, 1_024)
        : '';
    const body = typeof item.body === 'string' ? item.body.slice(0, 2_048) : '';
    parts.push(`${name} ${code} ${message} ${body}`);
  }
  return parts.join(' ').slice(0, 4_096);
}

function providerField(error: unknown, fields: string[]): string | undefined {
  for (const item of providerErrorChain(error)) {
    if (!isRecord(item)) continue;
    for (const field of fields) {
      const value = item[field];
      if (typeof value === 'string' || typeof value === 'number') return String(value).slice(0, 128);
    }
  }
  return undefined;
}

function sanitizeDiagnosticMessage(error: unknown): string {
  let message = providerSignature(error)
    .replace(/https?:\/\/[^\s"']+/gi, '[URL_REDACTED]')
    .replace(/(?:x-goog-api-key|api[_-]?key|authorization|cookie)\s*[:=]\s*[^\s,;]+/gi, '[SECRET_REDACTED]')
    .replace(/\b[A-Za-z0-9_-]{11}\b/g, '[VIDEO_ID_REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  return (message || 'Gemini provider request failed.').slice(0, 512);
}

function diagnosticCode(category: ProviderErrorCategory): string {
  switch (category) {
    case 'LOCATION_RESTRICTED': return 'GEMINI_LOCATION_UNSUPPORTED';
    case 'ACCESS_RESTRICTED': return 'VIDEO_ACCESS_RESTRICTED';
    case 'AUTHENTICATION': return 'GEMINI_AUTH_ERROR';
    case 'PERMISSION_DENIED': return 'GEMINI_PERMISSION_DENIED';
    case 'RATE_LIMITED': return 'GEMINI_QUOTA_ERROR';
    case 'UNSUPPORTED': return 'VIDEO_INPUT_UNSUPPORTED';
    default: return 'GEMINI_UNKNOWN_ERROR';
  }
}

function providerClassification(category: ProviderErrorCategory, signature = ''): YouTubeGeminiProviderClassification {
  switch (category) {
    case 'LOCATION_RESTRICTED': return 'GEMINI_LOCATION_UNSUPPORTED';
    case 'AUTHENTICATION': return 'GEMINI_AUTHENTICATION_FAILED';
    case 'PERMISSION_DENIED': return 'GEMINI_PERMISSION_DENIED';
    case 'RATE_LIMITED': return 'GEMINI_QUOTA_EXCEEDED';
    case 'ACCESS_RESTRICTED':
      return /private|deleted|removed|unavailable|does not exist|not found/i.test(signature)
        ? 'YOUTUBE_VIDEO_UNAVAILABLE'
        : 'YOUTUBE_VIDEO_ACCESS_DENIED';
    case 'UNSUPPORTED': return 'GEMINI_UNSUPPORTED_INPUT';
    case 'TIMEOUT': return 'GEMINI_INTERACTION_TIMEOUT';
    case 'NETWORK': return 'GEMINI_NETWORK_ERROR';
    case 'MODEL_UNAVAILABLE': return 'GEMINI_MODEL_UNAVAILABLE';
    case 'PROVIDER_ERROR': return 'YOUTUBE_VIDEO_PROCESSING_FAILED';
    default: return 'GEMINI_UNKNOWN_ERROR';
  }
}

function emitDiagnostic(
  options: YouTubeGeminiServiceOptions,
  details: { error: unknown; stage: YouTubeGeminiDiagnosticStage; model: string; videoId?: string; interactionId?: string },
): void {
  if (!options.diagnostic) return;
  const category = classifyProviderError(details.error);
  const providerStatusValue = providerStatus(details.error);
  options.diagnostic({
    requestId: options.requestId,
    videoId: details.videoId,
    model: details.model,
    stage: details.stage,
    interactionId: details.interactionId,
    providerHttpStatus: providerStatusValue ?? undefined,
    providerCode: providerField(details.error, ['code', 'errorCode']),
    providerStatus: providerField(details.error, ['status', 'errorStatus']),
    sanitizedMessage: sanitizeDiagnosticMessage(details.error),
    internalCode: diagnosticCode(category),
    providerClassification: providerClassification(category, providerSignature(details.error)),
  });
}

function classifyProviderError(error: unknown): ProviderErrorCategory {
  const status = providerStatus(error);
  const signature = providerSignature(error);

  if (/user location.{0,40}not supported|location.{0,40}not supported for (?:the )?api|region.{0,40}(?:restricted|not supported)/i.test(signature)) {
    return 'LOCATION_RESTRICTED';
  }
  if (status === 401 || /API_KEY_INVALID|UNAUTHENTICATED|invalid api key/i.test(signature)) {
    return 'AUTHENTICATION';
  }
  const accessRestricted = /(?:private.{0,40}(?:video|youtube)|(?:video|youtube).{0,40}private|unlisted|not authorized to access|not accessible|cannot be accessed|video unavailable|youtube.{0,40}(?:blocked|restricted))/i.test(signature);
  if (accessRestricted && (status === 400 || status === 403 || status === 404 || status === 422 || status === null)) {
    return 'ACCESS_RESTRICTED';
  }
  if (status === 403 || /PERMISSION_DENIED|permission denied/i.test(signature)) {
    return 'PERMISSION_DENIED';
  }
  if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate.?limit|\b429\b/i.test(signature)) {
    return 'RATE_LIMITED';
  }
  if (status === 503 || status === 529 || /UNAVAILABLE|high demand|OVERLOADED|\b503\b|\b529\b/i.test(signature)) {
    return 'MODEL_UNAVAILABLE';
  }
  if (
    status === 408 ||
    status === 504 ||
    /RequestTimeoutError|ETIMEDOUT|TIMEOUT|timed out|request timeout|network timeout|DEADLINE_EXCEEDED|GATEWAY_TIMEOUT|gateway timeout|\b504\b/i.test(signature)
  ) {
    return 'TIMEOUT';
  }
  if (
    status === null &&
    /APIConnectionError|ConnectionError|ECONNRESET|ECONNREFUSED|EPIPE|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_|fetch failed|failed to fetch|socket hang up|wsasend|network (?:error|failure)/i.test(signature)
  ) {
    return 'NETWORK';
  }
  if (status === 404 || /NOT_FOUND|invalid model/i.test(signature)) {
    return 'NOT_FOUND';
  }

  const unsupportedInput = /unsupported[^.]{0,80}(?:video|media|file)|(?:video|media|file)[^.]{0,80}unsupported/i.test(signature);
  if (unsupportedInput && (status === null || status === 400 || status === 422)) {
    return 'UNSUPPORTED';
  }
  if (status === 400 || status === 422 || /INVALID_ARGUMENT|INVALID_REQUEST/i.test(signature)) {
    return 'INVALID_REQUEST';
  }
  if (status !== null && status >= 500) return 'PROVIDER_ERROR';
  return 'UNKNOWN';
}

function isRetryableProviderError(error: unknown): boolean {
  const category = classifyProviderError(error);
  return (
    category === 'MODEL_UNAVAILABLE' ||
    category === 'NETWORK' ||
    category === 'TIMEOUT' ||
    category === 'PROVIDER_ERROR'
  );
}

function providerError(error: unknown, stage?: YouTubeGeminiDiagnosticStage): YouTubeGeminiError {
  if (error instanceof YouTubeGeminiError) return error;
  switch (classifyProviderError(error)) {
    case 'LOCATION_RESTRICTED':
      return new YouTubeGeminiError(403, 'GEMINI_LOCATION_UNSUPPORTED', 'Gemini video processing is not available from this server region.', { stage, classification: 'GEMINI_LOCATION_UNSUPPORTED' });
    case 'AUTHENTICATION':
      return new YouTubeGeminiError(502, 'GEMINI_AUTH_ERROR', 'Gemini authentication failed.', { providerStatus: providerStatus(error) ?? undefined, providerCode: providerField(error, ['code', 'errorCode']), stage, classification: 'GEMINI_AUTHENTICATION_FAILED' });
    case 'PERMISSION_DENIED':
      return new YouTubeGeminiError(403, 'GEMINI_PERMISSION_DENIED', 'Gemini denied permission for this request.', { providerStatus: providerStatus(error) ?? undefined, providerCode: providerField(error, ['code', 'errorCode']), stage, classification: 'GEMINI_PERMISSION_DENIED' });
    case 'RATE_LIMITED':
      return new YouTubeGeminiError(429, 'GEMINI_RATE_LIMITED', 'Gemini API rate limit or quota reached. Please try again later.', { stage, classification: 'GEMINI_QUOTA_EXCEEDED' });
    case 'MODEL_UNAVAILABLE':
      return new YouTubeGeminiError(503, 'GEMINI_MODEL_UNAVAILABLE', 'Gemini model is temporarily unavailable.', { stage, classification: 'GEMINI_MODEL_UNAVAILABLE' });
    case 'TIMEOUT':
      return new YouTubeGeminiError(504, 'GEMINI_TIMEOUT', 'Gemini YouTube video processing timed out.', { stage, classification: 'GEMINI_INTERACTION_TIMEOUT' });
    case 'NETWORK':
      return new YouTubeGeminiError(503, 'GEMINI_NETWORK_ERROR', 'Could not reach Gemini. Please try again.', { stage, classification: 'GEMINI_NETWORK_ERROR' });
    case 'UNSUPPORTED':
      return new YouTubeGeminiError(422, 'VIDEO_INPUT_UNSUPPORTED', 'Gemini could not process this YouTube video input.', { stage, classification: 'GEMINI_UNSUPPORTED_INPUT' });
    case 'ACCESS_RESTRICTED':
      return new YouTubeGeminiError(422, 'VIDEO_ACCESS_RESTRICTED', 'Gemini could not access this YouTube video.', { stage, classification: providerClassification('ACCESS_RESTRICTED', providerSignature(error)) });
    case 'INVALID_REQUEST':
      return new YouTubeGeminiError(400, 'INVALID_REQUEST', 'Gemini rejected the transcription request.', { stage, classification: 'GEMINI_UNKNOWN_ERROR' });
    case 'NOT_FOUND':
      return new YouTubeGeminiError(502, 'GEMINI_MODEL_NOT_FOUND', 'The configured Gemini model endpoint was not found.', { stage, classification: 'GEMINI_MODEL_UNAVAILABLE' });
    case 'PROVIDER_ERROR':
    case 'UNKNOWN':
    default:
      return new YouTubeGeminiError(502, 'GEMINI_API_ERROR', 'Gemini processing failed.', { stage, classification: 'YOUTUBE_VIDEO_PROCESSING_FAILED' });
  }
}

function requestCancelled(): YouTubeGeminiError {
  return new YouTubeGeminiError(499, 'REQUEST_CANCELLED', 'YouTube transcript processing was cancelled.');
}

async function generateWithDeadline(
  generate: (signal: AbortSignal) => Promise<{ text?: string }>,
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<{ text?: string }> {
  const controller = new AbortController();
  const timeoutError = new YouTubeGeminiError(504, 'GEMINI_TIMEOUT', 'Gemini YouTube video processing timed out.');
  const cancelError = requestCancelled();
  let timedOut = false;
  let callerAborted = false;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let onCallerAbort: (() => void) | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(timeoutError);
    }, timeoutMs);
  });
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onCallerAbort = () => {
      callerAborted = true;
      controller.abort();
      reject(cancelError);
    };
    if (callerSignal?.aborted) onCallerAbort();
    else callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  });

  try {
    return await Promise.race([
      generate(controller.signal),
      timeoutPromise,
      abortPromise,
    ]);
  } catch (error) {
    if (callerAborted || callerSignal?.aborted) throw cancelError;
    if (timedOut) throw timeoutError;
    throw error;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (callerSignal && onCallerAbort) callerSignal.removeEventListener('abort', onCallerAbort);
  }
}

// Shared Gemini call for both the captions flow and the media upload flow:
// bounded retries, deadline/abort handling, and the fixed transcript schema.
async function generateTranscriptText(options: {
  ai: YouTubeGeminiAiClient;
  model: string;
  timeoutMs: number;
  maxRetries: number;
  signal?: AbortSignal;
  retrySleep?: (ms: number) => Promise<void>;
  parts: unknown[];
}): Promise<string> {
  const { ai, model, timeoutMs, maxRetries, signal, parts } = options;
  const sleep = options.retrySleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let rawText = '';
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (signal?.aborted) throw requestCancelled();
    try {
      const resp = await generateWithDeadline(
        (abortSignal) => ai.models.generateContent({
          model,
          contents: {
            parts,
          },
          config: {
            ...(model.startsWith('gemini-4')
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : {}),
            abortSignal,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                language: { type: Type.STRING },
                sentences: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      sentenceId: { type: Type.STRING },
                      startTime: { type: Type.NUMBER },
                      endTime: { type: Type.NUMBER },
                      originalText: { type: Type.STRING },
                      language: { type: Type.STRING },
                      japanese: { type: Type.STRING },
                      burmese: { type: Type.STRING },
                    },
                    required: ['sentenceId', 'startTime', 'endTime', 'originalText', 'language', 'japanese', 'burmese'],
                  },
                },
              },
              required: ['language', 'sentences'],
            },
          },
        }),
        signal,
        timeoutMs,
      );
      rawText = typeof resp?.text === 'string' ? resp.text.trim() : '';
      lastError = undefined;
      break;
    } catch (error) {
      if (signal?.aborted) throw requestCancelled();
      const classified = providerError(error);
      lastError = classified;
      if (attempt === maxRetries || !isRetryableProviderError(error)) throw classified;
      await sleep(RETRY_DELAYS_MS[attempt] ?? 3_000);
      if (signal?.aborted) throw requestCancelled();
    }
  }
  if (lastError) throw lastError;
  return rawText;
}

// Shared validation + Japanese/Hiragana/Burmese mapping for both flows.
// Romaji is intentionally never generated or returned.
async function buildYouTubeGeminiResult(
  videoId: string,
  canonicalUrl: string,
  validated: ReturnType<typeof validateYouTubeGeminiSegments>,
): Promise<YouTubeGeminiResult> {
  const jaItems = validated.items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.language === 'ja');
  const hiraganaByIndex = new Map<number, string>();
  if (jaItems.length > 0) {
    try {
      const readings = await batchConvertJapaneseToHiragana(
        jaItems.map(({ item }) => item.japanese),
        { preserveKatakana: true },
      );
      jaItems.forEach(({ index }, readingIndex) => {
        hiraganaByIndex.set(index, readings[readingIndex]?.hiragana || validated.items[index]?.hiragana || '');
      });
    } catch {
      // Preserve Japanese source text when local Hiragana conversion fails.
    }
  }

  return {
    videoId,
    canonicalUrl,
    language: validated.language,
    sentences: validated.items.map((item, index) => ({
      sentenceId: item.sentenceId,
      originalText: item.originalText,
      language: item.language,
      japanese: item.japanese,
      hiragana: hiraganaByIndex.get(index) ?? item.hiragana,
      burmese: item.burmese,
      ...(item.language === 'en' ? { english: item.originalText } : {}),
      startTime: item.startTime,
      endTime: item.endTime,
      timestampsAvailable: true,
    })),
  };
}

export function resolveYouTubeGeminiProviderConfig(
  env: NodeJS.ProcessEnv = process.env,
): YouTubeGeminiProviderConfig {
  const provider = env.GEMINI_PROVIDER?.trim().toLowerCase() || 'developer';
  if (provider === 'enterprise') {
    const project = env.GOOGLE_CLOUD_PROJECT?.trim();
    if (!project) {
      throw new YouTubeGeminiError(
        503,
        'GEMINI_ENTERPRISE_CONFIG_MISSING',
        'Google Cloud project configuration is required for Gemini Enterprise.',
      );
    }
    return {
      enterprise: true,
      project,
      location: env.GOOGLE_CLOUD_LOCATION?.trim() || 'global',
    };
  }
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new YouTubeGeminiError(503, 'GEMINI_API_KEY_MISSING', 'GEMINI_API_KEY is not configured on the server.');
  }
  return { enterprise: false, apiKey };
}

function resolveServiceOptions(options: YouTubeGeminiServiceOptions): {
  ai: YouTubeGeminiAiClient;
  modelName: string;
  timeoutMs: number;
  maxRetries: number;
} {
  const providerConfig = options.ai ? undefined : resolveYouTubeGeminiProviderConfig();
  const ai = options.ai ?? new GoogleGenAI(
    providerConfig?.enterprise
      ? {
          enterprise: true,
          project: providerConfig.project,
          location: providerConfig.location,
        }
      : { apiKey: providerConfig?.apiKey },
  );
  const modelName = options.model ?? DEFAULT_MODEL;
  const timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0
    ? options.timeoutMs!
    : DEFAULT_TIMEOUT_MS;
  const maxRetries = Math.max(0, Math.min(2, options.maxRetries ?? 1));
  return { ai, modelName, timeoutMs, maxRetries };
}

export async function transcribeYouTubeVideoWithGemini(
  input: YouTubeGeminiRequestInput,
  options: YouTubeGeminiServiceOptions = {},
): Promise<YouTubeGeminiResult> {
  if (!isRecord(input)) {
    throw new YouTubeGeminiError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.');
  }
  const { videoId, canonicalUrl } = parseYouTubeVideoInput(input.videoUrl, input.videoId);

  const metadataTitle = parseMetadataTitle(input.metadata);
  const { ai, modelName, timeoutMs } = resolveServiceOptions(options);
  if (options.signal?.aborted) throw requestCancelled();
  if (!ai.interactions?.create) {
    throw new YouTubeGeminiError(
      503,
      'GEMINI_INTERACTIONS_UNAVAILABLE',
      'The Gemini Interactions API is not available in this server SDK.',
    );
  }

  const promptText = [
    'Transcribe the spoken audio in the supplied public YouTube video. Do not summarize it, infer speech from the title or description, or add content that is not spoken.',
    metadataTitle ? `Video title context: ${metadataTitle}` : '',
    'Rules:',
    '1. Return ONLY valid JSON matching the schema.',
    '2. Transcribe all audible speech in chronological sentence-sized segments.',
    '3. Set startTime and endTime to approximate segment times in seconds based on the video. These are segment timestamps, not word-level alignment. Never invent speech or claim precise word synchronization.',
    '4. For Japanese speech: set language="ja", originalText and japanese to the spoken Japanese, hiragana to its Hiragana reading, and burmese to a natural Burmese translation.',
    '5. For English speech: set language="en", originalText and japanese to the spoken English, hiragana to an empty string, and burmese to a natural Burmese translation.',
    '6. For Burmese speech: set language="my", originalText and burmese to the spoken Burmese, japanese to the spoken Burmese, and hiragana to an empty string.',
    '7. Do NOT generate Romaji.',
  ]
    .filter(Boolean)
    .join('\n');

  let rawText = '';
  const sleep = options.retrySleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let interactionStage: YouTubeGeminiDiagnosticStage = 'INTERACTION_CREATION';
  let interactionIdForDiagnostic: string | undefined;
  // A create call is intentionally not retried: if the network drops after the
  // provider accepts it, retrying could start and bill a duplicate interaction.
  try {
    const interaction = await generateWithDeadline(async (abortSignal) => {
      let interactionId: string | undefined;
      let completed = false;
      try {
        let current = await ai.interactions!.create(
          {
            model: modelName,
            background: true,
            store: true,
            input: [
              { type: 'video', uri: canonicalUrl },
              { type: 'text', text: promptText },
            ],
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: {
                type: 'object',
                properties: {
                  language: { type: 'string' },
                  sentences: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        sentenceId: { type: 'string' },
                        startTime: { type: 'number' },
                        endTime: { type: 'number' },
                        originalText: { type: 'string' },
                        language: { type: 'string' },
                        japanese: { type: 'string' },
                        hiragana: { type: 'string' },
                        burmese: { type: 'string' },
                      },
                      required: ['sentenceId', 'startTime', 'endTime', 'originalText', 'language', 'japanese', 'hiragana', 'burmese'],
                    },
                  },
                },
                required: ['language', 'sentences'],
              },
            },
          },
          { signal: abortSignal },
        );
        interactionId = current.id;
        interactionIdForDiagnostic = interactionId;
        interactionStage = current.status === 'completed' ? 'TRANSCRIPT_GENERATION' : 'BACKGROUND_POLLING';

        while (true) {
          if (abortSignal.aborted) throw requestCancelled();
          if (current.status === 'completed') {
            completed = true;
            return { text: extractInteractionText(current) };
          }
          if (current.status === 'failed' || current.status === 'cancelled') {
            throw new YouTubeGeminiError(
              502,
              'GEMINI_INTERACTION_FAILED',
              'Gemini could not complete the video transcription.',
            );
          }
          if (current.status === 'incomplete' || current.status === 'budget_exceeded') {
            throw new YouTubeGeminiError(
              422,
              'INCOMPLETE_TRANSCRIPT',
              'Gemini did not complete the video transcript.',
            );
          }
          if (current.status !== 'in_progress' && current.status !== 'queued') {
            throw new YouTubeGeminiError(
              502,
              'INCOMPLETE_GEMINI_INTERACTION',
              'Gemini returned an unsupported interaction state.',
            );
          }
          if (!interactionId || !ai.interactions?.get) {
            throw new YouTubeGeminiError(
              502,
              'INCOMPLETE_GEMINI_INTERACTION',
              'Gemini did not return a completed video transcript.',
            );
          }
          await sleep(INTERACTION_POLL_INTERVAL_MS);
          if (abortSignal.aborted) throw requestCancelled();
          current = await ai.interactions.get(
            interactionId,
            {},
            { signal: abortSignal },
          );
        }
      } finally {
        if (interactionId && !completed && abortSignal.aborted && ai.interactions?.cancel) {
          void ai.interactions.cancel(interactionId, {}, { timeout_ms: 3_000 }).catch(() => {});
        }
      }
    }, options.signal, timeoutMs);
    rawText = typeof interaction.text === 'string' ? interaction.text.trim() : '';
  } catch (error) {
    if (options.signal?.aborted) throw requestCancelled();
    emitDiagnostic(options, {
      error,
      stage: interactionStage,
      model: modelName,
      videoId,
      interactionId: interactionIdForDiagnostic,
    });
    throw providerError(error, interactionStage);
  }

  let validated: ReturnType<typeof validateYouTubeGeminiSegments>;
  try {
    validated = validateYouTubeGeminiSegments(rawText, { requireHiragana: true });
  } catch (error) {
    emitDiagnostic(options, {
      error,
      stage: 'TRANSCRIPT_GENERATION',
      model: modelName,
      videoId,
      interactionId: interactionIdForDiagnostic,
    });
    throw error;
  }
  return buildYouTubeGeminiResult(videoId, canonicalUrl, validated);
}

function extractInteractionText(interaction: YouTubeGeminiInteraction): string {
  if (typeof interaction.output_text === 'string') return interaction.output_text;
  const blocks = (interaction.steps ?? [])
    .filter((step) => step.type === 'model_output')
    .flatMap((step) => step.content ?? [])
    .filter((content) => content.type === 'text')
    .map((content) => content.text ?? '');
  return blocks.join('').trim();
}

export function resolveMediaMimeType(rawMime: string, fileName: string): string {
  const mime = rawMime.trim().toLowerCase();
  if (ALLOWED_MEDIA_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix))) {
    return mime;
  }
  const ext = path.extname(fileName).toLowerCase();
  const inferred = EXTENSION_MIME_TYPES[ext];
  if (inferred) return inferred;
  return mime || 'application/octet-stream';
}

type GeminiMediaPart =
  | { inlineData: { mimeType: string; data: string } }
  | { fileData: { fileUri: string; mimeType: string } };

// Builds the Gemini content part for user-supplied media. Small audio goes
// inline as base64; video and large files go through the official Gemini Files
// API upload so the request stays within provider size limits. The temporary
// file is always removed, on success or failure.
async function buildMediaPart(
  ai: YouTubeGeminiAiClient,
  media: YouTubeGeminiMediaFile,
  mimeType: string,
  tempDir: string | undefined,
  sleep: (ms: number) => Promise<void>,
): Promise<{ part: GeminiMediaPart; cleanup: () => Promise<void> }> {
  const useFilesApi =
    media.data.byteLength > INLINE_DATA_MAX_BYTES || mimeType.startsWith('video/');

  if (!useFilesApi) {
    return {
      part: {
        inlineData: {
          mimeType,
          data: Buffer.from(media.data).toString('base64'),
        },
      },
      cleanup: async () => {},
    };
  }

  if (!ai.files) {
    throw new YouTubeGeminiError(
      503,
      'GEMINI_FILES_UNAVAILABLE',
      'The Gemini Files service is not available for this media upload.',
    );
  }

  const dir = tempDir ?? os.tmpdir();
  await fs.promises.mkdir(dir, { recursive: true });
  const ext = path.extname(media.fileName).replace(/[^a-zA-Z0-9.]/g, '') || '.bin';
  const tempPath = path.join(dir, `nihongo_yt_${crypto.randomUUID()}${ext}`);
  await fs.promises.writeFile(tempPath, media.data);

  const cleanup = async () => {
    await fs.promises.unlink(tempPath).catch(() => {});
  };

  try {
    const uploaded = await ai.files.upload({
      file: tempPath,
      config: { mimeType },
    });

    let currentFile = uploaded;
    let attempts = 0;
    while (currentFile.state === 'PROCESSING' && attempts < MEDIA_POLL_ATTEMPTS) {
      await sleep(MEDIA_POLL_INTERVAL_MS);
      currentFile = await ai.files.get({ name: currentFile.name! });
      attempts += 1;
    }
    if (currentFile.state === 'FAILED' || !currentFile.uri) {
      throw new YouTubeGeminiError(
        502,
        'GEMINI_MEDIA_UPLOAD_FAILED',
        'Gemini could not process the uploaded media file.',
      );
    }

    return {
      part: {
        fileData: {
          fileUri: currentFile.uri,
          mimeType: currentFile.mimeType || mimeType,
        },
      },
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

// User-authorized media upload fallback for YouTube videos without captions.
// The client supplies the media bytes themselves (for example a copy they
// downloaded subject to YouTube's terms); the server sends them to Gemini via
// inline data or the official Files API. A YouTube URL is never used as a
// Gemini fileUri.
export async function transcribeYouTubeMediaWithGemini(
  input: YouTubeGeminiMediaInput,
  options: YouTubeGeminiMediaOptions,
): Promise<YouTubeGeminiResult> {
  if (!isRecord(input)) {
    throw new YouTubeGeminiError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.');
  }
  const { videoId, canonicalUrl } = parseYouTubeVideoInput(input.videoUrl, input.videoId);
  const metadataTitle = parseMetadataTitle(input.metadata);

  const media = options.media;
  if (!media || !(media.data instanceof Uint8Array) || media.data.byteLength === 0) {
    throw new YouTubeGeminiError(400, 'EMPTY_MEDIA', 'No media data was provided.');
  }
  const maxMediaBytes = Number.isFinite(options.maxMediaBytes) && (options.maxMediaBytes ?? 0) > 0
    ? options.maxMediaBytes!
    : MAX_MEDIA_BYTES;
  if (media.data.byteLength > maxMediaBytes) {
    throw new YouTubeGeminiError(413, 'REQUEST_TOO_LARGE', 'The media file exceeds the server upload limit.');
  }
  const mimeType = resolveMediaMimeType(
    typeof media.mimeType === 'string' ? media.mimeType : '',
    typeof media.fileName === 'string' ? media.fileName : 'media.bin',
  );
  if (!ALLOWED_MEDIA_MIME_PREFIXES.some((prefix) => mimeType.startsWith(prefix))) {
    throw new YouTubeGeminiError(
      400,
      'UNSUPPORTED_MEDIA_TYPE',
      `Unsupported media type (${mimeType}). Upload MP3, M4A, WAV, OGG, FLAC, WEBM, or MP4.`,
    );
  }

  const { ai, modelName, timeoutMs, maxRetries } = resolveServiceOptions(options);
  if (options.signal?.aborted) throw requestCancelled();

  const sleep = options.retrySleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const { part, cleanup } = await buildMediaPart(ai, media, mimeType, options.tempDir, sleep);

  try {
    const instruction = [
      'Transcribe all spoken content in the supplied audio/video into chronological sentences with accurate numeric timestamps in seconds.',
      `Canonical YouTube URL: ${canonicalUrl}`,
      metadataTitle ? `Video title context: ${metadataTitle}` : '',
      'Rules:',
      '1. Return ONLY valid JSON matching the schema.',
      '2. Every sentence must have numeric startTime and endTime in seconds (endTime >= startTime, chronological).',
      '3. Use the real spoken start and end times from the media; do not fabricate timestamps or divide the duration equally.',
      '4. For Japanese speech: set language="ja", originalText and japanese to the exact Japanese text, and burmese to a natural Burmese translation.',
      '5. For English speech: set language="en", originalText and japanese to the English text, and burmese to a natural Burmese translation.',
      '6. For Burmese speech: set language="my", originalText to the Burmese text, and burmese to the same text.',
      '7. Do NOT generate Romaji.',
    ]
      .filter(Boolean)
      .join('\n');

    const rawText = await generateTranscriptText({
      ai,
      model: modelName,
      timeoutMs,
      maxRetries,
      signal: options.signal,
      retrySleep: options.retrySleep,
      parts: [part, { text: instruction }],
    });

    const validated = validateYouTubeGeminiSegments(rawText);
    return await buildYouTubeGeminiResult(videoId, canonicalUrl, validated);
  } finally {
    await cleanup();
  }
}
