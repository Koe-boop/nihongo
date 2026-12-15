import {
  RawSubtitleCue,
  SubtitleDisplaySettings,
  SubtitleEncodingInfo,
  SubtitleExportFormat,
  SubtitleSegment,
  UnmatchedSubtitleCue,
} from '../types';
import { generateId } from './format';

export const DEFAULT_SUBTITLE_DISPLAY_SETTINGS: SubtitleDisplaySettings = {
  showJapanese: true,
  showHiragana: true,
  showBurmese: true,
  fontSizePx: 20,
  japaneseColor: '#FFFFFF',
  hiraganaColor: '#7DD3FC',
  burmeseColor: '#FDE68A',
  backgroundOpacity: 0.72,
  position: 'bottom',
  lineSpacing: 1.35,
};

export const SUBTITLE_EXPORT_OPTIONS: {
  format: SubtitleExportFormat;
  fileName: string;
  label: string;
  description: string;
}[] = [
  {
    format: 'japanese.srt',
    fileName: 'Japanese.srt',
    label: 'Japanese.srt',
    description: 'Layer 1 only (Original Japanese Kanji + Kana)',
  },
  {
    format: 'hiragana.srt',
    fileName: 'Hiragana.srt',
    label: 'Hiragana.srt',
    description: 'Layer 2 only (Word-level Hiragana reading)',
  },
  {
    format: 'burmese.srt',
    fileName: 'Burmese.srt',
    label: 'Burmese.srt',
    description: 'Layer 3 only (Burmese translation in UTF-8)',
  },
  {
    format: 'bilingual.srt',
    fileName: 'Bilingual.srt',
    label: 'Bilingual.srt',
    description: 'Layer 1 Japanese + Layer 3 Burmese',
  },
  {
    format: 'trilingual.srt',
    fileName: 'Trilingual.srt',
    label: 'Trilingual.srt',
    description: 'All 3 layers: Japanese + Hiragana + Burmese',
  },
  {
    format: 'japanese-burmese.vtt',
    fileName: 'Japanese-Burmese.vtt',
    label: 'Japanese-Burmese.vtt',
    description: 'WebVTT with Japanese + Burmese cues',
  },
  {
    format: 'japanese-hiragana-burmese.vtt',
    fileName: 'Japanese-Hiragana-Burmese.vtt',
    label: 'Japanese-Hiragana-Burmese.vtt',
    description: 'WebVTT with Japanese + Hiragana + Burmese cues',
  },
];

/**
 * Decodes subtitle bytes cleanly, detecting UTF-8 BOM and UTF-16 BOMs
 * to preserve Burmese Unicode and Japanese characters accurately.
 */
export function decodeSubtitleBytes(bytes: Uint8Array): {
  text: string;
  encodingInfo: SubtitleEncodingInfo;
} {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    const decoder = new TextDecoder('utf-8', { fatal: false });
    const text = decoder.decode(bytes.subarray(3));
    return {
      text,
      encodingInfo: { encoding: 'UTF-8 (BOM)', hasBom: true },
    };
  }

  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    const decoder = new TextDecoder('utf-16le', { fatal: false });
    const text = decoder.decode(bytes.subarray(2));
    return {
      text,
      encodingInfo: { encoding: 'UTF-16LE', hasBom: true },
    };
  }

  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const decoder = new TextDecoder('utf-16be', { fatal: false });
    const text = decoder.decode(bytes.subarray(2));
    return {
      text,
      encodingInfo: { encoding: 'UTF-16BE', hasBom: true },
    };
  }

  const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
  try {
    const text = strictUtf8.decode(bytes);
    return {
      text,
      encodingInfo: { encoding: 'UTF-8', hasBom: false },
    };
  } catch {
    const fallbackUtf8 = new TextDecoder('utf-8', { fatal: false });
    return {
      text: fallbackUtf8.decode(bytes),
      encodingInfo: {
        encoding: 'UTF-8 (lossy fallback)',
        hasBom: false,
        warning:
          'Some non-UTF-8 bytes were detected in this file. Verify Burmese/Japanese characters before exporting.',
      },
    };
  }
}

export async function readSubtitleFile(file: File): Promise<{
  text: string;
  encodingInfo: SubtitleEncodingInfo;
}> {
  const buffer = await file.arrayBuffer();
  return decodeSubtitleBytes(new Uint8Array(buffer));
}

