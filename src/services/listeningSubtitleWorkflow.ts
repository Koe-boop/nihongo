import { parseSubtitleContent, type ParsedTranscriptImportItem } from '../utils/subtitleParser';
import { getApiUrl } from '../utils/apiConfig';
import {
  serializeEditableSubtitlePreview,
  type EditableSubtitleCue,
  type SubtitleSourceLanguage,
} from '../utils/subtitlePreview';
import { addMissingTranscriptHiragana } from './transcriptHiragana';

export type AuthenticatedFetch = (path: string, init?: RequestInit) => Promise<Response>;

export const publicTranscriptFetch: AuthenticatedFetch = (path, init = {}) =>
  fetch(getApiUrl(path), { ...init, credentials: 'omit' });

export const SUBTITLE_TRANSLATION_BATCH_CUES = 80;
export const SUBTITLE_TRANSLATION_BATCH_BYTES = 48 * 1024;
export const SUBTITLE_TRANSLATION_CONCURRENCY = 2;
export const SUBTITLE_EXTRACTION_TIMEOUT_MS = 300_000;
// Allow four 30-second backend attempts plus 14 seconds of retry backoff.
export const SUBTITLE_TRANSLATION_TIMEOUT_MS = 150_000;

export interface ExtractedSubtitleTrack {
  language: SubtitleSourceLanguage;
  content: string;
  source: 'manual' | 'automatic';
  languageTag?: string;
}

export interface SubtitleWorkflowTrackError {
  language?: SubtitleSourceLanguage;
  code: string;
  message: string;
}

export interface PreparedSubtitleTrack {
  language: SubtitleSourceLanguage;
  sourceCues: EditableSubtitleCue[];
  cues: EditableSubtitleCue[];
  translationError: SubtitleWorkflowTrackError | null;
  hiraganaWarning: string | null;
  fromCache: boolean;
  translatedCueCount: number;
}

export interface ListeningSubtitleWorkflowTimings {
  extractionMs: number;
  hiraganaMs: number;
  translationMs: number;
  totalMs: number;
}

export interface ListeningSubtitleTrackUpdate {
  language: SubtitleSourceLanguage;
  track: PreparedSubtitleTrack;
  batchIndex: number;
  batchCount: number;
  completedCues: number;
  totalCues: number;
  error: SubtitleWorkflowTrackError | null;
}

export interface ListeningSubtitleWorkflowResult {
  videoId: string;
  tracks: PreparedSubtitleTrack[];
  missingLanguages: SubtitleSourceLanguage[];
  errors: SubtitleWorkflowTrackError[];
  timings: ListeningSubtitleWorkflowTimings;
}

export type ListeningSubtitleWorkflowStage =
  | 'extracting'
  | 'translating-ja'
  | 'translating-en'
  | 'completed'
  | 'partial'
  | 'error'
  | 'no-subtitles';

export interface ListeningSubtitleWorkflowStatus {
  stage: ListeningSubtitleWorkflowStage;
  message: string;
}

export type ListeningSubtitleWorkflowDiagnosticStage =
  | 'metadata'
  | 'yt_dlp_extraction'
  | 'gemini_provider_attempt'
  | 'gemini_retry_deadline'
  | 'frontend_request'
  | 'caller_cancellation';

export interface ListeningSubtitleWorkflowDiagnostic {
  stage: ListeningSubtitleWorkflowDiagnosticStage;
  code: string;
  elapsedMs: number;
}

export interface ListeningSubtitleWorkflowInput {
  url: string;
  fetchFn: AuthenticatedFetch;
  signal?: AbortSignal;
  extractionTimeoutMs?: number;
  translationTimeoutMs?: number;
  onStatus?: (status: ListeningSubtitleWorkflowStatus) => void;
  onTrackReady?: (track: PreparedSubtitleTrack) => void | Promise<void>;
  onTrackUpdate?: (update: ListeningSubtitleTrackUpdate) => void | Promise<void>;
  onDiagnostic?: (event: ListeningSubtitleWorkflowDiagnostic) => void;
}

