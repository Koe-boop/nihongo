import {
  BookmarkPlus,
  FileText,
  LocateFixed,
  Play,
  Volume2,
} from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { isSpeechSynthesisAvailable, speakJapaneseText } from '../../services/audioEngine';
import { TranscriptSentence } from '../../types';
import { formatTranscriptTimeRange } from '../../utils/subtitleParser';
import {
  computeCenteredScrollTop,
  getDistanceFromContainerCenter,
} from '../../utils/subtitleSync';

export function renderSynchronizedJapanese(
  sentence: TranscriptSentence,
  isActive: boolean,
  currentTime: number,
) {
  const text = sentence.japanese;
  const chunks = text.match(/[\u30A0-\u30FF\u4E00-\u9FFF]+|[^\u30A0-\u30FF\u4E00-\u9FFF]+/g) ?? [text];
  const highlightable = chunks
    .map((chunk, index) => ({ chunk, index }))
    .filter(({ chunk }) => /[\u30A0-\u30FF\u4E00-\u9FFF]/.test(chunk));

  let activeChunkIndex = -1;
  if (isActive && highlightable.length > 0 &&
      typeof sentence.startTime === 'number' && Number.isFinite(sentence.startTime) &&
      typeof sentence.endTime === 'number' && Number.isFinite(sentence.endTime) && sentence.endTime > sentence.startTime) {
    const start = sentence.startTime;
    const end = sentence.endTime;
    const progress = end > start ? Math.max(0, Math.min(1, (currentTime - start) / (end - start))) : 0;
    activeChunkIndex = highlightable[Math.min(highlightable.length - 1, Math.floor(progress * highlightable.length))].index;
  }

  return chunks.map((chunk, index) =>
    /[\u30A0-\u30FF\u4E00-\u9FFF]/.test(chunk) ? (
      <span
        key={`${sentence.id}-${index}`}
        className={index === activeChunkIndex ? 'rounded-md bg-sky-400/35 text-sky-950 dark:text-sky-100 px-0.5' : undefined}
      >
        {chunk}
      </span>
    ) : (
      <React.Fragment key={`${sentence.id}-${index}`}>{chunk}</React.Fragment>
    ),
  );
}

interface LyricsSentenceRowProps {
  sentence: TranscriptSentence;
  isActive: boolean;
  currentTime: number;
  showJapanese: boolean;
  showHiragana: boolean;
  showRomaji: boolean;
  showBurmese: boolean;
  playbackRate: number;
  registerRef: (id: string, el: HTMLDivElement | null) => void;
  onSelect: (sentence: TranscriptSentence) => void;
  onSaveVocab: (sentence: TranscriptSentence) => void;
}