export function parseSubtitleTimestamp(raw: string): number | null {
  const clean = raw.trim().replace(',', '.');
  if (!clean) return null;
  const parts = clean.split(':');
  if (parts.length === 2) {
    const mins = Number(parts[0]);
    const secs = Number(parts[1]);
    if (Number.isFinite(mins) && Number.isFinite(secs) && mins >= 0 && secs >= 0) {
      return Number((mins * 60 + secs).toFixed(3));
    }
    return null;
  }
  if (parts.length === 3) {
    const hrs = Number(parts[0]);
    const mins = Number(parts[1]);
    const secs = Number(parts[2]);
    if (
      Number.isFinite(hrs) &&
      Number.isFinite(mins) &&
      Number.isFinite(secs) &&
      hrs >= 0 &&
      mins >= 0 &&
      secs >= 0
    ) {
      return Number((hrs * 3600 + mins * 60 + secs).toFixed(3));
    }
    return null;
  }
  return null;
}

export function formatSrtTimestamp(seconds: number): string {
  const safeMs = Math.max(0, Math.round((Number.isFinite(seconds) ? seconds : 0) * 1000));
  const hrs = Math.floor(safeMs / 3600000);
  const mins = Math.floor((safeMs % 3600000) / 60000);
  const secs = Math.floor((safeMs % 60000) / 1000);
  const ms = safeMs % 1000;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

export function formatVttTimestamp(seconds: number): string {
  const safeMs = Math.max(0, Math.round((Number.isFinite(seconds) ? seconds : 0) * 1000));
  const hrs = Math.floor(safeMs / 3600000);
  const mins = Math.floor((safeMs % 3600000) / 60000);
  const secs = Math.floor((safeMs % 60000) / 1000);
  const ms = safeMs % 1000;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function cleanParsedCueLines(lines: string[]): string {
  const cleanedLines = lines
    .map((line) =>
      line
        // Strip VTT ruby <rt>...</rt> annotations to avoid duplicating readings inline
        .replace(/<rt[^>]*>[\s\S]*?<\/rt>/gi, '')
        // Strip remaining HTML/VTT tags (<i>, <b>, <c>, <ruby>, <v ...>)
        .replace(/<[^>]+>/g, '')
        // Strip ASS override tags if present
        .replace(/\{\\[^}]+\}/g, '')
        .trim()
    )
    .filter(Boolean);

  if (cleanedLines.length === 0) return '';
  if (cleanedLines.length === 1) return cleanedLines[0];

  // Join CJK lines cleanly without inserting artificial spaces; keep spaces for Latin/Burmese
  let combined = cleanedLines[0];
  for (let i = 1; i < cleanedLines.length; i++) {
    const prev = combined;
    const next = cleanedLines[i];
    const prevLast = prev[prev.length - 1] ?? '';
    const nextFirst = next[0] ?? '';
    const isCjkBoundary =
      /[\u3040-\u30ff\u4e00-\u9faf\u3000-\u303f]/.test(prevLast) &&
      /[\u3040-\u30ff\u4e00-\u9faf\u3000-\u303f]/.test(nextFirst);
    combined += isCjkBoundary ? next : ` ${next}`;
  }
  return combined.replace(/[ \t]+/g, ' ').trim();
}

export function parseSubtitleDocument(
  content: string,
  fileName?: string
): {
  format: 'srt' | 'vtt';
  cues: RawSubtitleCue[];
  warnings: string[];
} {
  const normalized = content
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  const isVtt =
    /^\s*WEBVTT(?:\s|$)/i.test(normalized) ||
    Boolean(fileName && fileName.toLowerCase().endsWith('.vtt'));

  const blocks = normalized
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

  const cues: RawSubtitleCue[] = [];
  const warnings: string[] = [];

  for (let blockIdx = 0; blockIdx < blocks.length; blockIdx++) {
    const lines = blocks[blockIdx].split('\n').map((l) => l.trimEnd());
    if (lines.length === 0) continue;

    const firstUpper = lines[0].trim().toUpperCase();
    if (
      firstUpper.startsWith('WEBVTT') ||
      firstUpper.startsWith('NOTE') ||
      firstUpper.startsWith('STYLE') ||
      firstUpper.startsWith('REGION')
    ) {
      continue;
    }

    const timingIdx = lines.findIndex((l) => l.includes('-->'));
    if (timingIdx === -1) {
      continue;
    }

    const timingLine = lines[timingIdx];
    const arrowParts = timingLine.split('-->');
    if (arrowParts.length < 2) {
      warnings.push(`Skipped block ${blockIdx + 1}: malformed timestamp separator.`);
      continue;
    }

    const leftRaw = arrowParts[0].trim();
    const rightRaw = arrowParts[1].trim().split(/\s+/)[0] ?? '';

    const startTime = parseSubtitleTimestamp(leftRaw);
    const endTime = parseSubtitleTimestamp(rightRaw);

    if (startTime === null || endTime === null) {
      warnings.push(`Skipped block ${blockIdx + 1}: invalid timestamp "${timingLine.trim()}".`);
      continue;
    }

    const safeEnd = endTime > startTime ? endTime : Number((startTime + 0.5).toFixed(3));
    if (endTime <= startTime) {
      warnings.push(
        `Cue at ${formatVttTimestamp(startTime)} had end <= start; adjusted to +0.50s.`
      );
    }

    const text = cleanParsedCueLines(lines.slice(timingIdx + 1));
    if (!text) continue;

    cues.push({
      id: generateId('cue'),
      index: cues.length,
      startTime,
      endTime: safeEnd,
      text,
    });
  }

  // Sort chronologically while keeping deterministic order on ties
  cues.sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime);
  const reindexed = cues.map((cue, idx) => ({ ...cue, index: idx }));

  return {
    format: isVtt ? 'vtt' : 'srt',
    cues: reindexed,
    warnings,
  };
}