interface ExtractedWorkflowTracks {
  videoId: string;
  tracks: ExtractedSubtitleTrack[];
  missingLanguages: SubtitleSourceLanguage[];
  errors: SubtitleWorkflowTrackError[];
}

export class ListeningSubtitleWorkflowError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: string, status: number, message: string, details?: unknown) {
    super(message);
    this.name = 'ListeningSubtitleWorkflowError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function now(): number {
  return typeof performance === 'undefined' ? Date.now() : performance.now();
}

function emitWorkflowDiagnostic(
  input: ListeningSubtitleWorkflowInput,
  stage: ListeningSubtitleWorkflowDiagnosticStage,
  code: string,
  startedAt: number,
): void {
  try {
    input.onDiagnostic?.({
      stage,
      code,
      elapsedMs: Math.max(0, now() - startedAt),
    });
  } catch {
    // Diagnostics must never change workflow behavior.
  }
}

export class TranslationRequestLimiter {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  private readonly requestTimes: number[] = [];
  private rateTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxRequestsPerWindow = 24,
    private readonly windowMs = 60_000,
  ) {}

  private acquire(): Promise<void> {
    return new Promise((resolve) => {
      this.queue.push(resolve);
      this.pump();
    });
  }

  private pump(): void {
    if (this.active >= this.maxConcurrent || this.queue.length === 0) return;
    const timestamp = Date.now();
    while (this.requestTimes.length > 0 && timestamp - this.requestTimes[0] >= this.windowMs) {
      this.requestTimes.shift();
    }
    if (this.requestTimes.length >= this.maxRequestsPerWindow) {
      if (!this.rateTimer) {
        const oldest = this.requestTimes[0] ?? timestamp;
        this.rateTimer = setTimeout(() => {
          this.rateTimer = null;
          this.pump();
        }, Math.max(1, this.windowMs - (timestamp - oldest)));
      }
      return;
    }
    const resolve = this.queue.shift();
    if (!resolve) return;
    this.requestTimes.push(timestamp);
    this.active += 1;
    resolve();
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.active -= 1;
      this.pump();
    }
  }
}

function messageForCode(code: string): string {
  switch (code) {
    case 'NO_USABLE_SUBTITLES':
    case 'NO_JAPANESE_SUBTITLES':
    case 'NO_ENGLISH_SUBTITLES':
      return 'No usable subtitles are available for this video.';
    case 'UNAUTHENTICATED':
    case 'SESSION_INVALID':
    case 'SESSION_EXPIRED':
      return 'Authentication is required. Please sign in again.';
    case 'RATE_LIMITED':
    case 'GEMINI_RATE_LIMITED':
    case 'EXTRACTION_BUSY':
      return 'The request rate limit was reached. Please try again later.';
    case 'GEMINI_API_KEY_MISSING':
      return 'Gemini API key is not configured on the server.';
    case 'GEMINI_AUTH_FAILED':
      return 'Gemini authentication failed on the server.';
    case 'GEMINI_TRANSLATION_TIMEOUT':
    case 'GEMINI_RETRY_DEADLINE_EXCEEDED':
      return 'Gemini Burmese translation timed out. Source cues were preserved—please retry later.';
    case 'YOUTUBE_RATE_LIMITED':
      return 'YouTube rate limit reached. Please wait a minute and try again.';
    case 'YOUTUBE_FORBIDDEN':
      return 'YouTube denied access to this video’s subtitles (HTTP 403).';
    case 'YTDLP_TIMEOUT':
    case 'REQUEST_TIMEOUT':
      return 'The subtitle request timed out. Please try again.';
    case 'WORKFLOW_CANCELLED':
      return 'The subtitle request was cancelled.';
    case 'INVALID_GEMINI_RESPONSE':
    case 'INVALID_TRANSLATION_RESPONSE':
      return 'The translation service returned an invalid response.';
    case 'REQUEST_TOO_LARGE':
    case 'TRANSLATION_BATCH_TOO_LARGE':
      return 'A subtitle translation batch is too large to process safely.';
    case 'YTDLP_NOT_CONFIGURED':
    case 'YTDLP_INVALID_CONFIG':
      return 'Subtitle extraction is not configured correctly on the server. Please contact the administrator.';
    case 'YOUTUBE_BOT_VERIFICATION':
      return 'YouTube requires browser verification. Configure valid YouTube cookies on the server (YOUTUBE_COOKIES_FILE) and try again.';
    case 'YTDLP_FAILED':
      return 'Subtitle extraction failed for one or more tracks. Please try again.';
    case 'NETWORK_ERROR':
      return 'Network unavailable. Existing saved transcripts were not changed.';
    default:
      return 'The subtitle request could not be completed. Please try again.';
  }
}

