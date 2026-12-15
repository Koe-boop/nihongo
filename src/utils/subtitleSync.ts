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
  timestampsAvailable?: boolean
): ActiveSubtitleMatch {
  if (!sentences || sentences.length === 0 || timestampsAvailable === false) {
    return { activeSentenceId: null, hasTimedSubtitles: false };
  }

  const timed = sentences
    .map((sentence, idx) => ({ sentence, idx }))
    .filter(
      ({ sentence }) =>
        typeof sentence.startTime === 'number' &&
        Number.isFinite(sentence.startTime) &&
        sentence.startTime >= 0
    );

  if (timed.length === 0) {
    return { activeSentenceId: null, hasTimedSubtitles: false };
  }

  const safeTime = Number.isFinite(currentTime) && currentTime >= 0 ? currentTime : 0;

  // Find all cues currently spanning safeTime (supports overlapping cues)
  const activeMatches = timed.filter(({ sentence }) => {
    const start = sentence.startTime as number;
    const rawEnd = sentence.endTime;
    const end =
      typeof rawEnd === 'number' && Number.isFinite(rawEnd) && rawEnd > start
        ? rawEnd
        : start + 0.5;
    return safeTime >= start && safeTime < end;
  });

  if (activeMatches.length > 0) {
    activeMatches.sort((a, b) => {
      const aStart = a.sentence.startTime as number;
      const bStart = b.sentence.startTime as number;
      if (bStart !== aStart) return bStart - aStart; // Latest start wins

      const aEnd =
        typeof a.sentence.endTime === 'number' && a.sentence.endTime > aStart
          ? a.sentence.endTime
          : aStart + 0.5;
      const bEnd =
        typeof b.sentence.endTime === 'number' && b.sentence.endTime > bStart
          ? b.sentence.endTime
          : bStart + 0.5;
      const aDur = aEnd - aStart;
      const bDur = bEnd - bStart;
      if (aDur !== bDur) return aDur - bDur; // Tightest span wins on tied start

      return a.idx - b.idx;
    });

    return {
      activeSentenceId: activeMatches[0].sentence.id,
      hasTimedSubtitles: true,
    };
  }

  // Determine earliest start time safely even if cues are slightly out of order
  let earliestStart = Infinity;
  for (const { sentence } of timed) {
    const s = sentence.startTime as number;
    if (s < earliestStart) earliestStart = s;
  }

  if (safeTime < earliestStart) {
    return { activeSentenceId: null, hasTimedSubtitles: true };
  }

  // Brief gap between sentences: keep the most recently started sentence active
  const passed = timed
    .filter(({ sentence }) => (sentence.startTime as number) <= safeTime)
    .sort((a, b) => {
      const aStart = a.sentence.startTime as number;
      const bStart = b.sentence.startTime as number;
      if (bStart !== aStart) return bStart - aStart;
      return b.idx - a.idx;
    });

  return {
    activeSentenceId: passed.length > 0 ? passed[0].sentence.id : null,
    hasTimedSubtitles: true,
  };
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