export interface MergeSubtitlesOptions {
  /** Tolerance gap in seconds when cues do not directly overlap (default: 0.45s). */
  toleranceSeconds?: number;
  /** Optional time shift (in seconds) applied to Burmese cues before alignment. */
  burmeseOffsetSeconds?: number;
}

export interface MergeSubtitlesResult {
  segments: SubtitleSegment[];
  unmatchedBurmese: UnmatchedSubtitleCue[];
  stats: {
    totalSegments: number;
    matchedCount: number;
    unmatchedJapaneseCount: number;
    unmatchedBurmeseCount: number;
  };
}

function normalizeTrackOrder(segments: SubtitleSegment[]): SubtitleSegment[] {
  return [...segments]
    .sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime)
    .map((seg, idx) => ({ ...seg, index: idx }));
}

/**
 * Smart Subtitle Merger:
 * - Matches Japanese and Burmese subtitle cues using timestamp overlap & containment.
 * - Handles multi-cue overlaps (e.g. 1 Japanese cue covering 2 Burmese cues or vice versa).
 * - Preserves original Japanese text untouched.
 * - NEVER silently discards unmatched Japanese or Burmese segments.
 */
export function mergeSubtitles(
  japaneseCues: RawSubtitleCue[],
  burmeseCues: RawSubtitleCue[],
  options: MergeSubtitlesOptions = {}
): MergeSubtitlesResult {
  const tolerance = Math.max(0, options.toleranceSeconds ?? 0.45);
  const mmOffset = options.burmeseOffsetSeconds ?? 0;

  const sortedJp = [...japaneseCues].sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime);
  const shiftedMm = [...burmeseCues]
    .map((cue) => ({
      ...cue,
      startTime: Number(Math.max(0, cue.startTime + mmOffset).toFixed(3)),
      endTime: Number(Math.max(0.05, cue.endTime + mmOffset).toFixed(3)),
    }))
    .sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime);

  // Case 1: Only Burmese subtitles uploaded
  if (sortedJp.length === 0 && shiftedMm.length > 0) {
    const segments: SubtitleSegment[] = shiftedMm.map((mm, idx) => ({
      id: generateId('seg'),
      index: idx,
      startTime: mm.startTime,
      endTime: mm.endTime,
      japanese: '',
      hiragana: '',
      burmese: mm.text,
      alignmentStatus: 'unmatched-mm',
      matchedBurmeseCueIds: [mm.id],
    }));

    return {
      segments,
      unmatchedBurmese: [],
      stats: {
        totalSegments: segments.length,
        matchedCount: 0,
        unmatchedJapaneseCount: 0,
        unmatchedBurmeseCount: segments.length,
      },
    };
  }

  // Case 2: Only Japanese subtitles uploaded
  if (shiftedMm.length === 0) {
    const segments: SubtitleSegment[] = sortedJp.map((jp, idx) => ({
      id: generateId('seg'),
      index: idx,
      startTime: jp.startTime,
      endTime: jp.endTime,
      japanese: jp.text,
      hiragana: '',
      burmese: '',
      alignmentStatus: 'unmatched-jp',
    }));

    return {
      segments,
      unmatchedBurmese: [],
      stats: {
        totalSegments: segments.length,
        matchedCount: 0,
        unmatchedJapaneseCount: segments.length,
        unmatchedBurmeseCount: 0,
      },
    };
  }

  // Case 3: Both Japanese and Burmese tracks exist -> timestamp overlap & multi-cue scoring
  const jpMatchedBurmese = new Map<string, RawSubtitleCue[]>();
  for (const jp of sortedJp) {
    jpMatchedBurmese.set(jp.id, []);
  }
  const usedMmIds = new Set<string>();

  // Pass 1: Assign every Burmese cue that overlaps any Japanese cue
  // - If a Burmese cue overlaps one Japanese cue meaningfully, link it.
  // - If one long Burmese cue covers multiple Japanese cues (>= 35% of each JP cue), share it across those covered JP cues so neither is left blank!
  for (const mm of shiftedMm) {
    const mmDur = Math.max(0.05, mm.endTime - mm.startTime);
    const candidates: { jp: RawSubtitleCue; overlap: number; mmRatio: number; jpRatio: number }[] = [];

    for (const jp of sortedJp) {
      const overlap = Math.max(0, Math.min(jp.endTime, mm.endTime) - Math.max(jp.startTime, mm.startTime));
      if (overlap <= 0) continue;
      const jpDur = Math.max(0.05, jp.endTime - jp.startTime);
      const mmRatio = overlap / mmDur;
      const jpRatio = overlap / jpDur;
      candidates.push({ jp, overlap, mmRatio, jpRatio });
    }

    if (candidates.length === 0) continue;

    candidates.sort((a, b) => b.overlap - a.overlap);
    const best = candidates[0];

    // Check if the Burmese cue meaningfully covers multiple shorter Japanese cues
    const multiTargets = candidates.filter((c) => c.jpRatio >= 0.38 || c.overlap >= 0.4);
    if (multiTargets.length > 1 && best.mmRatio < 0.72) {
      for (const target of multiTargets) {
        jpMatchedBurmese.get(target.jp.id)?.push(mm);
      }
      usedMmIds.add(mm.id);
    } else if (best.overlap >= 0.08 || best.mmRatio >= 0.25 || best.jpRatio >= 0.25) {
      jpMatchedBurmese.get(best.jp.id)?.push(mm);
      usedMmIds.add(mm.id);
    }
  }

  // Pass 2: For any Japanese cue still missing a Burmese match, check near-adjacent unmatched Burmese cues within tolerance
  if (tolerance > 0) {
    for (const jp of sortedJp) {
      const current = jpMatchedBurmese.get(jp.id) ?? [];
      if (current.length > 0) continue;

      const jpMid = (jp.startTime + jp.endTime) / 2;
      let bestNear: { mm: RawSubtitleCue; gap: number; midDiff: number } | null = null;

      for (const mm of shiftedMm) {
        if (usedMmIds.has(mm.id)) continue;
        const gap =
          mm.endTime < jp.startTime
            ? jp.startTime - mm.endTime
            : mm.startTime > jp.endTime
              ? mm.startTime - jp.endTime
              : 0;
        if (gap <= tolerance) {
          const midDiff = Math.abs(jpMid - (mm.startTime + mm.endTime) / 2);
          if (!bestNear || gap < bestNear.gap || (gap === bestNear.gap && midDiff < bestNear.midDiff)) {
            bestNear = { mm, gap, midDiff };
          }
        }
      }

      if (bestNear) {
        jpMatchedBurmese.get(jp.id)?.push(bestNear.mm);
        usedMmIds.add(bestNear.mm.id);
      }
    }
  }

  const segments: SubtitleSegment[] = sortedJp.map((jp, idx) => {
    const matched = (jpMatchedBurmese.get(jp.id) ?? []).sort(
      (a, b) => a.startTime - b.startTime || a.endTime - b.endTime
    );
    const burmeseText = matched
      .map((m) => m.text.trim())
      .filter(Boolean)
      .join(' ')
      .trim();

    return {
      id: generateId('seg'),
      index: idx,
      startTime: jp.startTime,
      endTime: jp.endTime,
      japanese: jp.text,
      hiragana: '',
      burmese: burmeseText,
      alignmentStatus: matched.length > 0 ? 'matched' : 'unmatched-jp',
      matchedBurmeseCueIds: matched.map((m) => m.id),
    };
  });

  const unmatchedBurmese: UnmatchedSubtitleCue[] = shiftedMm
    .filter((mm) => !usedMmIds.has(mm.id))
    .map((mm) => ({
      id: mm.id,
      source: 'burmese',
      startTime: mm.startTime,
      endTime: mm.endTime,
      text: mm.text,
    }));

  const matchedCount = segments.filter((s) => s.alignmentStatus === 'matched').length;
  const unmatchedJapaneseCount = segments.filter((s) => s.alignmentStatus === 'unmatched-jp').length;

  return {
    segments,
    unmatchedBurmese,
    stats: {
      totalSegments: segments.length,
      matchedCount,
      unmatchedJapaneseCount,
      unmatchedBurmeseCount: unmatchedBurmese.length,
    },
  };
}

