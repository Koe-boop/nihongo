import {
  AlertCircle,
  ChevronRight,
  Loader2,
  Mic,
  Play,
  RotateCcw,
  Send,
  Square,
  Volume2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getSupportedRecorderMimeType,
  isMediaRecorderSupported,
  isSpeechSynthesisAvailable,
  speakJapaneseText,
} from '../../services/audioEngine';
import { TranscriptSentence } from '../../types';
import { getApiUrl } from '../../utils/apiConfig';
import { formatTime } from '../../utils/format';

export interface ShadowingEvaluationResult {
  heardJapanese: string;
  heardHiragana: string;
  matchLevel: 'accurate' | 'close' | 'needs_practice';
  pronunciationFeedback: string;
  grammarFeedback: string;
  naturalSuggestion: string;
  burmeseExplanation: string;
}

export interface SentenceComparison {
  missingTokens: string[];
  extraTokens: string[];
}

const PUNCTUATION_PATTERN = /[。、．，！？!?「」『』（）()\s・]/g;

export function tokenizeJapaneseForComparison(text: string): string[] {
  const cleaned = text.replace(PUNCTUATION_PATTERN, '').trim();
  if (!cleaned) return [];
  return (
    cleaned.match(/[\u4E00-\u9FFF]+|[\u3040-\u309F]+|[\u30A0-\u30FFー]+|[A-Za-z0-9]+/g) ??
    Array.from(cleaned)
  );
}

export function compareJapaneseSentences(
  expected: string,
  heard: string,
): SentenceComparison {
  const expectedTokens = tokenizeJapaneseForComparison(expected);
  const heardTokens = tokenizeJapaneseForComparison(heard);
  const heardCounts = new Map<string, number>();
  for (const token of heardTokens) {
    heardCounts.set(token, (heardCounts.get(token) ?? 0) + 1);
  }
  const missingTokens: string[] = [];
  for (const token of expectedTokens) {
    const count = heardCounts.get(token) ?? 0;
    if (count > 0) {
      heardCounts.set(token, count - 1);
    } else {
      missingTokens.push(token);
    }
  }

  const expectedCounts = new Map<string, number>();
  for (const token of expectedTokens) {
    expectedCounts.set(token, (expectedCounts.get(token) ?? 0) + 1);
  }
  const extraTokens: string[] = [];
  for (const token of heardTokens) {
    const count = expectedCounts.get(token) ?? 0;
    if (count > 0) {
      expectedCounts.set(token, count - 1);
    } else {
      extraTokens.push(token);
    }
  }

  return { missingTokens, extraTokens };
}

interface SentenceShadowingPanelProps {
  sentence: TranscriptSentence;
  learnerLevel?: string;
  playbackRate: number;
  hasNextSentence: boolean;
  onPlayOriginal: () => void;
  onNextSentence: () => void;
  onClose: () => void;
  onSessionRecorded?: (durationSeconds: number) => void;
}

const MATCH_BADGE: Record<
  ShadowingEvaluationResult['matchLevel'],
  { label: string; className: string }
> = {
  accurate: {
    label: 'Accurate',
    className: 'bg-success-soft text-success border-success/30',
  },
  close: {
    label: 'Close — Minor Differences',
    className: 'bg-accent/15 text-accent-strong dark:text-accent border-accent/30',
  },
  needs_practice: {
    label: 'Needs Practice',
    className: 'bg-danger-soft text-danger border-danger/30',
  },
};