function asWorkflowError(error: unknown): ListeningSubtitleWorkflowError {
  if (error instanceof ListeningSubtitleWorkflowError) return error;
  if (error instanceof TypeError) {
    return new ListeningSubtitleWorkflowError('NETWORK_ERROR', 0, messageForCode('NETWORK_ERROR'));
  }
  return new ListeningSubtitleWorkflowError(
    'WORKFLOW_ERROR',
    500,
    'The subtitle workflow could not be completed. Please try again.',
  );
}

async function readResponseJson(response: Response): Promise<unknown> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ListeningSubtitleWorkflowError(
      'INVALID_RESPONSE',
      response.status,
      'The server returned an unreadable response.',
    );
  }
  if (!response.ok) {
    const code = isRecord(payload) && typeof payload.code === 'string'
      ? payload.code
      : 'HTTP_ERROR';
    const details = isRecord(payload) ? payload.details : undefined;
    const detailErrors = isRecord(details) && Array.isArray(details.errors)
      ? details.errors.filter((entry): entry is { code?: unknown } => isRecord(entry))
      : [];
    const genuineMissing = new Set(['NO_USABLE_SUBTITLES', 'NO_JAPANESE_SUBTITLES', 'NO_ENGLISH_SUBTITLES']);
    // Older servers collapse operational failures into NO_USABLE_SUBTITLES;
    // prefer the real per-language error code when one is present.
    const operationalDetail =
      detailErrors.find((entry) => entry.code === 'YOUTUBE_BOT_VERIFICATION') ??
      detailErrors.find((entry) => typeof entry.code === 'string' && !genuineMissing.has(entry.code));
    const finalCode = code === 'NO_USABLE_SUBTITLES' && operationalDetail && typeof operationalDetail.code === 'string'
      ? operationalDetail.code
      : code;
    throw new ListeningSubtitleWorkflowError(finalCode, response.status, messageForCode(finalCode), details);
  }
  return payload;
}

function fetchWithTimeout(
  input: ListeningSubtitleWorkflowInput,
  path: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const startedAt = now();
  const controller = new AbortController();
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;
  let callerDiagnosticEmitted = false;
  const emitCallerCancellation = () => {
    if (callerDiagnosticEmitted) return;
    callerDiagnosticEmitted = true;
    emitWorkflowDiagnostic(input, 'caller_cancellation', 'WORKFLOW_CANCELLED', startedAt);
  };
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(() => {
      emitWorkflowDiagnostic(input, 'frontend_request', 'REQUEST_TIMEOUT', startedAt);
      reject(new ListeningSubtitleWorkflowError(
        'REQUEST_TIMEOUT',
        504,
        messageForCode('REQUEST_TIMEOUT'),
      ));
      controller.abort();
    }, Math.max(1, timeoutMs));
  });
  const request = Promise.resolve().then(() => {
    if (controller.signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    return input.fetchFn(path, {
      ...init,
      signal: controller.signal,
    });
  });
  const racers: Array<Promise<Response>> = [request, timeoutPromise];

  const signal = input.signal;
  if (signal) {
    const abortPromise = new Promise<never>((_resolve, reject) => {
      abortListener = () => {
        emitCallerCancellation();
        reject(new ListeningSubtitleWorkflowError(
          'WORKFLOW_CANCELLED',
          499,
          messageForCode('WORKFLOW_CANCELLED'),
        ));
        controller.abort();
      };
      if (signal.aborted) abortListener();
      else signal.addEventListener('abort', abortListener, { once: true });
    });
    racers.push(abortPromise);
  }

  return Promise.race(racers).finally(() => {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (signal && abortListener) signal.removeEventListener('abort', abortListener);
  });
}

