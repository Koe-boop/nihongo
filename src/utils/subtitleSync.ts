import { TranscriptSentence } from '../types';

export interface ActiveSubtitleMatch {
  activeSentenceId: string | null;
  hasTimedSubtitles: boolean;
}

/**
 * Resolves the currently active subtitle sentence from actual playback time.
 * - Handles overlapping timestamps safely (prefers the latest-starting active cue,
 *   then shortest duration, then array order).
 * - Never fabricates matches when timestamps are unavailable.
 * - Preserves the most recently started sentence during brief gaps between cues,
 *   while returning null before the first timed cue starts.
 */
export function findActiveSubtitleSentence(
  sentences: readonly TranscriptSentence[],
  currentTime: number,
  _timestampsAvailable?: boolean
): ActiveSubtitleMatch {
  if (!sentences || sentences.length === 0) {
    return { activeSentenceId: null, hasTimedSubtitles: false };
  }

  const safeTime = Number.isFinite(currentTime) && currentTime >= 0 ? currentTime : 0;
  let hasTimedSubtitles = false;
  let earliestStart = Infinity;
  let active: { id: string; start: number; end: number; index: number } | null = null;
  let mostRecent: { id: string; start: number; index: number } | null = null;

  // A single pass replaces the per-update temporary arrays and sorts while
  // preserving latest-start, shortest-overlap, then input-order tie breaking.
  for (let index = 0; index < sentences.length; index += 1) {
    const sentence = sentences[index];
    const start = sentence.startTime;
    const end = sentence.endTime;
    if (typeof start !== 'number' || !Number.isFinite(start) || start < 0 ||
        typeof end !== 'number' || !Number.isFinite(end) || end <= start) continue;
    hasTimedSubtitles = true;
    earliestStart = Math.min(earliestStart, start);
    if (start <= safeTime && (!mostRecent || start > mostRecent.start || (start === mostRecent.start && index > mostRecent.index))) {
      mostRecent = { id: sentence.id, start, index };
    }
    if (safeTime >= start && safeTime < end &&
        (!active || start > active.start || (start === active.start && (end - start < active.end - active.start || (end - start === active.end - active.start && index < active.index))))) {
      active = { id: sentence.id, start, end, index };
    }
  }

  if (!hasTimedSubtitles) return { activeSentenceId: null, hasTimedSubtitles: false };
  if (active) return { activeSentenceId: active.id, hasTimedSubtitles: true };
  if (safeTime < earliestStart) return { activeSentenceId: null, hasTimedSubtitles: true };
  return { activeSentenceId: mostRecent?.id ?? null, hasTimedSubtitles: true };
}

/**
 * Computes the clamped scrollTop inside a dedicated scroll container so the target
 * sentence sits near the vertical center without ever scrolling the outer document.
 */
export function computeCenteredScrollTop(params: {
  containerScrollTop: number;
  containerClientHeight: number;
  containerScrollHeight: number;
  containerRectTop: number;
  elementRectTop: number;
  elementHeight: number;
}): number {
  const {
    containerScrollTop,
    containerClientHeight,
    containerScrollHeight,
    containerRectTop,
    elementRectTop,
    elementHeight,
  } = params;

  const offsetTopInContainer = elementRectTop - containerRectTop + containerScrollTop;
  const targetScrollTop =
    offsetTopInContainer - containerClientHeight / 2 + elementHeight / 2;
  const maxScrollTop = Math.max(0, containerScrollHeight - containerClientHeight);
  return Math.max(0, Math.min(maxScrollTop, targetScrollTop));
}

/**
 * Measures how far (in px) an element's vertical center is from its scroll container's center.
 */
export function getDistanceFromContainerCenter(params: {
  containerClientHeight: number;
  containerRectTop: number;
  elementRectTop: number;
  elementHeight: number;
}): number {
  const containerCenterY = params.containerRectTop + params.containerClientHeight / 2;
  const elementCenterY = params.elementRectTop + params.elementHeight / 2;
  return Math.abs(elementCenterY - containerCenterY);
}