export function SentenceShadowingPanel({
  sentence,
  learnerLevel = 'Intermediate',
  playbackRate,
  hasNextSentence,
  onPlayOriginal,
  onNextSentence,
  onClose,
  onSessionRecorded,
}: SentenceShadowingPanelProps) {
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  const [recordedUrl, setRecordedUrl] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [evaluation, setEvaluation] = useState<ShadowingEvaluationResult | null>(null);
  const [retryCount, setRetryCount] = useState(0);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const mountedRef = useRef(true);

  const releaseStream = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track cleanup error
        }
      }
      streamRef.current = null;
    }
    recorderRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        try {
          recorderRef.current.stop();
        } catch {
          // Ignore stop error on unmount
        }
      }
      releaseStream();
    };
  }, [releaseStream]);

  useEffect(() => {
    return () => {
      if (recordedUrl) URL.revokeObjectURL(recordedUrl);
    };
  }, [recordedUrl]);

  // Reset panel state when switching sentences
  useEffect(() => {
    setError(null);
    setEvaluation(null);
    setRecordedBlob(null);
    setRecordedUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setRecordingSeconds(0);
    setRetryCount(0);
  }, [sentence.id]);

  const handlePlayOriginal = () => {
    const hasTiming =
      typeof sentence.startTime === 'number' &&
      Number.isFinite(sentence.startTime) &&
      typeof sentence.endTime === 'number' &&
      Number.isFinite(sentence.endTime) &&
      sentence.endTime > sentence.startTime;
    if (hasTiming) {
      onPlayOriginal();
    } else if (isSpeechSynthesisAvailable() && sentence.japanese) {
      speakJapaneseText(sentence.japanese, playbackRate);
    }
  };

  const handleStartRecording = async () => {
    setError(null);
    if (!isMediaRecorderSupported()) {
      setError('Voice recording is not supported in this browser or device.');
      return;
    }
    const mimeType = getSupportedRecorderMimeType();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current) {
        for (const t of stream.getTracks()) t.stop();
        return;
      }
      streamRef.current = stream;
      chunksRef.current = [];
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      recorderRef.current = recorder;

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          chunksRef.current.push(event.data);
        }
      };

      recorder.onerror = () => {
        if (!mountedRef.current) return;
        setIsRecording(false);
        releaseStream();
        setError('Recording was interrupted. Please try again.');
      };

      recorder.onstop = () => {
        const finalType = recorder.mimeType || mimeType || 'audio/webm';
        const blob = new Blob(chunksRef.current, { type: finalType });
        chunksRef.current = [];
        releaseStream();
        if (!mountedRef.current) return;
        setIsRecording(false);
        if (blob.size === 0) {
          setError('No audio was captured. Please check your microphone and try again.');
          return;
        }
        setRecordedBlob(blob);
        setRecordedUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return URL.createObjectURL(blob);
        });
      };

      setRecordedBlob(null);
      setRecordedUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      setEvaluation(null);
      setRecordingSeconds(0);
      setIsRecording(true);
      recorder.start();
      timerRef.current = window.setInterval(() => {
        setRecordingSeconds((s) => s + 1);
      }, 1000);
    } catch (err) {
      releaseStream();
      setIsRecording(false);
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setError('Microphone permission was denied. Enable microphone access and try again.');
      } else if (name === 'NotFoundError') {
        setError('No microphone was found on this device.');
      } else {
        setError('Unable to access the microphone. Please check device permissions.');
      }
    }
  };

  const handleStopRecording = () => {
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    } else {
      setIsRecording(false);
      releaseStream();
    }
  };

  const handleSubmit = async () => {
    if (!recordedBlob || isSubmitting) return;
    if (recordedBlob.size > 15 * 1024 * 1024) {
      setError('Recording exceeds the 15 MB evaluation limit. Please record a shorter clip.');
      return;
    }
    setIsSubmitting(true);
    setError(null);
    try {
      const targetText = sentence.japanese || sentence.english || '';
      const response = await fetch(getApiUrl('/api/speaking/evaluate'), {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-mime-type': recordedBlob.type || 'audio/webm',
          'x-target-japanese': encodeURIComponent(targetText),
          'x-level': encodeURIComponent(learnerLevel),
        },
        body: recordedBlob,
      });
      const payload = (await response.json().catch(() => ({}))) as Partial<ShadowingEvaluationResult> & {
        error?: string;
      };
      if (!response.ok) {
        throw new Error(payload.error || `Evaluation failed (HTTP ${response.status}).`);
      }
      const result: ShadowingEvaluationResult = {
        heardJapanese: payload.heardJapanese ?? '',
        heardHiragana: payload.heardHiragana ?? '',
        matchLevel:
          payload.matchLevel === 'accurate' ||
          payload.matchLevel === 'close' ||
          payload.matchLevel === 'needs_practice'
            ? payload.matchLevel
            : 'close',
        pronunciationFeedback: payload.pronunciationFeedback ?? '',
        grammarFeedback: payload.grammarFeedback ?? '',
        naturalSuggestion: payload.naturalSuggestion ?? '',
        burmeseExplanation: payload.burmeseExplanation ?? '',
      };
      setEvaluation(result);
      onSessionRecorded?.(Math.max(1, recordingSeconds));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to evaluate recording right now.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRetry = () => {
    setRetryCount((c) => c + 1);
    setEvaluation(null);
    setError(null);
    setRecordedBlob(null);
    setRecordedUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setRecordingSeconds(0);
  };

  const comparison = useMemo(() => {
    if (!evaluation?.heardJapanese || !sentence.japanese) return null;
    return compareJapaneseSentences(sentence.japanese, evaluation.heardJapanese);
  }, [evaluation?.heardJapanese, sentence.japanese]);

  return (
    <div
      onClick={(e) => e.stopPropagation()}
      className="mt-3 rounded-xl border border-accent/30 bg-surface p-3 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Mic className="w-4 h-4 text-accent-strong dark:text-accent" />
          <span className="text-xs font-semibold text-text">
            Sentence Shadowing {retryCount > 0 ? `· Attempt ${retryCount + 1}` : ''}
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="text-xs text-text-muted hover:text-text px-2 py-1 rounded-lg hover:bg-surface-2"
        >
          Close
        </button>
      </div>

      {/* Controls */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={handlePlayOriginal}
          className="min-h-[36px] px-3 py-1.5 rounded-lg bg-surface-2 hover:bg-line text-xs font-medium text-text inline-flex items-center gap-1.5"
        >
          <Volume2 className="w-3.5 h-3.5 text-accent-strong dark:text-accent" />
          <span>Listen Original</span>
        </button>

        {!isRecording ? (
          <button
            type="button"
            onClick={() => void handleStartRecording()}
            disabled={isSubmitting}
            className="min-h-[36px] px-3 py-1.5 rounded-lg bg-accent hover:bg-accent-strong text-on-accent text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            <Mic className="w-3.5 h-3.5" />
            <span>{recordedBlob ? 'Re-record' : 'Start Recording'}</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={handleStopRecording}
            className="min-h-[36px] px-3 py-1.5 rounded-lg bg-danger text-white text-xs font-semibold inline-flex items-center gap-1.5"
          >
            <Square className="w-3 h-3 fill-current" />
            <span>Stop ({formatTime(recordingSeconds)})</span>
          </button>
        )}

        {recordedUrl && !isRecording && (
          <audio
            controls
            src={recordedUrl}
            aria-label="My shadowing recording"
            className="h-9 max-w-full"
          />
        )}

        {recordedBlob && !isRecording && (
          <button
            type="button"
            onClick={() => void handleSubmit()}
            disabled={isSubmitting}
            className="min-h-[36px] px-3 py-1.5 rounded-lg bg-success text-white dark:text-stone-950 text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            {isSubmitting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Send className="w-3.5 h-3.5" />
            )}
            <span>{isSubmitting ? 'Evaluating…' : 'Submit to Gemini'}</span>
          </button>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-lg bg-danger-soft border border-danger/30 px-3 py-2 text-xs text-danger flex items-center gap-2"
        >
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Gemini Evaluation Feedback */}
      {evaluation && (
        <div className="rounded-xl bg-surface-2 border border-line p-3 space-y-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span
              className={`px-2.5 py-0.5 rounded-full border font-semibold ${MATCH_BADGE[evaluation.matchLevel].className}`}
            >
              {MATCH_BADGE[evaluation.matchLevel].label}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleRetry}
                className="min-h-[32px] px-2.5 py-1 rounded-lg bg-surface hover:bg-line text-text font-medium inline-flex items-center gap-1"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Retry</span>
              </button>
              {hasNextSentence && (
                <button
                  type="button"
                  onClick={onNextSentence}
                  className="min-h-[32px] px-2.5 py-1 rounded-lg bg-accent text-on-accent font-semibold inline-flex items-center gap-1"
                >
                  <span>Next Sentence</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          <div className="space-y-1">
            <p className="text-text-muted font-medium">Recognized speech:</p>
            <p className="font-jp text-sm font-semibold text-text">
              {evaluation.heardJapanese || '—'}
            </p>
            {evaluation.heardHiragana && (
              <p className="font-jp text-accent-strong dark:text-accent">
                {evaluation.heardHiragana}
              </p>
            )}
          </div>

          {comparison && (comparison.missingTokens.length > 0 || comparison.extraTokens.length > 0) && (
            <div className="flex flex-wrap gap-2">
              {comparison.missingTokens.length > 0 && (
                <span className="rounded-md bg-danger-soft text-danger px-2 py-1">
                  Missing: {comparison.missingTokens.join(' · ')}
                </span>
              )}
              {comparison.extraTokens.length > 0 && (
                <span className="rounded-md bg-accent/15 text-accent-strong dark:text-accent px-2 py-1">
                  Different/Extra: {comparison.extraTokens.join(' · ')}
                </span>
              )}
            </div>
          )}

          {evaluation.pronunciationFeedback && (
            <p className="text-text leading-relaxed">
              <span className="font-semibold">Pronunciation: </span>
              {evaluation.pronunciationFeedback}
            </p>
          )}
          {evaluation.grammarFeedback && (
            <p className="text-text leading-relaxed">
              <span className="font-semibold">Grammar: </span>
              {evaluation.grammarFeedback}
            </p>
          )}
          {evaluation.naturalSuggestion && (
            <p className="font-jp text-text leading-relaxed">
              <span className="font-sans font-semibold">Suggestion: </span>
              {evaluation.naturalSuggestion}
            </p>
          )}
          {evaluation.burmeseExplanation && (
            <p className="font-mm text-text-muted leading-relaxed">
              {evaluation.burmeseExplanation}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