/**
 * Manually attaches an unmatched Burmese cue to a target segment (append or replace)
 * without silently losing any subtitle text.
 */
export function assignUnmatchedBurmeseCue(
  segments: SubtitleSegment[],
  unmatchedBurmese: UnmatchedSubtitleCue[],
  cueId: string,
  targetSegmentId: string,
  mode: 'append' | 'replace' = 'append'
): { segments: SubtitleSegment[]; unmatchedBurmese: UnmatchedSubtitleCue[] } {
  const cue = unmatchedBurmese.find((c) => c.id === cueId);
  if (!cue) return { segments, unmatchedBurmese };

  const updatedSegments = segments.map((seg) => {
    if (seg.id !== targetSegmentId) return seg;
    const nextBurmese =
      mode === 'replace' || !seg.burmese.trim()
        ? cue.text.trim()
        : `${seg.burmese.trim()} ${cue.text.trim()}`;
    return {
      ...seg,
      burmese: nextBurmese,
      alignmentStatus: 'manual' as const,
      matchedBurmeseCueIds: [...(seg.matchedBurmeseCueIds ?? []), cue.id],
    };
  });

  return {
    segments: updatedSegments,
    unmatchedBurmese: unmatchedBurmese.filter((c) => c.id !== cueId),
  };
}