function normalizeTrackError(error: unknown): SubtitleWorkflowTrackError {
  const workflowError = asWorkflowError(error);
  return { code: workflowError.code, message: workflowError.message };
}

function normalizeTrack(raw: unknown): ExtractedSubtitleTrack | null {
  if (!isRecord(raw) || typeof raw.content !== 'string') return null;
  if (raw.language !== 'ja' && raw.language !== 'en') return null;
  return {
    language: raw.language,
    content: raw.content,
    source: raw.source === 'automatic' ? 'automatic' : 'manual',
    languageTag: typeof raw.languageTag === 'string' ? raw.languageTag : undefined,
  };
}

function normalizeMissingLanguages(value: unknown): SubtitleSourceLanguage[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((language): language is SubtitleSourceLanguage =>
    language === 'ja' || language === 'en',
  ))];
}

function normalizeErrors(value: unknown): SubtitleWorkflowTrackError[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.code !== 'string') return [];
    const language = entry.language === 'ja' || entry.language === 'en' ? entry.language : undefined;
    return [{ language, code: entry.code, message: messageForCode(entry.code) }];
  });
}

const BURMESE_SCRIPT_PATTERN = /[\u1000-\u109f\uaa60-\uaa7f]/u;
const LETTER_PATTERN = /\p{L}/u;

function isValidBurmeseTranslation(text: string): boolean {
  return BURMESE_SCRIPT_PATTERN.test(text) || !LETTER_PATTERN.test(text);
}

function sourceTextForCue(cue: EditableSubtitleCue, language: SubtitleSourceLanguage): string {
  return language === 'ja'
    ? cue.japanese || cue.sourceText
    : cue.english || cue.sourceText;
}

function translationRequestCue(cue: EditableSubtitleCue, language: SubtitleSourceLanguage) {
  return {
    cueId: cue.id,
    text: sourceTextForCue(cue, language),
    startTime: cue.startTime,
    endTime: cue.endTime,
  };
}