const LyricsSentenceRow = React.memo(function LyricsSentenceRow({
  sentence,
  isActive,
  currentTime,
  showJapanese,
  showHiragana,
  showRomaji,
  showBurmese,
  playbackRate,
  registerRef,
  onSelect,
  onSaveVocab,
}: LyricsSentenceRowProps) {
  const hasTiming = typeof sentence.startTime === 'number' && Number.isFinite(sentence.startTime) &&
    typeof sentence.endTime === 'number' && Number.isFinite(sentence.endTime) && sentence.endTime > sentence.startTime;
  const ttsAvailable = isSpeechSynthesisAvailable();

  return (
    <div
      ref={(el) => registerRef(sentence.id, el)}
      role="button"
      tabIndex={0}
      data-sentence-id={sentence.id}
      data-active={isActive ? 'true' : 'false'}
      onClick={() => onSelect(sentence)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(sentence);
        }
      }}
      className={`cursor-pointer rounded-2xl border p-3.5 sm:p-4 transition-colors duration-150 ${
        isActive
          ? 'bg-[#2563EB]/10 dark:bg-[#3B82F6]/20 border-[#2563EB] dark:border-[#38BDF8] shadow-sm ring-1 ring-[#2563EB]/25 dark:ring-[#38BDF8]/30'
          : 'bg-[#F8FAFC]/80 dark:bg-slate-900/50 border-slate-200/80 dark:border-slate-800/90 hover:border-[#2563EB]/40 hover:bg-white dark:hover:bg-slate-900'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
        <div className="flex items-center gap-2 min-w-0">
          {isActive && (
            <span className="inline-block w-2 h-2 rounded-full bg-[#2563EB] dark:bg-[#38BDF8] shrink-0" />
          )}
          <span className="text-xs font-mono-tabular text-[#64748B] dark:text-slate-400">
            {sentence.sentenceId} ·{' '}
            {hasTiming
              ? formatTranscriptTimeRange(sentence.startTime!, sentence.endTime!)
              : 'Timestamp unavailable'}
            {typeof sentence.confidence === 'number'
              ? ` · ${Math.round(sentence.confidence * 100)}% conf`
              : ''}
          </span>
        </div>

        <div
          className="flex items-center gap-1.5"
          onClick={(e) => e.stopPropagation()}
        >
          {hasTiming && (
            <button
              type="button"
              onClick={() => onSelect(sentence)}
              className="min-h-[32px] px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-medium text-[#172033] dark:text-slate-200 inline-flex items-center gap-1"
            >
              <Play className="w-3 h-3 fill-current text-[#2563EB] dark:text-[#38BDF8]" />
              <span>Replay</span>
            </button>
          )}

          {ttsAvailable && (
            <button
              type="button"
              onClick={() => speakJapaneseText(sentence.japanese, playbackRate)}
              className="min-h-[32px] px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-medium text-[#172033] dark:text-slate-200 inline-flex items-center gap-1"
            >
              <Volume2 className="w-3.5 h-3.5 text-[#2563EB] dark:text-[#38BDF8]" />
              <span>TTS</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => onSaveVocab(sentence)}
            className="min-h-[32px] px-2.5 py-1 rounded-lg bg-[#2563EB]/10 dark:bg-[#3B82F6]/15 hover:bg-[#2563EB]/20 text-xs font-semibold text-[#2563EB] dark:text-[#60A5FA] inline-flex items-center gap-1"
          >
            <BookmarkPlus className="w-3.5 h-3.5" />
            <span>Save Word</span>
          </button>
        </div>
      </div>

      <div className="space-y-2.5">
        {showJapanese && sentence.japanese && (
          <p className="font-jp text-base sm:text-[17px] font-semibold text-[#172033] dark:text-slate-100 leading-relaxed">
            {renderSynchronizedJapanese(sentence, isActive, currentTime)}
          </p>
        )}
        {showJapanese && !sentence.japanese && sentence.english && (
          <p className="text-base sm:text-[17px] font-semibold text-[#172033] dark:text-slate-100 leading-relaxed break-words">
            {sentence.english}
          </p>
        )}
        {showHiragana && sentence.hiragana && (
          <p className="font-jp text-sm sm:text-[15px] text-sky-600 dark:text-sky-300 leading-relaxed">
            {sentence.hiragana}
          </p>
        )}
        {showBurmese && sentence.burmese && (
          <p className="font-mm text-sm sm:text-[15px] text-slate-700 dark:text-slate-200 leading-relaxed break-words">
            {sentence.burmese}
          </p>
        )}
      </div>
    </div>
  );
});

export interface LyricsPanelProps {
  transcriptId: string | null;
  sentences: TranscriptSentence[];
  currentTime: number;
  highlightedSentenceId: string | null;
  activeTimeSentenceId: string | null;
  hasTimedSubtitles: boolean;
  timestampsAvailable?: boolean;
  hasTranscript: boolean;
  showJapanese: boolean;
  showHiragana: boolean;
  showRomaji: boolean;
  showBurmese: boolean;
  onToggleJapanese: () => void;
  onToggleHiragana: () => void;
  onToggleRomaji: () => void;
  onToggleBurmese: () => void;
  autoScrollEnabled: boolean;
  onToggleAutoScroll: () => void;
  playbackRate: number;
  onSentenceClick: (sentence: TranscriptSentence) => void;
  onUploadSubtitle: () => void;
  onSaveVocab: (sentence: TranscriptSentence) => void;
  emptyStateContent?: React.ReactNode;
}

export const LyricsPanel = React.memo(function LyricsPanel({
  transcriptId,
  sentences,
  currentTime,
  highlightedSentenceId,
  activeTimeSentenceId,
  hasTimedSubtitles,
  timestampsAvailable,
  hasTranscript,
  showJapanese,
  showHiragana,
  showRomaji,
  showBurmese,
  onToggleJapanese,
  onToggleHiragana,
  onToggleRomaji,
  onToggleBurmese,
  autoScrollEnabled,
  onToggleAutoScroll,
  playbackRate,
  onSentenceClick,
  onUploadSubtitle,
  onSaveVocab,
  emptyStateContent,
}: LyricsPanelProps) {
  const lyricsContainerRef = useRef<HTMLDivElement | null>(null);
  const sentenceRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const lastCenteredIdRef = useRef<string | null>(null);
  const programmaticScrollUntilRef = useRef<number>(0);
  const scrolledAwayDuringManualRef = useRef<boolean>(false);

  const [isManualScrollPaused, setIsManualScrollPaused] = useState(false);

  const registerSentenceRef = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) {
      sentenceRefs.current[id] = el;
    } else {
      delete sentenceRefs.current[id];
    }
  }, []);

  // Scroll ONLY inside lyricsContainerRef so the video player and outer page remain stationary
  const scrollSentenceToCenter = useCallback(
    (sentenceId: string, behavior: ScrollBehavior = 'smooth') => {
      const container = lyricsContainerRef.current;
      const el = sentenceRefs.current[sentenceId];
      if (!container || !el) return;

      const containerRect = container.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      if (containerRect.height <= 0) return;

      const isTallSentence = el.clientHeight > Math.max(120, container.clientHeight - 24);
      const offsetTopInContainer = elRect.top - containerRect.top + container.scrollTop;
      const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
      const targetTop = isTallSentence
        ? Math.max(0, Math.min(maxScrollTop, offsetTopInContainer - 8))
        : computeCenteredScrollTop({
            containerScrollTop: container.scrollTop,
            containerClientHeight: container.clientHeight,
            containerScrollHeight: container.scrollHeight,
            containerRectTop: containerRect.top,
            elementRectTop: elRect.top,
            elementHeight: el.clientHeight,
          });

      programmaticScrollUntilRef.current = Date.now() + (behavior === 'smooth' ? 750 : 120);
      container.scrollTo({
        top: targetTop,
        behavior,
      });
    },
    []
  );

  // Reset scroll pause state whenever the active transcript changes (new video or SRT/VTT import)
  useEffect(() => {
    setIsManualScrollPaused(false);
    scrolledAwayDuringManualRef.current = false;
    lastCenteredIdRef.current = null;
    const container = lyricsContainerRef.current;
    if (container && !activeTimeSentenceId) {
      programmaticScrollUntilRef.current = Date.now() + 120;
      container.scrollTo({ top: 0, behavior: 'auto' });
    }
  }, [transcriptId]);

  // Synchronize container scroll when activeTimeSentenceId changes (playback OR seek forward/backward)
  useEffect(() => {
    if (!hasTimedSubtitles || !autoScrollEnabled || isManualScrollPaused) return;

    if (!activeTimeSentenceId) {
      // If user sought back before the first timed sentence after previously scrolling down, reset cleanly to top
      if (lastCenteredIdRef.current !== null && lyricsContainerRef.current) {
        lastCenteredIdRef.current = null;
        programmaticScrollUntilRef.current = Date.now() + 500;
        lyricsContainerRef.current.scrollTo({ top: 0, behavior: 'smooth' });
      }
      return;
    }

    if (lastCenteredIdRef.current === activeTimeSentenceId) return;
    lastCenteredIdRef.current = activeTimeSentenceId;
    scrolledAwayDuringManualRef.current = false;
    scrollSentenceToCenter(activeTimeSentenceId, 'smooth');
  }, [
    activeTimeSentenceId,
    autoScrollEnabled,
    hasTimedSubtitles,
    isManualScrollPaused,
    scrollSentenceToCenter,
  ]);

  const handleResumeAutoScroll = useCallback(() => {
    setIsManualScrollPaused(false);
    scrolledAwayDuringManualRef.current = false;
    if (!autoScrollEnabled) {
      onToggleAutoScroll();
    }
    const targetId = activeTimeSentenceId ?? highlightedSentenceId;
    if (targetId && hasTimedSubtitles) {
      lastCenteredIdRef.current = targetId;
      scrollSentenceToCenter(targetId, 'smooth');
    }
  }, [
    activeTimeSentenceId,
    autoScrollEnabled,
    hasTimedSubtitles,
    highlightedSentenceId,
    onToggleAutoScroll,
    scrollSentenceToCenter,
  ]);

  const handleToggleAutoScrollClick = useCallback(() => {
    if (!autoScrollEnabled) {
      // Turning ON: resume immediately and center active sentence
      setIsManualScrollPaused(false);
      scrolledAwayDuringManualRef.current = false;
      onToggleAutoScroll();
      const targetId = activeTimeSentenceId ?? highlightedSentenceId;
      if (targetId && hasTimedSubtitles) {
        lastCenteredIdRef.current = targetId;
        window.requestAnimationFrame(() => {
          scrollSentenceToCenter(targetId, 'smooth');
        });
      }
      return;
    }

    if (isManualScrollPaused) {
      // Clicking while paused resumes sync cleanly without disabling the preference
      handleResumeAutoScroll();
      return;
    }

    // Turning OFF
    onToggleAutoScroll();
  }, [
    activeTimeSentenceId,
    autoScrollEnabled,
    handleResumeAutoScroll,
    hasTimedSubtitles,
    highlightedSentenceId,
    isManualScrollPaused,
    onToggleAutoScroll,
    scrollSentenceToCenter,
  ]);

  const pauseForManualIntent = useCallback(() => {
    programmaticScrollUntilRef.current = 0;
    if (autoScrollEnabled && hasTimedSubtitles) {
      setIsManualScrollPaused(true);
    }
  }, [autoScrollEnabled, hasTimedSubtitles]);

  const handleContainerScroll = useCallback(() => {
    const container = lyricsContainerRef.current;
    if (!container) return;

    // Ignore scroll events triggered by our own container.scrollTo
    if (Date.now() < programmaticScrollUntilRef.current) {
      return;
    }

    if (isManualScrollPaused && autoScrollEnabled && hasTimedSubtitles && activeTimeSentenceId) {
      const activeEl = sentenceRefs.current[activeTimeSentenceId];
      if (!activeEl) return;
      const containerRect = container.getBoundingClientRect();
      const elRect = activeEl.getBoundingClientRect();
      const distance = getDistanceFromContainerCenter({
        containerClientHeight: container.clientHeight,
        containerRectTop: containerRect.top,
        elementRectTop: elRect.top,
        elementHeight: activeEl.clientHeight,
      });

      const awayThreshold = Math.max(84, container.clientHeight * 0.24);
      if (distance > awayThreshold) {
        scrolledAwayDuringManualRef.current = true;
      } else if (scrolledAwayDuringManualRef.current && distance <= 44) {
        // User manually scrolled back to the active sentence -> resume auto-scroll
        setIsManualScrollPaused(false);
        scrolledAwayDuringManualRef.current = false;
        lastCenteredIdRef.current = activeTimeSentenceId;
      }
    }
  }, [activeTimeSentenceId, autoScrollEnabled, hasTimedSubtitles, isManualScrollPaused]);

  const handleSentenceSelect = useCallback(
    (sentence: TranscriptSentence) => {
      onSentenceClick(sentence);
      setIsManualScrollPaused(false);
      scrolledAwayDuringManualRef.current = false;
      if (autoScrollEnabled && hasTimedSubtitles) {
        lastCenteredIdRef.current = sentence.id;
        window.requestAnimationFrame(() => {
          scrollSentenceToCenter(sentence.id, 'smooth');
        });
      }
    },
    [autoScrollEnabled, hasTimedSubtitles, onSentenceClick, scrollSentenceToCenter]
  );

  return (
    <section
      aria-label="Synchronized lyrics and transcript"
      className="flex-1 min-h-0 flex flex-col rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 shadow-sm overflow-hidden"
    >
      {/* Fixed Lyrics Controls Header */}
      <div className="shrink-0 px-3 py-2 sm:px-4 sm:py-2.5 border-b border-slate-100 dark:border-slate-800/80 flex flex-col lg:flex-row lg:flex-wrap lg:items-center lg:justify-between gap-1.5 sm:gap-2 bg-white/95 dark:bg-[#0F172A]/95">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <h2 className="text-sm sm:text-base font-bold tracking-tight text-[#172033] dark:text-slate-100 truncate">
              Transcript
            </h2>
            {hasTranscript && (
              <span className="text-[11px] font-mono-tabular px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-[#64748B] dark:text-slate-400 shrink-0">
                {sentences.length} lines
              </span>
            )}
          </div>
          <p className="hidden md:block text-xs text-[#64748B] dark:text-slate-400">
            Click any sentence to seek · Scrolls independently
          </p>
        </div>

        <div className="flex items-center gap-1.5 overflow-x-auto lg:overflow-visible lg:flex-wrap pb-0.5 lg:pb-0">
          {hasTranscript && (
            <>
              <button
                type="button"
                onClick={handleToggleAutoScrollClick}
                aria-pressed={autoScrollEnabled && !isManualScrollPaused}
                title={
                  autoScrollEnabled
                    ? isManualScrollPaused
                      ? 'Manual scroll active — click to resume auto-scroll'
                      : 'Auto-scroll follows playback — click to turn off'
                    : 'Auto-scroll is off — click to turn on'
                }
                className={`min-h-[30px] sm:min-h-[32px] inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] sm:text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                  !autoScrollEnabled
                    ? 'bg-slate-100 dark:bg-slate-800 text-[#64748B] dark:text-slate-400'
                    : isManualScrollPaused
                      ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200 border border-amber-300 dark:border-amber-800'
                      : 'bg-sky-50 dark:bg-sky-950/50 text-[#2563EB] dark:text-[#38BDF8] border border-[#2563EB]/30 dark:border-[#38BDF8]/30'
                }`}
              >
                <LocateFixed className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {!autoScrollEnabled
                    ? 'Auto Scroll: OFF'
                    : isManualScrollPaused
                      ? 'Resume Auto Scroll'
                      : 'Auto Scroll: ON'}
                </span>
              </button>
            </>
          )}

          <button
            type="button"
            onClick={onUploadSubtitle}
            className="min-h-[30px] sm:min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-[11px] sm:text-xs font-medium text-[#172033] dark:text-slate-200 whitespace-nowrap shrink-0"
          >
            <FileText className="w-3.5 h-3.5 text-[#2563EB] dark:text-[#38BDF8]" />
            <span>.SRT / .VTT / .TXT</span>
          </button>
        </div>
      </div>

      {/* Timestamps unavailable notice */}
      {hasTranscript && timestampsAvailable === false && (
        <div className="shrink-0 mx-3.5 mt-2 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900 dark:text-amber-200">
          <span>
            This transcript has no timestamps (e.g., plain .TXT). Upload an .SRT or .VTT file for synced auto-scrolling.
          </span>
          <button
            type="button"
            onClick={onUploadSubtitle}
            className="min-h-[28px] px-2.5 py-1 rounded-lg bg-amber-600 text-white font-semibold whitespace-nowrap"
          >
            Upload .SRT / .VTT
          </button>
        </div>
      )}

      {/* Independent Scrollable Lyrics Container (ONLY this container scrolls) */}
      <div
        ref={lyricsContainerRef}
        data-testid="lyrics-scroll-container"
        onScroll={handleContainerScroll}
        onWheel={(e) => {
          e.stopPropagation();
          pauseForManualIntent();
        }}
        onTouchMove={(e) => {
          e.stopPropagation();
          pauseForManualIntent();
        }}
        onPointerDown={(e) => {
          const el = lyricsContainerRef.current;
          if (!el) return;
          // Detect click/drag directly on scrollbar gutter
          if (e.clientX >= el.getBoundingClientRect().left + el.clientWidth) {
            pauseForManualIntent();
          }
        }}
        onKeyDown={(e) => {
          if (
            e.key === 'ArrowUp' ||
            e.key === 'ArrowDown' ||
            e.key === 'PageUp' ||
            e.key === 'PageDown' ||
            e.key === 'Home' ||
            e.key === 'End'
          ) {
            pauseForManualIntent();
          }
        }}
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain touch-pan-y p-3 sm:p-4 space-y-2.5"
      >
        {!hasTranscript ? (
          <div className="py-2">{emptyStateContent}</div>
        ) : (
          sentences.map((sentence) => (
            <LyricsSentenceRow
              key={sentence.id}
              sentence={sentence}
              isActive={highlightedSentenceId === sentence.id}
              // Only the active row uses playback time for character highlighting.
              currentTime={highlightedSentenceId === sentence.id ? currentTime : 0}
              showJapanese={showJapanese}
              showHiragana={showHiragana}
              showRomaji={showRomaji}
              showBurmese={showBurmese}
              playbackRate={playbackRate}
              registerRef={registerSentenceRef}
              onSelect={handleSentenceSelect}
              onSaveVocab={onSaveVocab}
            />
          ))
        )}
      </div>
    </section>
  );
});
