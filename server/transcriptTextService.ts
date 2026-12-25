import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { batchConvertJapaneseToHiragana } from '../src/services/japaneseMorphology.ts';

const MAX_TEXT_CHARS = 12000;
const DEFAULT_MODEL = process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite';
const DEFAULT_TIMEOUT_MS = 45_000;
const RETRY_DELAYS_MS = [1_500, 3_000] as const;

export type TranscriptTextInputLanguage = 'ja' | 'en' | 'my' | 'mixed';
const VALID_LANGUAGES = new Set<string>(['ja', 'en', 'my', 'mixed']);

export interface TranscribedTextSentence {
  sentenceId: string;
  originalText: string;
  language: 'ja' | 'en' | 'my';
  japanese: string;
  hiragana: string;
  burmese: string;
  english?: string;
  startTime: number | null;
  endTime: number | null;
  timestampsAvailable: boolean;
  confidence?: number;
}

export interface TranscribeTextResult {
  language: TranscriptTextInputLanguage;
  sentences: TranscribedTextSentence[];
}

export interface TranscribeTextServiceOptions {
  ai?: {
    models: {
      generateContent: (params: any) => Promise<{ text?: string }>;
    };
  };
  model?: string;
  language?: TranscriptTextInputLanguage;
  timeoutMs?: number;
  maxRetries?: number;
  signal?: AbortSignal;
  retrySleep?: (ms: number) => Promise<void>;
}

export class TranscriptTextError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'TranscriptTextError';
    this.status = status;
    this.code = code;
  }
}

const JAPANESE_SCRIPT = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/u;
const BURMESE_SCRIPT = /[\u1000-\u109F]/u;

function detectLanguage(text: string): 'ja' | 'en' | 'my' | 'mixed' {
  const hasJa = JAPANESE_SCRIPT.test(text);
  const hasMy = BURMESE_SCRIPT.test(text);
  if (hasJa && hasMy) return 'mixed';
  if (hasMy) return 'my';
  if (hasJa) return 'ja';
  return 'en';
}

function buildSegmentPrompt(text: string, language: 'ja' | 'en' | 'my' | 'mixed'): string {
  const languageLabel =
    language === 'ja'
      ? 'Japanese'
      : language === 'my'
        ? 'Burmese'
        : language === 'en'
          ? 'English'
          : 'mixed Japanese, Burmese, and/or English';

  return [
    'You are a Japanese/Burmese language processing assistant.',
    `Source language: ${languageLabel}.`,
    'Task: Segment the following text into natural sentences. Preserve the exact source wording and punctuation—do not rewrite, paraphrase, or omit sentences.',
    '',
    'For every sentence, provide:',
    '- sentenceId: sequential id (s001, s002, ...)',
    '- originalText: the exact source sentence text',
    '- language: one of "ja", "en", "my"',
    '- translation:',
    '  * if the source sentence is Japanese or English, provide a natural Burmese translation',
    '  * if the source sentence is Burmese, provide a natural Japanese translation',
    '',
    'Return ONLY a JSON array of sentence objects. No markdown fences, no extra prose.',
    '',
    'TEXT:',
    text,
  ].join('\n');
}

function buildSegmentationConfig(modelName: string, abortSignal: AbortSignal) {
  return {
    ...(modelName.startsWith('gemini-4')
      ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
      : {}),
    abortSignal,
    responseMimeType: 'application/json',
    responseSchema: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          sentenceId: { type: Type.STRING },
          originalText: { type: Type.STRING },
          language: { type: Type.STRING },
          translation: { type: Type.STRING },
        },
        required: ['sentenceId', 'originalText', 'language', 'translation'],
      },
    },
  };
}

function isRetryableGeminiError(err: unknown): boolean {
  const status = typeof (err as { status?: unknown })?.status === 'number'
    ? (err as { status: number }).status
    : null;
  if (status === 401 || status === 403 || status === 400 || status === 404) return false;
  const msg = err instanceof Error ? err.message : String(err);
  if (/API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED|INVALID_ARGUMENT/i.test(msg)) {
    return false;
  }
  return (
    status === 429 ||
    status === 500 ||
    status === 503 ||
    status === 504 ||
    /RESOURCE_EXHAUSTED|429|UNAVAILABLE|503|500|INTERNAL|ETIMEDOUT|ECONNRESET|fetch failed/i.test(msg)
  );
}

function stripJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

function isJapaneseLanguage(lang: string): boolean {
  return lang === 'ja';
}

function isBurmeseLanguage(lang: string): boolean {
  return lang === 'my';
}

