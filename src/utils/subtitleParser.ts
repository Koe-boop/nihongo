export interface ParsedSubtitleCue {
  id: string;
  startTime: number;
  endTime: number;
  text: string;
}

function parseTimecode(raw: string): number | null {
  const clean = raw.trim().replace(',', '.');
  const parts = clean.split(':');
  if (parts.length === 2) {
    const mins = Number(parts[0]);
    const secs = Number(parts[1]);
    if (Number.isFinite(mins) && Number.isFinite(secs)) {
      return Number((mins * 60 + secs).toFixed(2));
    }
  } else if (parts.length === 3) {
    const hrs = Number(parts[0]);
    const mins = Number(parts[1]);
    const secs = Number(parts[2]);
    if (Number.isFinite(hrs) && Number.isFinite(mins) && Number.isFinite(secs)) {
      return Number((hrs * 3600 + mins * 60 + secs).toFixed(2));
    }
  }
  return null;
}

function cleanCueText(lines: string[]): string {
  return lines
    .map((line) => line.replace(/<[^>]+>/g, '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseSubtitleContent(content: string): ParsedSubtitleCue[] {
  const normalized = content
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  const blocks = normalized
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

  const cues: ParsedSubtitleCue[] = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim());
    if (lines.length === 0) continue;

    // Skip WebVTT header / NOTE / STYLE blocks
    const firstUpper = lines[0].toUpperCase();
    if (
      firstUpper.startsWith('WEBVTT') ||
      firstUpper.startsWith('NOTE') ||
      firstUpper.startsWith('STYLE') ||
      firstUpper.startsWith('REGION')
    ) {
      continue;
    }

    const timingIdx = lines.findIndex((l) => l.includes('-->'));
    if (timingIdx === -1) continue;

    const timingLine = lines[timingIdx];
    const [leftRaw, rightRawWithSettings] = timingLine.split('-->');
    if (!leftRaw || !rightRawWithSettings) continue;

    const rightRaw = rightRawWithSettings.trim().split(/\s+/)[0] ?? '';
    const startTime = parseTimecode(leftRaw);
    const endTime = parseTimecode(rightRaw);

    if (startTime === null || endTime === null || endTime <= startTime) {
      continue;
    }

    const text = cleanCueText(lines.slice(timingIdx + 1));
    if (!text) continue;

    cues.push({
      id: `s${String(cues.length + 1).padStart(3, '0')}`,
      startTime,
      endTime,
      text,
    });
  }

  return cues;
}

export interface ParsedTranscriptImportItem {
  id: string;
  startTime: number | null;
  endTime: number | null;
  timestampsAvailable: boolean;
  text: string;
}

/**
 * Parses an uploaded .SRT, .VTT, or .TXT transcript file.
 * - SRT/VTT preserves original cue timestamps (timestampsAvailable = true).
 * - TXT preserves Japanese lines with startTime = null, endTime = null,
 *   and timestampsAvailable = false (timestamps are never fabricated).
 */
export function parseTranscriptImportFile(
  content: string,
  fileName = ''
): { format: 'srt' | 'vtt' | 'txt'; items: ParsedTranscriptImportItem[] } {
  const normalized = content
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  const ext = fileName.trim().toLowerCase().split('.').pop() ?? '';
  const hasWebVttHeader = normalized.trimStart().toUpperCase().startsWith('WEBVTT');

  if (ext !== 'txt') {
    const cues = parseSubtitleContent(normalized);
    if (cues.length > 0) {
      return {
        format: ext === 'vtt' || hasWebVttHeader ? 'vtt' : 'srt',
        items: cues.map((cue) => ({
          id: cue.id,
          startTime: cue.startTime,
          endTime: cue.endTime,
          timestampsAvailable: true,
          text: cue.text,
        })),
      };
    }
    if (ext === 'srt' || ext === 'vtt') {
      return { format: ext, items: [] };
    }
  }

  const lines = normalized
    .split('\n')
    .map((line) => line.replace(/<[^>]+>/g, '').trim())
    .filter(Boolean);

  return {
    format: 'txt',
    items: lines.map((line, idx) => ({
      id: `s${String(idx + 1).padStart(3, '0')}`,
      startTime: null,
      endTime: null,
      timestampsAvailable: false,
      text: line,
    })),
  };
}