/**
 * Inserts an unmatched Burmese cue as its own standalone timeline segment so nothing is discarded.
 */
export function insertUnmatchedBurmeseAsSegment(
  segments: SubtitleSegment[],
  unmatchedBurmese: UnmatchedSubtitleCue[],
  cueId: string
): { segments: SubtitleSegment[]; unmatchedBurmese: UnmatchedSubtitleCue[] } {
  const cue = unmatchedBurmese.find((c) => c.id === cueId);
  if (!cue) return { segments, unmatchedBurmese };

  const created: SubtitleSegment = {
    id: generateId('seg'),
    index: segments.length,
    startTime: cue.startTime,
    endTime: cue.endTime,
    japanese: '',
    hiragana: '',
    burmese: cue.text.trim(),
    alignmentStatus: 'manual',
    matchedBurmeseCueIds: [cue.id],
  };

  return {
    segments: normalizeTrackOrder([...segments, created]),
    unmatchedBurmese: unmatchedBurmese.filter((c) => c.id !== cueId),
  };
}

export function createSubtitleSegment(afterSegment?: SubtitleSegment): SubtitleSegment {
  const start = afterSegment ? Number((afterSegment.endTime + 0.1).toFixed(3)) : 0;
  const end = Number((start + 2.5).toFixed(3));
  return {
    id: generateId('seg'),
    index: afterSegment ? afterSegment.index + 1 : 0,
    startTime: start,
    endTime: end,
    japanese: '',
    hiragana: '',
    burmese: '',
    alignmentStatus: 'manual',
  };
}

