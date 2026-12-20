import { formatTranscriptTime, parseTranscriptImportFile, type ParsedTranscriptImportItem } from './subtitleParser';

export type SubtitleSourceLanguage = 'ja' | 'en';
export type SubtitlePreviewFormat = 'srt' | 'vtt' | 'txt';

export interface EditableSubtitleCue {
  id: string;
  sourceText: string;
  japanese: string;
  english: string;
  hiragana: string;
  burmese: string;
  startTime: string;
  endTime: string;
}

export interface EditableSubtitlePreview {
  format: SubtitlePreviewFormat;
  cues: EditableSubtitleCue[];
  invalidInputCount: number;
}

export interface SubtitleCueValidationError {
  cueId?: string;
  message: string;
}

function toEditableCue(item: ParsedTranscriptImportItem, language: SubtitleSourceLanguage): EditableSubtitleCue {
  const structured = Boolean(item.structured);
  return {
    id: item.id,
    sourceText: item.text,
    japanese: structured ? (item.japanese ?? '') : language === 'ja' ? (item.japanese || item.text) : '',
    english: structured ? (item.english ?? '') : language === 'en' ? (item.english || item.text) : '',
    hiragana: item.hiragana ?? '',
    burmese: item.burmese ?? '',
    startTime: item.startTime === null ? '' : String(item.startTime),
    endTime: item.endTime === null ? '' : String(item.endTime),
  };
}

export function parseEditableSubtitlePreview(
  content: string,
  fileName: string,
  language: SubtitleSourceLanguage,
): EditableSubtitlePreview {
  const parsed = parseTranscriptImportFile(content, fileName);
  const timingCount = content.match(/-->/g)?.length ?? 0;
  const timedCount = parsed.items.filter((item) => item.timestampsAvailable && item.startTime !== null && item.endTime !== null).length;
  return {
    format: parsed.format,
    cues: parsed.items.map((item) => toEditableCue(item, language)),
    invalidInputCount: Math.max(0, timingCount - timedCount),
  };
}

function parseNonNegativeTime(value: string): number | null {
  if (!value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function validateSubtitlePreview(
  cues: readonly EditableSubtitleCue[],
  language: SubtitleSourceLanguage,
  invalidInputCount = 0,
): SubtitleCueValidationError[] {
  const errors: SubtitleCueValidationError[] = [];
  if (cues.length === 0) errors.push({ message: 'Add at least one subtitle cue before exporting or importing.' });
  if (invalidInputCount > 0) {
    errors.push({ message: `${invalidInputCount} imported cue(s) have invalid or unreadable timestamps or text.` });
  }

  let previousStart: number | null = null;
  for (const cue of cues) {
    const start = parseNonNegativeTime(cue.startTime);
    const end = parseNonNegativeTime(cue.endTime);
    const sourceText = language === 'ja' ? cue.japanese : cue.english;

    if (start === null) errors.push({ cueId: cue.id, message: 'Start time must be a valid non-negative number of seconds.' });
    if (end === null) errors.push({ cueId: cue.id, message: 'End time must be a valid non-negative number of seconds.' });
    if (start !== null && end !== null && end <= start) {
      errors.push({ cueId: cue.id, message: 'End time must be later than start time.' });
    }
    if (!sourceText.trim()) errors.push({ cueId: cue.id, message: 'Subtitle text cannot be empty.' });
    if (start !== null && previousStart !== null && start < previousStart) {
      errors.push({ cueId: cue.id, message: 'Cue order is invalid: start times must stay in chronological order.' });
    }
    if (start !== null) previousStart = start;
  }
  return errors;
}

export function exportEditableSubtitlePreview(
  cues: readonly EditableSubtitleCue[],
  language: SubtitleSourceLanguage,
  format: 'srt' | 'vtt',
): string {
  const blocks = cues.map((cue, index) => {
    const startTime = formatTranscriptTime(Number(cue.startTime)).replace(',', format === 'vtt' ? '.' : ',');
    const endTime = formatTranscriptTime(Number(cue.endTime)).replace(',', format === 'vtt' ? '.' : ',');
    const sourceText = language === 'ja' ? cue.japanese : cue.english;
    const lines = [sourceText, cue.burmese].filter((line) => line.trim());
    return `${format === 'srt' ? `${index + 1}\n` : ''}${startTime} --> ${endTime}\n${lines.join('\n')}`;
  });
  return format === 'vtt'
    ? `WEBVTT\n\n${blocks.join('\n\n')}${blocks.length ? '\n' : ''}`
    : `${blocks.join('\n\n')}${blocks.length ? '\n' : ''}`;
}

/** Build labeled cues so Japanese/English and Burmese remain separate transcript fields. */
export function serializeEditableSubtitlePreview(
  cues: readonly EditableSubtitleCue[],
  language: SubtitleSourceLanguage,
  format: 'srt' | 'vtt',
): string {
  const labelLines = (label: string, value: string) =>
    (value || '').split('\n').map((line) => `${label}: ${line}`).join('\n');
  const body = cues.map((cue, index) => {
    const start = Number(cue.startTime);
    const end = Number(cue.endTime);
    const startTime = formatTranscriptTime(start).replace(',', format === 'vtt' ? '.' : ',');
    const endTime = formatTranscriptTime(end).replace(',', format === 'vtt' ? '.' : ',');
    const textLines = language === 'ja'
      ? labelLines('Japanese', cue.japanese)
      : labelLines('English', cue.english);
    const lines = [textLines, labelLines('Hiragana', cue.hiragana), labelLines('Burmese', cue.burmese)];
    return `${format === 'srt' ? `${index + 1}\n` : ''}${startTime} --> ${endTime}\n${lines.join('\n')}`;
  });
  return format === 'vtt'
    ? `WEBVTT\n\n${body.join('\n\n')}${body.length ? '\n' : ''}`
    : `${body.join('\n\n')}${body.length ? '\n' : ''}`;
}

export function createEmptySubtitleCue(id: string): EditableSubtitleCue {
  return { id, sourceText: '', japanese: '', english: '', hiragana: '', burmese: '', startTime: '', endTime: '' };
}