function translationSignature(cue: EditableSubtitleCue, language: SubtitleSourceLanguage): string {
  return JSON.stringify(translationRequestCue(cue, language));
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

function batchTranslationCues(
  cues: EditableSubtitleCue[],
  language: SubtitleSourceLanguage,
): EditableSubtitleCue[][] {
  const batches: EditableSubtitleCue[][] = [];
  let current: EditableSubtitleCue[] = [];
  let currentBytes = 0;

  for (const cue of cues) {
    const cueBytes = utf8Length(JSON.stringify(translationRequestCue(cue, language)));
    if (cueBytes > SUBTITLE_TRANSLATION_BATCH_BYTES) {
      throw new ListeningSubtitleWorkflowError(
        'TRANSLATION_BATCH_TOO_LARGE',
        413,
        messageForCode('TRANSLATION_BATCH_TOO_LARGE'),
      );
    }
    if (current.length > 0 &&
      (current.length >= SUBTITLE_TRANSLATION_BATCH_CUES ||
        currentBytes + cueBytes > SUBTITLE_TRANSLATION_BATCH_BYTES)) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(cue);
    currentBytes += cueBytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function toParsedItem(cue: EditableSubtitleCue, language: SubtitleSourceLanguage): ParsedTranscriptImportItem {
  const startTime = Number(cue.startTime);
  const endTime = Number(cue.endTime);
  const hasTiming = cue.startTime.trim() !== '' && cue.endTime.trim() !== '' &&
    Number.isFinite(startTime) && Number.isFinite(endTime) && endTime > startTime;
  return {
    id: cue.id,
    startTime: hasTiming ? startTime : null,
    endTime: hasTiming ? endTime : null,
    timestampsAvailable: hasTiming,
    text: sourceTextForCue(cue, language),
    japanese: cue.japanese,
    english: cue.english,
    hiragana: cue.hiragana,
    burmese: cue.burmese,
    structured: true,
  };
}

function parseTrackCues(track: ExtractedSubtitleTrack): EditableSubtitleCue[] {
  const cues = parseSubtitleContent(track.content).map((cue) => ({
    id: cue.id,
    sourceText: cue.text,
    japanese: track.language === 'ja' ? cue.text : '',
    english: track.language === 'en' ? cue.text : '',
    hiragana: '',
    burmese: '',
    startTime: String(cue.startTime),
    endTime: String(cue.endTime),
  }));
  if (!cues.length) {
    throw new ListeningSubtitleWorkflowError(
      'INVALID_VTT',
      502,
      'No readable subtitle cues were found in the extracted track.',
    );
  }
  return cues;
}

async function addHiraganaToJapaneseCues(
  cues: EditableSubtitleCue[],
): Promise<{ cues: EditableSubtitleCue[]; warning: string | null }> {
  try {
    const result = await addMissingTranscriptHiragana(
      cues.map((cue) => toParsedItem(cue, 'ja')),
    );
    const readings = new Map(result.items.map((item) => [item.id, item.hiragana ?? '']));
    return {
      cues: cues.map((cue) => ({
        ...cue,
        hiragana: readings.get(cue.id) ?? cue.hiragana,
      })),
      warning: result.unresolvedCount > 0
        ? 'Some Japanese cues could not be read by the local Hiragana dictionary.'
        : null,
    };
  } catch {
    return {
      cues,
      warning: 'Local Hiragana generation is unavailable. Japanese source text was preserved.',
    };
  }
}

export function mapTranslationsToCues(
  cues: EditableSubtitleCue[],
  language: SubtitleSourceLanguage,
  payload: unknown,
): EditableSubtitleCue[] {
  if (
    !isRecord(payload) ||
    payload.language !== language ||
    !Array.isArray(payload.translations) ||
    payload.translations.length !== cues.length
  ) {
    throw new ListeningSubtitleWorkflowError(
      'INVALID_TRANSLATION_RESPONSE',
      502,
      messageForCode('INVALID_TRANSLATION_RESPONSE'),
    );
  }

  const expectedIds = new Set(cues.map((cue) => cue.id));
  const translations = new Map<string, string>();
  for (const raw of payload.translations) {
    if (
      !isRecord(raw) ||
      typeof raw.cueId !== 'string' ||
      typeof raw.text !== 'string' ||
      !expectedIds.has(raw.cueId) ||
      translations.has(raw.cueId) ||
      !raw.text.trim() ||
      !isValidBurmeseTranslation(raw.text)
    ) {
      throw new ListeningSubtitleWorkflowError(
        'INVALID_TRANSLATION_RESPONSE',
        502,
        messageForCode('INVALID_TRANSLATION_RESPONSE'),
      );
    }
    translations.set(raw.cueId, raw.text.trim());
  }
  if (translations.size !== cues.length) {
    throw new ListeningSubtitleWorkflowError(
      'INVALID_TRANSLATION_RESPONSE',
      502,
      messageForCode('INVALID_TRANSLATION_RESPONSE'),
    );
  }

  return cues.map((cue) => ({
    ...cue,
    burmese: translations.get(cue.id)!,
  }));
}

async function translateTrack(
  cues: EditableSubtitleCue[],
  language: SubtitleSourceLanguage,
  input: ListeningSubtitleWorkflowInput,
): Promise<EditableSubtitleCue[]> {
  const response = await fetchWithTimeout(
    input,
    '/api/listening-studio/subtitles/translate',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        language,
        cues: cues.map((cue) => translationRequestCue(cue, language)),
      }),
    },
    input.translationTimeoutMs ?? SUBTITLE_TRANSLATION_TIMEOUT_MS,
  );
  const payload = await readResponseJson(response);
  return mapTranslationsToCues(cues, language, payload);
}