export function splitSubtitleSegment(
  segments: SubtitleSegment[],
  segmentId: string
): SubtitleSegment[] {
  const idx = segments.findIndex((s) => s.id === segmentId);
  if (idx === -1) return segments;

  const target = segments[idx];
  const duration = Math.max(0.2, target.endTime - target.startTime);
  const midTime = Number((target.startTime + duration / 2).toFixed(3));

  const splitPair = (text: string): [string, string] => {
    const clean = text.trim();
    if (!clean) return ['', ''];
    const punctMatch = clean.match(/^(.+?[。！？!?、])(.*)$/s);
    if (punctMatch && punctMatch[2].trim()) {
      return [punctMatch[1].trim(), punctMatch[2].trim()];
    }
    const words = clean.split(/\s+/);
    if (words.length >= 2) {
      const half = Math.ceil(words.length / 2);
      return [words.slice(0, half).join(' '), words.slice(half).join(' ')];
    }
    if (clean.length >= 4) {
      const halfChars = Math.ceil(clean.length / 2);
      return [clean.slice(0, halfChars), clean.slice(halfChars)];
    }
    return [clean, ''];
  };

  const [jpA, jpB] = splitPair(target.japanese);
  const [hiraA, hiraB] = splitPair(target.hiragana);
  const [mmA, mmB] = splitPair(target.burmese);

  const first: SubtitleSegment = {
    ...target,
    endTime: midTime,
    japanese: jpA,
    hiragana: hiraA,
    burmese: mmA,
    alignmentStatus: 'manual',
    tokens: undefined,
  };

  const second: SubtitleSegment = {
    id: generateId('seg'),
    index: idx + 1,
    startTime: midTime,
    endTime: Number(Math.max(midTime + 0.1, target.endTime).toFixed(3)),
    japanese: jpB,
    hiragana: hiraB,
    burmese: mmB,
    alignmentStatus: 'manual',
  };

  const next = [...segments];
  next.splice(idx, 1, first, second);
  return next.map((seg, i) => ({ ...seg, index: i }));
}

export function mergeAdjacentSubtitleSegments(
  segments: SubtitleSegment[],
  firstSegmentId: string
): SubtitleSegment[] {
  const idx = segments.findIndex((s) => s.id === firstSegmentId);
  if (idx === -1 || idx >= segments.length - 1) return segments;

  const first = segments[idx];
  const second = segments[idx + 1];

  const joinJapanese = (a: string, b: string) => {
    const cleanA = a.trim();
    const cleanB = b.trim();
    if (!cleanA) return cleanB;
    if (!cleanB) return cleanA;
    return `${cleanA}${cleanB}`;
  };

  const joinSpaced = (a: string, b: string) => {
    const cleanA = a.trim();
    const cleanB = b.trim();
    if (!cleanA) return cleanB;
    if (!cleanB) return cleanA;
    return `${cleanA} ${cleanB}`;
  };

  const merged: SubtitleSegment = {
    ...first,
    startTime: Math.min(first.startTime, second.startTime),
    endTime: Math.max(first.endTime, second.endTime),
    japanese: joinJapanese(first.japanese, second.japanese),
    hiragana: joinJapanese(first.hiragana, second.hiragana),
    burmese: joinSpaced(first.burmese, second.burmese),
    alignmentStatus: 'manual',
    matchedBurmeseCueIds: [
      ...(first.matchedBurmeseCueIds ?? []),
      ...(second.matchedBurmeseCueIds ?? []),
    ],
    tokens: undefined,
  };

  const next = [...segments];
  next.splice(idx, 2, merged);
  return next.map((seg, i) => ({ ...seg, index: i }));
}

export function reorderSubtitleSegment(
  segments: SubtitleSegment[],
  segmentId: string,
  direction: 'up' | 'down'
): SubtitleSegment[] {
  const idx = segments.findIndex((s) => s.id === segmentId);
  if (idx === -1) return segments;

  const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (targetIdx < 0 || targetIdx >= segments.length) return segments;

  const next = [...segments];
  const [moved] = next.splice(idx, 1);
  next.splice(targetIdx, 0, moved);
  return next.map((seg, i) => ({ ...seg, index: i }));
}

