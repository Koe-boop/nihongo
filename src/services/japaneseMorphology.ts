/**
 * Offline Word-Level Japanese Morphological Analyzer & Hiragana Converter
 * Powered locally by Kuromoji + IPAdic (no external AI API calls).
 */

export interface KuromojiToken {
  word_id: number;
  word_type: string;
  word_position: number;
  surface_form: string;
  pos: string;
  pos_detail_1: string;
  pos_detail_2: string;
  pos_detail_3: string;
  conjugated_type: string;
  conjugated_form: string;
  basic_form: string;
  reading?: string;
  pronunciation?: string;
}

export interface KuromojiTokenizer {
  tokenize: (text: string) => KuromojiToken[];
}

interface KuromojiGlobal {
  builder: (options: { dicPath: string }) => {
    build: (callback: (err: Error | null, tokenizer: KuromojiTokenizer) => void) => void;
  };
}

declare global {
  interface Window {
    kuromoji?: KuromojiGlobal;
  }
}

export interface HiraganaConversionOptions {
  /** Preserve Katakana loanwords (e.g. コーヒー) as Katakana when true (default: true). */
  preserveKatakana?: boolean;
  /** Convert topic/direction particles は->わ and へ->え phonetically when true (default: false -> orthographic は/へ). */
  phoneticParticles?: boolean;
}

export interface AnalyzedTokenReading {
  surface: string;
  hiragana: string;
  pos: string;
  isKanji: boolean;
}

export interface HiraganaAnalysisResult {
  hiragana: string;
  tokens: AnalyzedTokenReading[];
}

let tokenizerPromise: Promise<KuromojiTokenizer> | null = null;
let cachedDicPath: string | null = null;
let kuromojiScriptPromise: Promise<KuromojiGlobal> | null = null;

function isBrowserEnv(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

function loadBrowserKuromojiScript(): Promise<KuromojiGlobal> {
  if (typeof window !== 'undefined' && window.kuromoji) {
    return Promise.resolve(window.kuromoji);
  }
  if (kuromojiScriptPromise) {
    return kuromojiScriptPromise;
  }

  kuromojiScriptPromise = new Promise<KuromojiGlobal>((resolve, reject) => {
    if (!isBrowserEnv()) {
      reject(new Error('Browser script loader called outside browser environment.'));
      return;
    }

    const existing = document.querySelector<HTMLScriptElement>('script[data-kuromoji-vendor="true"]');
    if (existing) {
      if (window.kuromoji) {
        resolve(window.kuromoji);
        return;
      }
      existing.addEventListener('load', () => {
        if (window.kuromoji) {
          resolve(window.kuromoji);
        } else {
          reject(new Error('Kuromoji script loaded without initializing window.kuromoji.'));
        }
      });
      existing.addEventListener('error', () => {
        kuromojiScriptPromise = null;
        reject(new Error('Failed to load offline Kuromoji bundle (/vendor/kuromoji.js).'));
      });
      return;
    }

    const script = document.createElement('script');
    script.src = '/vendor/kuromoji.js';
    script.async = true;
    script.dataset.kuromojiVendor = 'true';
    script.onload = () => {
      if (window.kuromoji) {
        resolve(window.kuromoji);
      } else {
        kuromojiScriptPromise = null;
        reject(new Error('Kuromoji script loaded without exposing global kuromoji builder.'));
      }
    };
    script.onerror = () => {
      kuromojiScriptPromise = null;
      reject(new Error('Failed to load offline Kuromoji bundle (/vendor/kuromoji.js).'));
    };
    document.head.appendChild(script);
  });

  return kuromojiScriptPromise;
}

async function getKuromojiModule(): Promise<KuromojiGlobal> {
  if (isBrowserEnv()) {
    return loadBrowserKuromojiScript();
  }
  // Node.js / test environment fallback (dynamic non-bundled import)
  const modName = 'kuromoji';
  const imported = (await import(/* @vite-ignore */ modName)) as {
    default?: KuromojiGlobal;
  } & Partial<KuromojiGlobal>;
  const resolved = imported.default ?? imported;
  if (!resolved || typeof resolved.builder !== 'function') {
    throw new Error('Kuromoji module could not be loaded in Node runtime.');
  }
  return resolved as KuromojiGlobal;
}

export async function getJapaneseTokenizer(dicPathOverride?: string): Promise<KuromojiTokenizer> {
  const defaultDicPath = isBrowserEnv() ? '/kuromoji-dict' : 'node_modules/kuromoji/dict';
  const targetDicPath = dicPathOverride ?? defaultDicPath;

  if (tokenizerPromise && cachedDicPath === targetDicPath) {
    return tokenizerPromise;
  }

  cachedDicPath = targetDicPath;
  tokenizerPromise = getKuromojiModule()
    .then(
      (kuromoji) =>
        new Promise<KuromojiTokenizer>((resolve, reject) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (!settled) {
              settled = true;
              tokenizerPromise = null;
              reject(
                new Error(
                  'Timed out loading local Kuromoji Japanese dictionary. Check /kuromoji-dict/ availability.'
                )
              );
            }
          }, 25_000);

          kuromoji.builder({ dicPath: targetDicPath }).build((err, tokenizer) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err || !tokenizer) {
              tokenizerPromise = null;
              reject(
                err instanceof Error
                  ? err
                  : new Error(err ? String(err) : 'Failed to build offline IPAdic tokenizer.')
              );
              return;
            }
            resolve(tokenizer);
          });
        })
    )
    .catch((err) => {
      tokenizerPromise = null;
      throw err;
    });

  return tokenizerPromise;
}