async function prepareTrackSource(
  track: ExtractedSubtitleTrack,
): Promise<PreparedSubtitleTrack> {
  const sourceCues = parseTrackCues(track);
  const hiraganaResult = track.language === 'ja'
    ? await addHiraganaToJapaneseCues(sourceCues)
    : { cues: sourceCues, warning: null };
  return {
    language: track.language,
    sourceCues,
    cues: hiraganaResult.cues,
    translationError: null,
    hiraganaWarning: hiraganaResult.warning,
    fromCache: false,
    translatedCueCount: 0,
  };
}

function resultMessage(result: ListeningSubtitleWorkflowResult): string {
  const translationError = result.tracks.find((track) => track.translationError)?.translationError;
  if (translationError) {
    return `${translationError.message} Source cues were preserved.`;
  }
  if (result.missingLanguages.length === 1 && result.tracks.length === 1) {
    return `Only ${result.tracks[0].language === 'ja' ? 'Japanese' : 'English'} subtitles are available.`;
  }
  if (result.errors.length > 0) {
    return 'Some extracted subtitle tracks could not be read. Available source cues were preserved.';
  }
  if (result.tracks.some((track) => track.hiraganaWarning)) {
    return 'Japanese source cues were preserved, but some Hiragana readings are unavailable.';
  }
  if (result.tracks.length === 2) return 'Japanese and English translations completed.';
  return `${result.tracks[0].language === 'ja' ? 'Japanese' : 'English'} translation completed.`;
}

interface PreparedWorkflowEntry {
  source: ExtractedSubtitleTrack;
  track: PreparedSubtitleTrack;
  cached: boolean;
}

export class ListeningSubtitleWorkflow {
  private readonly trackCache = new Map<string, { content: string; track: PreparedSubtitleTrack }>();
  private readonly cueCache = new Map<string, { signature: string; text: string }>();

  private cueCacheKey(
    videoId: string,
    language: SubtitleSourceLanguage,
    cueId: string,
  ): string {
    return JSON.stringify([videoId, language, cueId]);
  }

  private async translatePreparedTrack(
    prepared: PreparedSubtitleTrack,
    videoId: string,
    input: ListeningSubtitleWorkflowInput,
    limiter: TranslationRequestLimiter,
  ): Promise<PreparedSubtitleTrack> {
    const startedAt = now();
    const translatedIds = new Set<string>();
    let cues = prepared.cues.map((cue) => {
      const signature = translationSignature(cue, prepared.language);
      const cached = this.cueCache.get(this.cueCacheKey(videoId, prepared.language, cue.id));
      if (cached?.signature === signature) {
        translatedIds.add(cue.id);
        return { ...cue, burmese: cached.text };
      }
      return cue;
    });
    let completedCues = translatedIds.size;
    let attemptedRequests = 0;
    let translationError: SubtitleWorkflowTrackError | null = null;
    let batches: EditableSubtitleCue[][] = [];
    const totalCues = cues.length;
    const captureTranslationError = (error: unknown): SubtitleWorkflowTrackError => {
      const normalized = normalizeTrackError(error);
      if (normalized.code === 'GEMINI_TRANSLATION_TIMEOUT') {
        emitWorkflowDiagnostic(input, 'gemini_provider_attempt', normalized.code, startedAt);
      } else if (normalized.code === 'GEMINI_RETRY_DEADLINE_EXCEEDED') {
        emitWorkflowDiagnostic(input, 'gemini_retry_deadline', normalized.code, startedAt);
      }
      return normalized;
    };

    const snapshot = (): PreparedSubtitleTrack => ({
      ...prepared,
      cues,
      translationError,
      fromCache: attemptedRequests === 0 && !translationError,
      translatedCueCount: completedCues,
    });
    const emit = async (
      batchIndex: number,
      batchCount: number,
      error: SubtitleWorkflowTrackError | null = null,
    ) => {
      await input.onTrackUpdate?.({
        language: prepared.language,
        track: snapshot(),
        batchIndex,
        batchCount,
        completedCues,
        totalCues,
        error,
      });
    };

    try {
      const pending = cues.filter((cue) => !translatedIds.has(cue.id));
      batches = batchTranslationCues(pending, prepared.language);
      if (completedCues > 0 || batches.length === 0) await emit(0, batches.length);

      for (let index = 0; index < batches.length; index += 1) {
        const batch = batches[index];
        attemptedRequests += 1;
        try {
          const translated = await limiter.run(() => translateTrack(batch, prepared.language, input));
          const translatedById = new Map(translated.map((cue) => [cue.id, cue]));
          cues = cues.map((cue) => translatedById.get(cue.id) ?? cue);
          for (const cue of translated) {
            translatedIds.add(cue.id);
            this.cueCache.set(this.cueCacheKey(videoId, prepared.language, cue.id), {
              signature: translationSignature(cue, prepared.language),
              text: cue.burmese,
            });
          }
          completedCues = translatedIds.size;
        } catch (error) {
          translationError = captureTranslationError(error);
          await emit(index, batches.length, translationError);
          break;
        }
        await emit(index, batches.length);
      }
    } catch (error) {
      translationError = captureTranslationError(error);
      await emit(0, batches.length, translationError);
    }

    return snapshot();
  }

