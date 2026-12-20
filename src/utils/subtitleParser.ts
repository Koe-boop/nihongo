export interface ParsedSubtitleCue {
  id: string;
  startTime: number;
  endTime: number;
  /** Cue text with line breaks preserved until language fields are mapped. */
  text: string;
}

function parseTimecode(raw: string): number | null {
  const clean = raw.trim().replace(',', '.');
  const parts = clean.split(':');
  const numbers = parts.map(Number);
  if (numbers.some((value) => !Number.isFinite(value))) return null;
  if (parts.length === 2) return numbers[0] * 60 + numbers[1];
  if (parts.length === 3) return numbers[0] * 3600 + numbers[1] * 60 + numbers[2];
  return null;
}

function cleanCueLine(line: string): string {
  return line.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').trim();
}

function normalizeContent(content: string): string {
  return content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function parseSubtitleContent(content: string): ParsedSubtitleCue[] {
  const blocks = normalizeContent(content).split(/\n{2,}/).map((block) => block.trim()).filter(Boolean);
  const cues: ParsedSubtitleCue[] = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((line) => line.trim());
    const firstUpper = lines[0]?.toUpperCase() ?? '';
    if (/^(WEBVTT|NOTE|STYLE|REGION)\b/.test(firstUpper)) continue;

    const timingIdx = lines.findIndex((line) => line.includes('-->'));
    if (timingIdx < 0) continue;
    const [left, rightWithSettings] = lines[timingIdx].split('-->');
    if (!left || !rightWithSettings) continue;
    const startTime = parseTimecode(left);
    const endTime = parseTimecode(rightWithSettings.trim().split(/\s+/)[0] ?? '');
    if (startTime === null || endTime === null || endTime <= startTime) continue;

    const text = lines.slice(timingIdx + 1).map(cleanCueLine).filter(Boolean).join('\n');
    if (!text) continue;
    cues.push({ id: `s${String(cues.length + 1).padStart(3, '0')}`, startTime, endTime, text });
  }
  return cues;
}

export interface ParsedTranscriptImportItem {
  id: string;
  startTime: number | null;
  endTime: number | null;
  timestampsAvailable: boolean;
  text: string;
  japanese?: string;
  english?: string;
  hiragana?: string;
  burmese?: string;
  structured?: boolean;
}

function mapCueLanguages(text: string, fileName: string): Pick<ParsedTranscriptImportItem, 'japanese' | 'english' | 'hiragana' | 'burmese' | 'structured'> {
  const result: { japanese: string; english: string; hiragana: string; burmese: string; structured: boolean } = {
    japanese: '', english: '', hiragana: '', burmese: '', structured: false,
  };
  const labels: Record<string, 'japanese' | 'english' | 'hiragana' | 'burmese'> = {
    japanese: 'japanese', japan: 'japanese', jp: 'japanese',
    english: 'english', en: 'english',
    hiragana: 'hiragana', reading: 'hiragana', hira: 'hiragana',
    burmese: 'burmese', myanmar: 'burmese', mm: 'burmese',
  };
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const labeled = lines.map((line) => {
    const match = line.match(/^\[?(Japanese|Japan|JP|English|EN|Hiragana|Reading|Hira|Burmese|Myanmar|MM)\]?\s*:\s*(.*)$/i);
    return match ? { key: labels[match[1].toLowerCase()], value: match[2] } : null;
  });
  if (lines.length && labeled.every(Boolean)) {
    for (const entry of labeled) {
      if (entry?.key && entry.value) result[entry.key] = result[entry.key] ? `${result[entry.key]}\n${entry.value}` : entry.value;
    }
    result.structured = true;
    return result;
  }

  const name = fileName.toLowerCase();
  const filenameLayers: Array<'japanese' | 'hiragana' | 'burmese'> = name.includes('trilingual') || name.includes('japanese-hiragana-burmese')
    ? ['japanese', 'hiragana', 'burmese']
    : name.includes('japanese-burmese') || name.includes('bilingual')
      ? ['japanese', 'burmese']
      : name.includes('hiragana')
        ? ['hiragana']
        : name.includes('burmese') || name.includes('myanmar')
          ? ['burmese']
          : [];

  for (const [lineIndex, line] of lines.entries()) {
    let key: 'japanese' | 'english' | 'hiragana' | 'burmese' | null = null;
    if (/[\u1000-\u109f\uaa60-\uaa7f]/u.test(line)) key = 'burmese';
    else if (/[\u3040-\u309f]/.test(line) && !/[\u30a0-\u30ff\u3400-\u9fff]/.test(line)) {
      key = filenameLayers.includes('hiragana')
        ? filenameLayers[Math.min(lineIndex, filenameLayers.length - 1)]
        : lines.length === 1 && !filenameLayers.includes('hiragana') ? 'japanese' : 'hiragana';
    }
    else if (/[\u3040-\u30ff\u3400-\u9fff]/.test(line)) key = 'japanese';
    else if (filenameLayers.length === 1) key = filenameLayers[0];
    if (!key && filenameLayers.length && lines.length <= filenameLayers.length) key = filenameLayers[lines.indexOf(line)];
    if (!key) continue;
    result[key] = result[key] ? `${result[key]}\n${line}` : line;
  }
  result.structured = Boolean(result.japanese || result.english || result.hiragana || result.burmese) && lines.length > 1;
  if (!result.japanese && !result.english && !result.hiragana && !result.burmese) result.japanese = text;
  return result;
}