export function isKanjiChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    ch === '々' ||
    ch === 'ヶ'
  );
}

export function containsKanji(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (isKanjiChar(text[i])) return true;
  }
  return false;
}

export function isPureKatakana(text: string): boolean {
  if (!text) return false;
  return /^[\u30A1-\u30FA\u30FC\u30FB・]+$/.test(text);
}

export function isPureHiragana(text: string): boolean {
  if (!text) return false;
  return /^[\u3041-\u3096\u309D-\u309F\u30FC]+$/.test(text);
}

/**
 * Converts Katakana characters (ァ-ヶ, ヴ) into Hiragana while leaving
 * prolonged sound mark ー, punctuation, ASCII, and existing Hiragana untouched.
 */
export function katakanaToHiragana(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0x30a1 && code <= 0x30f4) {
      out += String.fromCharCode(code - 0x60);
    } else if (code === 0x30f5) {
      out += 'か';
    } else if (code === 0x30f6) {
      out += 'け';
    } else {
      out += input[i];
    }
  }
  return out;
}

function resolveTokenReading(
  token: KuromojiToken,
  options: Required<HiraganaConversionOptions>
): AnalyzedTokenReading {
  const surface = token.surface_form || '';
  const hasKanji = containsKanji(surface);

  // Preserve pure Hiragana tokens directly
  if (!hasKanji && isPureHiragana(surface)) {
    let reading = surface;
    if (options.phoneticParticles && token.pos === '助詞') {
      if (surface === 'は') reading = 'わ';
      else if (surface === 'へ') reading = 'え';
    }
    return {
      surface,
      hiragana: reading,
      pos: token.pos,
      isKanji: false,
    };
  }

  // Preserve Katakana loanwords when preserveKatakana is enabled
  if (!hasKanji && isPureKatakana(surface)) {
    return {
      surface,
      hiragana: options.preserveKatakana ? surface : katakanaToHiragana(surface),
      pos: token.pos,
      isKanji: false,
    };
  }

  // Handle particles は / へ explicitly when phoneticParticles is enabled
  if (options.phoneticParticles && token.pos === '助詞') {
    if (surface === 'は') {
      return { surface, hiragana: 'わ', pos: token.pos, isKanji: false };
    }
    if (surface === 'へ') {
      return { surface, hiragana: 'え', pos: token.pos, isKanji: false };
    }
  }

  const rawReading = token.reading && token.reading !== '*' ? token.reading : '';
  if (!rawReading) {
    // Unknown word or punctuation/ASCII/number/emoji: preserve surface cleanly
    return {
      surface,
      hiragana: surface,
      pos: token.pos,
      isKanji: hasKanji,
    };
  }

  // Convert Kuromoji's Katakana reading to Hiragana.
  // If the surface already has mixed Hiragana+Katakana (no Kanji), preserve Katakana segments if requested.
  if (!hasKanji && options.preserveKatakana && /[\u30A1-\u30FA]/.test(surface)) {
    return {
      surface,
      hiragana: surface,
      pos: token.pos,
      isKanji: false,
    };
  }

  const converted = katakanaToHiragana(rawReading);
  return {
    surface,
    hiragana: converted,
    pos: token.pos,
    isKanji: hasKanji,
  };
}

/**
 * Synchronous token-to-hiragana helper once a tokenizer instance is loaded.
 */
export function tokenizeToHiraganaSync(
  tokenizer: KuromojiTokenizer,
  text: string,
  options: HiraganaConversionOptions = {}
): HiraganaAnalysisResult {
  const clean = text ?? '';
  if (!clean.trim()) {
    return { hiragana: '', tokens: [] };
  }

  const resolvedOpts: Required<HiraganaConversionOptions> = {
    preserveKatakana: options.preserveKatakana ?? true,
    phoneticParticles: options.phoneticParticles ?? false,
  };

  // Preserve explicit line breaks while running morphological analysis per line
  const lines = clean.split('\n');
  const allTokens: AnalyzedTokenReading[] = [];
  const renderedLines: string[] = [];

  for (const line of lines) {
    if (!line) {
      renderedLines.push('');
      continue;
    }
    const rawTokens = tokenizer.tokenize(line);
    const analyzed = rawTokens.map((tok) => resolveTokenReading(tok, resolvedOpts));
    allTokens.push(...analyzed);
    renderedLines.push(analyzed.map((t) => t.hiragana).join(''));
  }

  return {
    hiragana: renderedLines.join('\n'),
    tokens: allTokens,
  };
}

/**
 * Asynchronous word-level Japanese to Hiragana converter using local Kuromoji + IPAdic.
 * Zero external AI API calls.
 */
export async function convertJapaneseToHiragana(
  text: string,
  options: HiraganaConversionOptions & { dicPath?: string } = {}
): Promise<HiraganaAnalysisResult> {
  const tokenizer = await getJapaneseTokenizer(options.dicPath);
  return tokenizeToHiraganaSync(tokenizer, text, options);
}

/**
 * Batch conversion for an array of subtitle segments with a single dictionary load.
 */
export async function batchConvertJapaneseToHiragana(
  texts: string[],
  options: HiraganaConversionOptions & { dicPath?: string } = {}
): Promise<HiraganaAnalysisResult[]> {
  const tokenizer = await getJapaneseTokenizer(options.dicPath);
  return texts.map((t) => tokenizeToHiraganaSync(tokenizer, t, options));
}