  async process(input: ListeningSubtitleWorkflowInput): Promise<ListeningSubtitleWorkflowResult> {
    const totalStarted = now();
    input.onStatus?.({ stage: 'extracting', message: 'Extracting Japanese and English subtitles…' });
    const extractionStarted = now();
    let extracted: ExtractedWorkflowTracks;
    try {
      const response = await fetchWithTimeout(
        input,
        '/api/listening-studio/youtube/subtitles',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: input.url,
            captionType: 'any',
            languages: ['ja', 'en'],
          }),
        },
        input.extractionTimeoutMs ?? SUBTITLE_EXTRACTION_TIMEOUT_MS,
      );
      const payload = await readResponseJson(response);
      if (!isRecord(payload)) throw new ListeningSubtitleWorkflowError('INVALID_RESPONSE', 502, 'Invalid extraction response.');
      const rawTracks = Array.isArray(payload.tracks) ? payload.tracks : [];
      const tracks = rawTracks.map(normalizeTrack).filter((track): track is ExtractedSubtitleTrack => Boolean(track));
      if (!tracks.length && typeof payload.content === 'string' && (payload.language === 'ja' || payload.language === 'en')) {
        const legacyTrack = normalizeTrack(payload);
        if (legacyTrack) tracks.push(legacyTrack);
      }
      extracted = {
        videoId: typeof payload.videoId === 'string' && payload.videoId ? payload.videoId : input.url,
        tracks,
        missingLanguages: normalizeMissingLanguages(payload.missingLanguages),
        errors: normalizeErrors(payload.errors),
      };
      if (rawTracks.length !== tracks.length) {
        extracted.errors.push({
          code: 'INVALID_EXTRACTION_RESPONSE',
          message: 'One or more extracted tracks could not be read.',
        });
      }
      for (const error of extracted.errors) {
        if (error.code === 'YTDLP_TIMEOUT') {
          emitWorkflowDiagnostic(input, 'yt_dlp_extraction', error.code, extractionStarted);
        }
      }
    } catch (error) {
      const workflowError = asWorkflowError(error);
      if (workflowError.code === 'YTDLP_TIMEOUT') {
        emitWorkflowDiagnostic(input, 'yt_dlp_extraction', workflowError.code, extractionStarted);
      }
      input.onStatus?.({
        stage: workflowError.code === 'NO_USABLE_SUBTITLES' ? 'no-subtitles' : 'error',
        message: workflowError.message,
      });
      throw workflowError;
    }
    const extractionMs = now() - extractionStarted;

    if (!extracted.tracks.length) {
      const error = new ListeningSubtitleWorkflowError(
        'NO_USABLE_SUBTITLES',
        404,
        messageForCode('NO_USABLE_SUBTITLES'),
      );
      input.onStatus?.({ stage: 'no-subtitles', message: error.message });
      throw error;
    }

    const entries: PreparedWorkflowEntry[] = [];
    const errors = [...extracted.errors];
    const hiraganaStarted = now();
    for (const source of extracted.tracks) {
      const cacheKey = `${extracted.videoId}:${source.language}`;
      const cached = this.trackCache.get(cacheKey);
      if (cached?.content === source.content) {
        entries.push({ source, track: { ...cached.track, fromCache: true }, cached: true });
        continue;
      }
      try {
        entries.push({ source, track: await prepareTrackSource(source), cached: false });
      } catch (error) {
        errors.push({ language: source.language, ...normalizeTrackError(error) });
      }
    }
    const hiraganaMs = now() - hiraganaStarted;

    if (!entries.length) {
      const error = new ListeningSubtitleWorkflowError(
        'NO_USABLE_SUBTITLES',
        404,
        messageForCode('NO_USABLE_SUBTITLES'),
      );
      input.onStatus?.({ stage: 'no-subtitles', message: error.message });
      throw error;
    }

    for (const entry of entries) {
      await input.onTrackReady?.(entry.track);
    }

    const pendingEntries = entries.filter((entry) => !entry.cached);
    if (pendingEntries.length > 0) {
      const first = pendingEntries[0];
      input.onStatus?.({
        stage: first.track.language === 'ja' ? 'translating-ja' : 'translating-en',
        message: pendingEntries.length > 1
          ? 'Translating Japanese and English subtitles in bounded batches…'
          : `Translating ${first.track.language === 'ja' ? 'Japanese' : 'English'} subtitles to Burmese in batches…`,
      });
    }

    const limiter = new TranslationRequestLimiter(SUBTITLE_TRANSLATION_CONCURRENCY);
    const translationStarted = now();
    const tracks = await Promise.all(entries.map(async (entry): Promise<PreparedSubtitleTrack> => {
      if (entry.cached) return entry.track;
      try {
        const translated = await this.translatePreparedTrack(
          entry.track,
          extracted.videoId,
          input,
          limiter,
        );
        if (!translated.translationError && translated.translatedCueCount === translated.cues.length) {
          this.trackCache.set(`${extracted.videoId}:${entry.source.language}`, {
            content: entry.source.content,
            track: translated,
          });
        }
        return translated;
      } catch (error) {
        const trackError = normalizeTrackError(error);
        errors.push({ language: entry.track.language, ...trackError });
        const failed = { ...entry.track, translationError: trackError, fromCache: false };
        await input.onTrackUpdate?.({
          language: entry.track.language,
          track: failed,
          batchIndex: 0,
          batchCount: 0,
          completedCues: failed.translatedCueCount,
          totalCues: failed.cues.length,
          error: trackError,
        });
        return failed;
      }
    }));
    const translationMs = now() - translationStarted;

    const result: ListeningSubtitleWorkflowResult = {
      videoId: extracted.videoId,
      tracks,
      missingLanguages: extracted.missingLanguages,
      errors,
      timings: {
        extractionMs,
        hiraganaMs,
        translationMs,
        totalMs: now() - totalStarted,
      },
    };
    input.onStatus?.({
      stage: result.tracks.some((track) => track.translationError || track.hiraganaWarning) || errors.length > 0 || result.missingLanguages.length > 0
        ? 'partial'
        : 'completed',
      message: resultMessage(result),
    });
    return result;
  }
}

export function serializePreparedSubtitleTrack(track: PreparedSubtitleTrack): string {
  return serializeEditableSubtitlePreview(track.cues, track.language, 'srt');
}