export async function transcribeText(
  text: string,
  options: TranscribeTextServiceOptions = {},
): Promise<TranscribeTextResult> {
  if (typeof text !== 'string') {
    throw new TranscriptTextError(400, 'INVALID_TEXT', 'Text must be a string.');
  }
  if (options.language !== undefined && !VALID_LANGUAGES.has(options.language)) {
    throw new TranscriptTextError(400, 'UNSUPPORTED_LANGUAGE', 'Language must be ja, en, my, or mixed.');
  }
  const trimmed = text.trim();
  if (!trimmed) {
    throw new TranscriptTextError(400, 'EMPTY_TEXT', 'No text provided for transcription.');
  }
  if (trimmed.length > MAX_TEXT_CHARS) {
    throw new TranscriptTextError(400, 'TEXT_TOO_LARGE', `Text exceeds ${MAX_TEXT_CHARS} character limit.`);
  }
  if (!options.ai && !process.env.GEMINI_API_KEY) {
    throw new TranscriptTextError(503, 'GEMINI_API_KEY_MISSING', 'GEMINI_API_KEY is not configured on the server.');
  }
  if (options.signal?.aborted) {
    throw new TranscriptTextError(499, 'REQUEST_CANCELLED', 'Text processing was cancelled.');
  }

  const ai = options.ai ?? new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
  });
  const modelName = options.model ?? DEFAULT_MODEL;
  const language = options.language ?? detectLanguage(trimmed);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = Math.max(0, Math.min(3, options.maxRetries ?? 2));
  const sleep = options.retrySleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let rawText = '';
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (options.signal?.aborted) {
      throw new TranscriptTextError(499, 'REQUEST_CANCELLED', 'Text processing was cancelled.');
    }
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onCallerAbort, { once: true });
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const resp = await ai.models.generateContent({
        model: modelName,
        contents: {
          parts: [{ text: buildSegmentPrompt(trimmed, language) }],
        },
        config: buildSegmentationConfig(modelName, controller.signal),
      });
      rawText = stripJsonFence(resp.text || '');
      lastError = undefined;
      break;
    } catch (err) {
      lastError = err;
      if (options.signal?.aborted) {
        throw new TranscriptTextError(499, 'REQUEST_CANCELLED', 'Text processing was cancelled.');
      }
      if (timedOut) {
        lastError = new TranscriptTextError(504, 'GEMINI_TIMEOUT', 'Gemini text processing timed out.');
      }
      if (attempt === maxRetries || (!timedOut && !isRetryableGeminiError(err))) {
        if (lastError instanceof TranscriptTextError) throw lastError;
        throw err;
      }
      await sleep(RETRY_DELAYS_MS[attempt] ?? 3_000);
    } finally {
      clearTimeout(timeoutId);
      options.signal?.removeEventListener('abort', onCallerAbort);
    }
  }
  if (lastError) throw lastError;

  let parsed: Array<{
    sentenceId?: string;
    originalText?: string;
    language?: string;
    translation?: string;
  }>;
  try {
    parsed = JSON.parse(rawText) as Array<{
      sentenceId?: string;
      originalText?: string;
      language?: string;
      translation?: string;
    }>;
  } catch {
    throw new TranscriptTextError(422, 'INVALID_GEMINI_RESPONSE', 'Gemini returned an invalid transcript structure.');
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new TranscriptTextError(422, 'EMPTY_TRANSCRIPT', 'No sentences were detected in the provided text.');
  }

  const jaSentences = parsed
    .map((item, idx) => ({
      index: idx,
      sentenceId: item.sentenceId || `s${String(idx + 1).padStart(3, '0')}`,
      originalText: String(item.originalText ?? '').trim(),
      language: String(item.language ?? ''),
      translation: String(item.translation ?? '').trim(),
    }))
    .filter((item) => item.originalText);

  const jaTexts = jaSentences.filter((item) => isJapaneseLanguage(item.language)).map(
    (item) => item.originalText,
  );

  let hiraganaByIndex = new Map<number, string>();
  if (jaTexts.length > 0) {
    try {
      const results = await batchConvertJapaneseToHiragana(jaTexts, {
        preserveKatakana: true,
      });
      let jaCursor = 0;
      for (const item of jaSentences) {
        if (isJapaneseLanguage(item.language)) {
          hiraganaByIndex.set(item.index, results[jaCursor]?.hiragana ?? item.originalText);
          jaCursor += 1;
        } else {
          hiraganaByIndex.set(item.index, '');
        }
      }
    } catch {
      // Keep source intact when local hiragana conversion is unavailable.
      for (const item of jaSentences) {
        hiraganaByIndex.set(item.index, isJapaneseLanguage(item.language) ? item.originalText : '');
      }
    }
  } else {
    for (const item of jaSentences) {
      hiraganaByIndex.set(item.index, '');
    }
  }

  const sentences: TranscribedTextSentence[] = jaSentences.map((item) => {
    const isJa = isJapaneseLanguage(item.language);
    const isMy = isBurmeseLanguage(item.language);
    const japanese = isJa ? item.originalText : isMy ? item.translation : item.originalText;
    const burmese = isMy ? item.originalText : item.translation;
    const english = !isJa && !isMy ? item.originalText : undefined;

    return {
      sentenceId: item.sentenceId,
      originalText: item.originalText,
      language: (isJa ? 'ja' : isMy ? 'my' : 'en') as 'ja' | 'en' | 'my',
      japanese,
      hiragana: hiraganaByIndex.get(item.index) ?? '',
      burmese,
      ...(english ? { english } : {}),
      startTime: null,
      endTime: null,
      timestampsAvailable: false,
    };
  });

  return {
    language,
    sentences,
  };
}
