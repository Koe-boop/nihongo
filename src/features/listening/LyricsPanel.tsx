import {
  BookmarkPlus,
  FileText,
  LocateFixed,
  Mic,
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
import { SentenceShadowingPanel } from './SentenceShadowingPanel';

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
        className={index === activeChunkIndex ? 'rounded-md bg-accent text-on-accent px-0.5' : undefined}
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
  isShadowingOpen: boolean;
  hasNextSentence: boolean;
  learnerLevel?: string;
  currentTime: number;
  showJapanese: boolean;
  showHiragana: boolean;
  showRomaji: boolean;
  showBurmese: boolean;
  playbackRate: number;
  registerRef: (id: string, el: HTMLDivElement | null) => void;
  onSelect: (sentence: TranscriptSentence) => void;
  onSaveVocab: (sentence: TranscriptSentence) => void;
  onToggleShadowing: (sentenceId: string) => void;
  onNextShadowing: () => void;
  onRecordShadowingSession?: (durationSeconds: number, sentenceIndex: number) => void;
}

const LyricsSentenceRow = React.memo(function LyricsSentenceRow({
  sentence,
  isActive,
  isShadowingOpen,
  hasNextSentence,
  learnerLevel,
  currentTime,
  showJapanese,
  showHiragana,
  showRomaji,
  showBurmese,
  playbackRate,
  registerRef,
  onSelect,
  onSaveVocab,
  onToggleShadowing,
  onNextShadowing,
  onRecordShadowingSession,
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
          ? 'bg-accent/10 border-accent shadow-sm ring-1 ring-accent/25'
          : 'bg-surface-2 border-line hover:border-accent/40 hover:bg-surface'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
        <div className="flex items-center gap-2 min-w-0">
          {isActive && (
            <span className="inline-block w-2 h-2 rounded-full bg-accent shrink-0" />
          )}
          <span className="text-xs font-mono-tabular text-text-muted">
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
              className="min-h-[32px] px-2.5 py-1 rounded-lg bg-surface-2 hover:bg-line text-xs font-medium text-text inline-flex items-center gap-1"
            >
              <Play className="w-3 h-3 fill-current text-accent-strong dark:text-accent" />
              <span>Replay</span>
            </button>
          )}

          {ttsAvailable && (
            <button
              type="button"
              onClick={() => speakJapaneseText(sentence.japanese, playbackRate)}
              className="min-h-[32px] px-2.5 py-1 rounded-lg bg-surface-2 hover:bg-line text-xs font-medium text-text inline-flex items-center gap-1"
            >
              <Volume2 className="w-3.5 h-3.5 text-accent-strong dark:text-accent" />
              <span>TTS</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => onToggleShadowing(sentence.id)}
            aria-pressed={isShadowingOpen}
            className={`min-h-[32px] px-2.5 py-1 rounded-lg text-xs font-semibold inline-flex items-center gap-1 ${
              isShadowingOpen
                ? 'bg-accent text-on-accent'
                : 'bg-surface-2 hover:bg-line text-text'
            }`}
          >
            <Mic className="w-3.5 h-3.5" />
            <span>Shadow</span>
          </button>

          <button
            type="button"
            onClick={() => onSaveVocab(sentence)}
            className="min-h-[32px] px-2.5 py-1 rounded-lg bg-accent/10 hover:bg-accent/20 text-xs font-semibold text-accent-strong dark:text-accent inline-flex items-center gap-1"
          >
            <BookmarkPlus className="w-3.5 h-3.5" />
            <span>Save Word</span>
          </button>
        </div>
      </div>

      <div className="space-y-2.5">
        {showJapanese && sentence.japanese && (
          <p className="font-jp text-base sm:text-[17px] font-semibold text-text leading-relaxed">
            {renderSynchronizedJapanese(sentence, isActive, currentTime)}
          </p>
        )}
        {showJapanese && !sentence.japanese && sentence.english && (
          <p className="text-base sm:text-[17px] font-semibold text-text leading-relaxed break-words">
            {sentence.english}
          </p>
        )}
        {showHiragana && sentence.hiragana && (
          <p className="font-jp text-sm sm:text-[15px] text-accent-strong dark:text-accent leading-relaxed">
            {sentence.hiragana}
          </p>
        )}
        {showBurmese && sentence.burmese && (
          <p className="font-mm text-sm sm:text-[15px] text-text-muted leading-relaxed break-words">
            {sentence.burmese}
          </p>
        )}
      </div>

      {isShadowingOpen && (
        <SentenceShadowingPanel
          sentence={sentence}
          learnerLevel={learnerLevel}
          playbackRate={playbackRate}
          hasNextSentence={hasNextSentence}
          onPlayOriginal={() => onSelect(sentence)}
          onNextSentence={onNextShadowing}
          onClose={() => onToggleShadowing(sentence.id)}
          onSessionRecorded={(dur) => onRecordShadowingSession?.(dur, sentence.index)}
        />
      )}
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
  learnerLevel?: string;
  onSentenceClick: (sentence: TranscriptSentence) => void;
  onUploadSubtitle: () => void;
  onSaveVocab: (sentence: TranscriptSentence) => void;
  onRecordShadowingSession?: (durationSeconds: number, sentenceIndex: number) => void;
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
  learnerLevel,
  onSentenceClick,
  onUploadSubtitle,
  onSaveVocab,
  onRecordShadowingSession,
  emptyStateContent,
}: LyricsPanelProps) {
  const lyricsContainerRef = useRef<HTMLDivElement | null>(null);
  const sentenceRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const lastCenteredIdRef = useRef<string | null>(null);
  const programmaticScrollUntilRef = useRef<number>(0);
  const scrolledAwayDuringManualRef = useRef<boolean>(false);

  const [isManualScrollPaused, setIsManualScrollPaused] = useState(false);
  const [shadowingSentenceId, setShadowingSentenceId] = useState<string | null>(null);

  const handleToggleShadowing = useCallback((sentenceId: string) => {
    setShadowingSentenceId((prev) => (prev === sentenceId ? null : sentenceId));
  }, []);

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

  // Reset scroll pause & shadowing state whenever the active transcript changes
  useEffect(() => {
    setIsManualScrollPaused(false);
    setShadowingSentenceId(null);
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
      className="flex-1 min-h-0 flex flex-col rounded-2xl bg-surface border-line shadow-sm overflow-hidden"
    >
      {/* Fixed Lyrics Controls Header */}
      <div className="shrink-0 px-3 py-2 sm:px-4 sm:py-2.5 border-b border-line flex flex-col lg:flex-row lg:flex-wrap lg:items-center lg:justify-between gap-1.5 sm:gap-2 bg-surface/95">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <h2 className="text-sm sm:text-base font-bold tracking-tight text-text truncate">
              Transcript
            </h2>
            {hasTranscript && (
              <span className="text-[11px] font-mono-tabular px-2 py-0.5 rounded-md bg-surface-2 text-text-muted shrink-0">
                {sentences.length} lines
              </span>
            )}
          </div>
          <p className="hidden md:block text-xs text-text-muted">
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
                    ? 'bg-surface-2 text-text-muted'
                    : isManualScrollPaused
                      ? 'bg-accent text-on-accent border border-accent'
                      : 'bg-accent/10 text-text border border-accent/40'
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
            className="min-h-[30px] sm:min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-surface-2 hover:bg-line text-[11px] sm:text-xs font-medium text-text whitespace-nowrap shrink-0"
          >
            <FileText className="w-3.5 h-3.5 text-accent-strong dark:text-accent" />
            <span>.SRT / .VTT / .TXT</span>
          </button>
        </div>
      </div>

      {/* Timestamps unavailable notice */}
      {hasTranscript && timestampsAvailable === false && (
        <div className="shrink-0 mx-3.5 mt-2 rounded-xl bg-accent/10 border border-accent/40 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs text-text">
          <span>
            This transcript has no timestamps (e.g., plain .TXT). Upload an .SRT or .VTT file for synced auto-scrolling.
          </span>
          <button
            type="button"
            onClick={onUploadSubtitle}
            className="min-h-[28px] px-2.5 py-1 rounded-lg bg-accent text-on-accent font-semibold whitespace-nowrap"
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
          sentences.map((sentence, idx) => (
            <LyricsSentenceRow
              key={sentence.id}
              sentence={sentence}
              isActive={highlightedSentenceId === sentence.id}
              isShadowingOpen={shadowingSentenceId === sentence.id}
              hasNextSentence={idx < sentences.length - 1}
              learnerLevel={learnerLevel}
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
              onToggleShadowing={handleToggleShadowing}
              onNextShadowing={() => {
                const next = sentences[idx + 1];
                if (next) setShadowingSentenceId(next.id);
              }}
              onRecordShadowingSession={onRecordShadowingSession}
            />
          ))
        )}
      </div>
    </section>
  );
});
