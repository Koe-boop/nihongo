import type { LearningMaterial, Transcript, TranscriptSentence } from '../../types';
import { parseYouTubeUrl } from '../../utils/format';
import { parseTranscriptImportFile } from '../../utils/subtitleParser';

export interface GeminiCaptionInput {
  text: string;
  startTime?: number;
  endTime?: number;
}

export interface YouTubeGeminiSource {
  videoUrl: string;
  videoId: string;
  metadata: { title?: string };
}

export interface GeminiProcessState {
  isProcessing: boolean;
  hasValidYouTubeVideo: boolean;
  hasUploadedAudio: boolean;
  hasTranscriptText: boolean;
  hasActiveMaterial?: boolean;
}

export function canProcessWithGemini(state: GeminiProcessState): boolean {
  return !state.isProcessing &&
    state.hasActiveMaterial !== false &&
    (state.hasValidYouTubeVideo || state.hasUploadedAudio || state.hasTranscriptText);
}

export function getYouTubeGeminiSource(
  material: LearningMaterial | null,
): YouTubeGeminiSource | null {
  if (!material || material.sourceType !== 'youtube') return null;

  const fromUrl = material.sourceUrl ? parseYouTubeUrl(material.sourceUrl) : null;
  const fromId = material.videoId
    ? parseYouTubeUrl(`https://www.youtube.com/watch?v=${material.videoId}`)
    : null;
  const parsed = fromUrl?.valid ? fromUrl : fromId?.valid ? fromId : null;
  if (!parsed?.valid || !parsed.videoId || !parsed.canonicalUrl) return null;
  if (material.videoId && parsed.videoId !== material.videoId) return null;

  const title = material.videoTitle?.trim() || material.title?.trim() || undefined;
  return {
    videoUrl: parsed.canonicalUrl,
    videoId: parsed.videoId,
    metadata: title ? { title } : {},
  };
}

function hasValidTimeRange(startTime: unknown, endTime: unknown): startTime is number {
  return typeof startTime === 'number' &&
    typeof endTime === 'number' &&
    Number.isFinite(startTime) &&
    Number.isFinite(endTime) &&
    startTime >= 0 &&
    endTime >= startTime;
}

function makeCaption(
  text: unknown,
  startTime?: unknown,
  endTime?: unknown,
): GeminiCaptionInput | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  const caption: GeminiCaptionInput = { text: text.trim() };
  if (hasValidTimeRange(startTime, endTime)) {
    caption.startTime = startTime;
    caption.endTime = endTime as number;
  }
  return caption;
}

function sourceTextForSentence(
  transcript: Transcript,
  sentence: TranscriptSentence,
): string {
  if (transcript.language === 'my') {
    return sentence.burmese || sentence.japanese || sentence.english || '';
  }
  if (transcript.language === 'en') {
    return sentence.english || sentence.japanese || sentence.burmese || '';
  }
  return sentence.japanese || sentence.english || sentence.burmese || '';
}

/** Extract only text and timestamps already present in a saved transcript. */
export function captionsFromTranscript(
  transcript: Transcript | null,
): GeminiCaptionInput[] {
  if (!transcript) return [];
  return [...transcript.sentences]
    .sort((a, b) => a.index - b.index)
    .map((sentence) => makeCaption(
      sourceTextForSentence(transcript, sentence),
      sentence.startTime,
      sentence.endTime,
    ))
    .filter((caption): caption is GeminiCaptionInput => Boolean(caption));
}

/** Parse pasted or uploaded SRT/VTT/TXT text without inventing caption content. */
export function captionsFromTranscriptDraft(draft: string): GeminiCaptionInput[] {
  if (!draft.trim()) return [];
  const parsed = parseTranscriptImportFile(draft, 'manual.txt');
  return parsed.items
    .map((item) => makeCaption(
      item.japanese || item.english || item.burmese || item.text,
      item.startTime,
      item.endTime,
    ))
    .filter((caption): caption is GeminiCaptionInput => Boolean(caption));
}

export interface YouTubeGeminiResultSentence {
  sentenceId: string;
  japanese: string;
  hiragana: string;
  burmese: string;
  english?: string;
  startTime: number | null;
  endTime: number | null;
  timestampsAvailable: boolean;
  confidence?: number;
}

export interface YouTubeGeminiResultLike {
  language: 'ja' | 'en' | 'my' | 'mixed';
  sentences: YouTubeGeminiResultSentence[];
}

/** Map provider segments to the existing savePasteTranscript data model. */
export function mapYouTubeGeminiSentences(
  result: YouTubeGeminiResultLike,
): Array<{
  sentenceId: string;
  japanese: string;
  hiragana: string;
  burmese: string;
  english?: string;
  startTime: number | null;
  endTime: number | null;
  timestampsAvailable: boolean;
  confidence?: number;
}> {
  return result.sentences.map((item) => ({
    sentenceId: item.sentenceId,
    japanese: item.japanese,
    hiragana: item.hiragana,
    burmese: item.burmese,
    ...(item.english !== undefined ? { english: item.english } : {}),
    startTime: item.startTime,
    endTime: item.endTime,
    timestampsAvailable: item.timestampsAvailable,
    ...(item.confidence !== undefined ? { confidence: item.confidence } : {}),
  }));
}

export type YouTubeGeminiRequestPreparation =
  | {
      kind: 'ready';
      input: {
        videoUrl: string;
        videoId: string;
        metadata: { title?: string };
      };
    };

export function prepareYouTubeGeminiRequest(
  source: YouTubeGeminiSource,
): YouTubeGeminiRequestPreparation {
  return {
    kind: 'ready',
    input: {
      videoUrl: source.videoUrl,
      videoId: source.videoId,
      metadata: source.metadata,
    },
  };
}

export function getYouTubeSeekTime(startTime: unknown): number | null {
  return typeof startTime === 'number' && Number.isFinite(startTime) && startTime >= 0
    ? startTime
    : null;
}

/** Small synchronous guard for double-click protection within one UI instance. */
export class InFlightGuard {
  private active = false;

  tryStart(): boolean {
    if (this.active) return false;
    this.active = true;
    return true;
  }

  finish(): void {
    this.active = false;
  }

  get isActive(): boolean {
    return this.active;
  }
}