export function shiftAllSegmentTimestamps(
  segments: SubtitleSegment[],
  offsetSeconds: number
): SubtitleSegment[] {
  if (!Number.isFinite(offsetSeconds) || offsetSeconds === 0) return segments;
  return segments.map((seg) => {
    const duration = Math.max(0.1, seg.endTime - seg.startTime);
    const startTime = Number(Math.max(0, seg.startTime + offsetSeconds).toFixed(3));
    const endTime = Number(Math.max(startTime + duration, seg.endTime + offsetSeconds).toFixed(3));
    return {
      ...seg,
      startTime,
      endTime,
    };
  });
}

function buildCueLinesForExport(
  segment: SubtitleSegment,
  format: SubtitleExportFormat
): string[] {
  const jp = segment.japanese.trim();
  const hira = segment.hiragana.trim();
  const mm = segment.burmese.trim();

  switch (format) {
    case 'japanese.srt':
      return jp ? [jp] : [];
    case 'hiragana.srt':
      return hira ? [hira] : [];
    case 'burmese.srt':
      return mm ? [mm] : [];
    case 'bilingual.srt':
    case 'japanese-burmese.vtt':
      return [jp, mm].filter(Boolean);
    case 'trilingual.srt':
    case 'japanese-hiragana-burmese.vtt':
      return [jp, hira, mm].filter(Boolean);
  }
}

export function exportSubtitleFormat(
  segments: SubtitleSegment[],
  format: SubtitleExportFormat
): string {
  const isVtt = format.endsWith('.vtt');
  const sorted = [...segments].sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime);

  const blocks: string[] = [];
  let cueCounter = 1;

  for (const seg of sorted) {
    const lines = buildCueLinesForExport(seg, format);
    if (lines.length === 0) continue;

    const safeStart = Math.max(0, seg.startTime);
    const safeEnd = Math.max(safeStart + 0.1, seg.endTime);
    const tsLine = isVtt
      ? `${formatVttTimestamp(safeStart)} --> ${formatVttTimestamp(safeEnd)}`
      : `${formatSrtTimestamp(safeStart)} --> ${formatSrtTimestamp(safeEnd)}`;

    if (isVtt) {
      blocks.push(`${tsLine}\n${lines.join('\n')}`);
    } else {
      blocks.push(`${cueCounter}\n${tsLine}\n${lines.join('\n')}`);
      cueCounter++;
    }
  }

  if (isVtt) {
    return `WEBVTT\n\n${blocks.join('\n\n')}${blocks.length > 0 ? '\n' : ''}`;
  }
  return `${blocks.join('\n\n')}${blocks.length > 0 ? '\n' : ''}`;
}

export function getExportFileName(format: SubtitleExportFormat): string {
  return (
    SUBTITLE_EXPORT_OPTIONS.find((opt) => opt.format === format)?.fileName ?? 'Subtitles.srt'
  );
}

export const SAMPLE_JAPANESE_SRT = `1
00:00:01,000 --> 00:00:04,200
今日は学校へ行きます。

2
00:00:04,500 --> 00:00:08,100
朝ごはんを食べて、コーヒーを飲みました。

3
00:00:08,500 --> 00:00:12,400
東京駅で友達と待ち合わせをします。

4
00:00:12,800 --> 00:00:16,500
午後は図書館で日本語能力試験の勉強をする予定です。
`;

export const SAMPLE_BURMESE_SRT = `1
00:00:01,100 --> 00:00:04,100
ဒီနေ့ ကျောင်းကို သွားမယ်။

2
00:00:04,600 --> 00:00:06,400
မနက်စာ စားပြီး

3
00:00:06,450 --> 00:00:08,000
ကော်ဖီ သောက်ခဲ့တယ်။

4
00:00:08,600 --> 00:00:12,300
တိုကျိုဘူတာမှာ သူငယ်ချင်းနဲ့ တွေ့ဆုံဖို့ ချိန်းထားတယ်။

5
00:00:12,900 --> 00:00:16,400
မွန်းလွဲပိုင်းမှာ စာကြည့်တိုက်မှာ JLPT စာမေးပွဲအတွက် စာလေ့လာဖို့ အစီအစဉ် ရှိတယ်။

6
00:00:17,200 --> 00:00:19,800
အားလုံးပဲ အတူတူ ကြိုးစားကြရအောင်။
`;