function parseLabeledTranscript(content: string): ParsedTranscriptImportItem[] | null {
  if (!/^\s*Timestamp\s*:/im.test(content)) return null;
  const blocks = normalizeContent(content).split(/\n{2,}/).map((block) => block.trim()).filter(Boolean);
  const items: ParsedTranscriptImportItem[] = [];
  for (const block of blocks) {
    const time = block.match(/^Timestamp\s*:\s*(.*?)\s*-->\s*(.*?)\s*$/im);
    const body = block.replace(/^Timestamp\s*:.*(?:\n|$)/im, '');
    const values = mapCueLanguages(body, '');
    let startTime: number | null = null;
    let endTime: number | null = null;
    if (time) {
      startTime = parseTimecode(time[1]);
      endTime = parseTimecode(time[2]);
      if (startTime === null || endTime === null || endTime <= startTime) { startTime = null; endTime = null; }
    }
    const text = body.split('\n').map((line) => line.replace(/^(Japanese|English|EN|Hiragana|Romaji|Burmese)\s*:\s*/i, '').trim()).filter(Boolean).join('\n');
    if (!text) continue;
    items.push({ id: `s${String(items.length + 1).padStart(3, '0')}`, startTime, endTime, timestampsAvailable: startTime !== null && endTime !== null, text, ...values });
  }
  return items;
}

export function parseTranscriptImportFile(
  content: string,
  fileName = ''
): { format: 'srt' | 'vtt' | 'txt'; items: ParsedTranscriptImportItem[] } {
  const normalized = normalizeContent(content);
  const ext = fileName.trim().toLowerCase().split('.').pop() ?? '';
  const hasWebVttHeader = normalized.trimStart().toUpperCase().startsWith('WEBVTT');
  const labeledItems = parseLabeledTranscript(normalized);
  if (labeledItems) return { format: 'txt', items: labeledItems };
  const hasTiming = /^\s*(?:\d+\s*\n)?\s*\d{1,2}:\d{2}(?::\d{2})?(?:[,.]\d{1,3})?\s*-->\s*\d{1,2}:\d{2}(?::\d{2})?(?:[,.]\d{1,3})?/m.test(normalized);

  if (hasTiming) {
    const format = ext === 'vtt' || hasWebVttHeader ? 'vtt' : 'srt';
    const cues = parseSubtitleContent(normalized);
    return { format, items: cues.map((cue) => ({
      id: cue.id, startTime: cue.startTime, endTime: cue.endTime,
      timestampsAvailable: true, text: cue.text, ...mapCueLanguages(cue.text, fileName),
    })) };
  }

  const lines = normalized.split('\n').map((line) => line.replace(/<[^>]+>/g, '').trim()).filter(Boolean);
  return { format: 'txt', items: lines.map((line, idx) => ({
    id: `s${String(idx + 1).padStart(3, '0')}`, startTime: null, endTime: null,
    timestampsAvailable: false, text: line, japanese: line,
  })) };
}

export function formatTranscriptTime(seconds: number): string {
  const totalMilliseconds = Math.max(0, Math.round(seconds * 1000));
  const hours = Math.floor(totalMilliseconds / 3_600_000);
  const minutes = Math.floor((totalMilliseconds % 3_600_000) / 60_000);
  const wholeSeconds = Math.floor((totalMilliseconds % 60_000) / 1000);
  const milliseconds = totalMilliseconds % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(wholeSeconds).padStart(2, '0')},${String(milliseconds).padStart(3, '0')}`;
}

export function formatTranscriptTimeRange(startTime: number, endTime: number): string {
  return `${formatTranscriptTime(startTime)} → ${formatTranscriptTime(endTime)}`;
}

/** Round-trip editor format that keeps each stored segment and its fields together. */
export function serializeTranscriptForEditing(sentences: readonly {
  startTime: number | null;
  endTime: number | null;
  japanese: string;
  english?: string;
  hiragana: string;
  burmese: string;
}[]): string {
  return sentences.map((sentence) => {
    const hasTime = sentence.startTime !== null && sentence.endTime !== null &&
      Number.isFinite(sentence.startTime) && Number.isFinite(sentence.endTime) && sentence.endTime > sentence.startTime;
    const timeLine = hasTime
      ? `Timestamp: ${formatTranscriptTime(sentence.startTime!)} --> ${formatTranscriptTime(sentence.endTime!)}`
      : 'Timestamp: unavailable';
    return [timeLine, `Japanese: ${sentence.japanese ?? ''}`, ...(sentence.english !== undefined ? [`English: ${sentence.english}`] : []), `Hiragana: ${sentence.hiragana ?? ''}`, `Burmese: ${sentence.burmese ?? ''}`].join('\n');
  }).join('\n\n');
}
