import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  Mic,
  Pause,
  Play,
  Save,
  Sparkles,
  Square,
  Trash2,
  Volume2,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/ui/ConfirmDialog';
import { SectionHeader } from '../../components/ui/SectionHeader';
import { useNihongoStore } from '../../hooks/useNihongoStore';
import { useToast } from '../../hooks/useToast';
import {
  evaluateSpeakingRecording,
  SpeakingEvaluationResult,
} from '../../services/aiArchitecture';
import {
  getJapaneseSpeechRecognition,
  getSupportedRecorderMimeType,
  isMediaRecorderSupported,
  isSpeechSynthesisAvailable,
  speakJapaneseText,
} from '../../services/audioEngine';
import { SpeakingRecording } from '../../types';
import { formatTime } from '../../utils/format';

export function SpeakingStudio() {
  const {
    transcripts,
    recordings,
    settings,
    saveRecording,
    deleteRecording,
    recordPracticeCount,
  } = useNihongoStore();
  const { pushToast } = useToast();

  const allSentences = useMemo(
    () => transcripts.flatMap((t) => t.sentences),
    [transcripts]
  );

  const [selectedIdx, setSelectedIdx] = useState(0);
  const [customSentence, setCustomSentence] = useState('');
  const [useCustom, setUseCustom] = useState(false);

  const activePrompt = allSentences[selectedIdx] ?? null;
  const targetJapanese = useCustom
    ? customSentence.trim() || 'おはようございます。'
    : activePrompt?.japanese ?? 'おはようございます。';

  // Recording state
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  const [recordedUrl, setRecordedUrl] = useState<string | null>(null);
  const [isPlayingBack, setIsPlayingBack] = useState(false);
  const [recognizedText, setRecognizedText] = useState('');
  const [speechSupported] = useState(() => Boolean(getJapaneseSpeechRecognition()));
  const [recorderSupported] = useState(() => isMediaRecorderSupported());
  const [recordingError, setRecordingError] = useState<string | null>(null);

  // AI Pronunciation & Grammar Evaluation state
  const [aiEvaluation, setAiEvaluation] = useState<SpeakingEvaluationResult | null>(null);
  const [isEvaluating, setIsEvaluating] = useState(false);
  const [evaluationError, setEvaluationError] = useState<string | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const timerRef = useRef<number | null>(null);
  const recordStartTimeRef = useRef<number>(0);
  const lastDurationRef = useRef<number>(1);
  const recognitionRef = useRef<InstanceType<NonNullable<ReturnType<typeof getJapaneseSpeechRecognition>>> | null>(null);
  const playbackAudioRef = useRef<HTMLAudioElement | null>(null);
  const recordedUrlRef = useRef<string | null>(null);

  // Saved recording playback & deletion
  const [savedPlaybackUrls, setSavedPlaybackUrls] = useState<Record<string, string>>({});
  const [recordingToDelete, setRecordingToDelete] = useState<SpeakingRecording | null>(null);

  const speakingRecordings = useMemo(
    () => recordings.filter((r) => r.mode === 'speaking'),
    [recordings]
  );

  // Manage saved playback ObjectURLs cleanly in useEffect instead of during render
  useEffect(() => {
    const nextUrls: Record<string, string> = {};
    for (const rec of speakingRecordings) {
      nextUrls[rec.id] = URL.createObjectURL(rec.blob);
    }
    setSavedPlaybackUrls(nextUrls);
    return () => {
      Object.values(nextUrls).forEach((u) => URL.revokeObjectURL(u));
    };
  }, [speakingRecordings]);

  useEffect(() => {
    recordedUrlRef.current = recordedUrl;
  }, [recordedUrl]);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
      if (recordedUrlRef.current) URL.revokeObjectURL(recordedUrlRef.current);
      mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  useEffect(() => {
    setAiEvaluation(null);
    setEvaluationError(null);
  }, [targetJapanese]);

  const startRecording = async () => {
    if (!recorderSupported) {
      setRecordingError('Microphone recording is not supported in this browser.');
      return;
    }

    setRecordingError(null);
    setEvaluationError(null);
    setAiEvaluation(null);
    setRecognizedText('');
    setRecordingSeconds(0);
    if (recordedUrl) {
      URL.revokeObjectURL(recordedUrl);
      setRecordedUrl(null);
    }
    setRecordedBlob(null);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      const mimeType = getSupportedRecorderMimeType();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      chunksRef.current = [];
      recordStartTimeRef.current = Date.now();
      lastDurationRef.current = 1;

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };

      recorder.onstop = () => {
        const elapsed = Math.max(
          1,
          Math.round((Date.now() - recordStartTimeRef.current) / 1000)
        );
        lastDurationRef.current = elapsed;
        setRecordingSeconds(elapsed);

        const blob = new Blob(chunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        });
        const url = URL.createObjectURL(blob);
        setRecordedBlob(blob);
        setRecordedUrl(url);
        stream.getTracks().forEach((t) => t.stop());
      };

      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsRecording(true);

      timerRef.current = window.setInterval(() => {
        const elapsed = Math.max(
          0,
          Math.floor((Date.now() - recordStartTimeRef.current) / 1000)
        );
        setRecordingSeconds(elapsed);
      }, 400);

      // Optional browser Japanese SpeechRecognition
      const SpeechCtor = getJapaneseSpeechRecognition();
      if (SpeechCtor) {
        try {
          const rec = new SpeechCtor();
          rec.lang = 'ja-JP';
          rec.interimResults = true;
          rec.continuous = true;
          rec.onresult = (event) => {
            let transcript = '';
            for (let i = 0; i < event.results.length; i++) {
              transcript += event.results[i][0].transcript;
            }
            setRecognizedText(transcript.trim());
          };
          rec.onerror = () => {
            // Silent fallback: audio recording still continues
          };
          recognitionRef.current = rec;
          rec.start();
        } catch {
          // Ignore if browser rejects simultaneous recognition
        }
      }
    } catch {
      setRecordingError(
        'Microphone permission was denied or no microphone device was detected.'
      );
      setIsRecording(false);
    }
  };

  const stopRecording = () => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    const elapsed = Math.max(
      1,
      Math.round((Date.now() - recordStartTimeRef.current) / 1000)
    );
    lastDurationRef.current = elapsed;
    setRecordingSeconds(elapsed);

    try {
      recognitionRef.current?.stop();
    } catch {
      // Ignore
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    setIsRecording(false);
    void recordPracticeCount('speaking', elapsed);
  };

  const togglePlayback = async () => {
    const audio = playbackAudioRef.current;
    if (!audio || !recordedUrl) return;
    if (audio.paused) {
      await audio.play();
      setIsPlayingBack(true);
    } else {
      audio.pause();
      setIsPlayingBack(false);
    }
  };

  const handleSaveCurrentRecording = async () => {
    if (!recordedBlob) return;
    await saveRecording({
      sentenceId: useCustom ? undefined : activePrompt?.id,
      targetJapanese,
      recognizedTranscript:
        aiEvaluation?.heardJapanese || recognizedText || undefined,
      durationSeconds: Math.max(1, lastDurationRef.current || recordingSeconds),
      mimeType: recordedBlob.type || 'audio/webm',
      blob: recordedBlob,
      mode: 'speaking',
    });
    pushToast({
      type: 'success',
      title: 'Recording saved locally',
      description: 'Stored in IndexedDB for review.',
    });
  };

  const handleAnalyzePronunciation = async () => {
    if (!recordedBlob || isEvaluating) return;
    setIsEvaluating(true);
    setEvaluationError(null);
    try {
      const result = await evaluateSpeakingRecording(
        recordedBlob,
        targetJapanese,
        recognizedText,
        settings.japaneseLevel
      );
      setAiEvaluation(result);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Unable to evaluate recording right now.';
      setEvaluationError(msg);
      pushToast({
        type: 'error',
        title: 'AI evaluation failed',
        description: msg,
      });
    } finally {
      setIsEvaluating(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Target Sentence Card */}
      <section className="rounded-3xl bg-surface border border-line p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-text">
              Target Japanese Sentence
            </h2>
            <p className="text-xs text-text-muted">
              Select a phrase from your study materials or write your own prompt.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setUseCustom(false)}
              className={`min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                !useCustom
                  ? 'bg-accent text-on-accent'
                  : 'bg-surface-2 text-text-muted'
              }`}
            >
              From Lessons
            </button>
            <button
              type="button"
              onClick={() => setUseCustom(true)}
              className={`min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                useCustom
                  ? 'bg-accent text-on-accent'
                  : 'bg-surface-2 text-text-muted'
              }`}
            >
              Custom Phrase
            </button>
          </div>
        </div>

        {useCustom ? (
          <input
            type="text"
            value={customSentence}
            onChange={(e) => setCustomSentence(e.target.value)}
            placeholder="Enter Japanese sentence to practice..."
            className="w-full h-12 px-4 rounded-xl bg-surface-2 border border-line font-jp text-base focus:outline-none focus:ring-2 focus:ring-accent"
          />
        ) : (
          <div className="space-y-3">
            <select
              aria-label="Select practice sentence"
              value={selectedIdx}
              onChange={(e) => setSelectedIdx(Number(e.target.value))}
              className="w-full h-11 px-3.5 rounded-xl bg-surface-2 border border-line text-sm font-jp focus:outline-none focus:ring-2 focus:ring-accent"
            >
              {allSentences.map((s, idx) => (
                <option key={s.id} value={idx}>
                  {idx + 1}. {s.japanese}
                </option>
              ))}
            </select>

            {activePrompt && (
              <div className="rounded-2xl bg-surface-2 p-4 sm:p-5 space-y-1.5">
                <p className="font-jp text-lg sm:text-xl font-bold text-text">
                  {activePrompt.japanese}
                </p>
                <p className="font-jp text-xs sm:text-sm text-accent-strong dark:text-accent">
                  {activePrompt.hiragana}
                </p>
                <p className="text-xs text-text-muted">
                  {activePrompt.romaji}
                </p>
                <p className="font-mm text-sm text-text-muted pt-1">
                  {activePrompt.burmese}
                </p>
              </div>
            )}
          </div>
        )}

        {isSpeechSynthesisAvailable() && (
          <div className="flex items-center justify-end">
            <button
              type="button"
              onClick={() => speakJapaneseText(targetJapanese, 0.95)}
              className="min-h-[40px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-accent/10 hover:bg-accent/20 text-accent-strong dark:text-accent text-xs font-semibold transition-colors"
            >
              <Volume2 className="w-4 h-4" />
              <span>Hear Reference Voice</span>
            </button>
          </div>
        )}
      </section>

      {/* Recorder & Comparison Split */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Microphone Studio */}
        <section className="lg:col-span-12 rounded-3xl bg-surface border border-line p-6 flex flex-col items-center text-center space-y-5">
          <div className="space-y-1">
            <h3 className="text-base font-semibold text-text">
              Voice Recorder
            </h3>
            <p className="text-xs text-text-muted">
              {isRecording ? 'Recording in progress...' : 'Tap the microphone to record your pronunciation'}
            </p>
          </div>

          <button
            type="button"
            onClick={isRecording ? stopRecording : startRecording}
            disabled={!recorderSupported}
            aria-label={isRecording ? 'Stop Recording' : 'Start Recording'}
            className={`w-24 h-24 rounded-full flex items-center justify-center shadow-lg transition-transform active:scale-95 ${
              isRecording
                ? 'bg-danger hover:bg-danger/90 text-white dark:text-base shadow-danger/25'
                : 'bg-gradient-to-br from-accent to-accent-strong hover:brightness-105 text-on-accent shadow-accent/25'
            } disabled:opacity-40`}
          >
            {isRecording ? <Square className="w-8 h-8 fill-current" /> : <Mic className="w-9 h-9" />}
          </button>

          <div className="space-y-1">
            <p className="text-2xl font-bold font-mono-tabular text-text">
              {formatTime(recordingSeconds)}
            </p>
            <p className="text-xs font-medium text-text-muted">
              {isRecording ? 'Tap square button to stop' : 'Ready to record'}
            </p>
          </div>

          {recordingError && (
            <div className="w-full rounded-xl bg-danger-soft border border-danger/40 p-3 text-xs text-danger flex items-start gap-2 text-left">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{recordingError}</span>
            </div>
          )}

          {recordedUrl && (
            <div className="w-full pt-3 border-t border-line space-y-3">
              <audio
                ref={playbackAudioRef}
                src={recordedUrl}
                onEnded={() => setIsPlayingBack(false)}
              />
              <div className="flex items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={togglePlayback}
                  className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-accent text-on-accent text-sm font-semibold"
                >
                  {isPlayingBack ? (
                    <>
                      <Pause className="w-4 h-4 fill-current" />
                      <span>Pause Recording</span>
                    </>
                  ) : (
                    <>
                      <Play className="w-4 h-4 fill-current" />
                      <span>Play Recorded Voice</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={handleSaveCurrentRecording}
                  className="min-h-[44px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-surface-2 hover:bg-line text-sm font-medium text-text"
                >
                  <Save className="w-4 h-4" />
                  <span>Save</span>
                </button>
              </div>
            </div>
          )}
        </section>

        {false && (
        <section className="lg:col-span-7 rounded-3xl bg-surface border border-line p-5 sm:p-6 space-y-5">
          <SectionHeader
            title="Comparison & Feedback Workspace"
            subtitle="Side-by-side phrasing review without fabricated accuracy scores"
          />

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="rounded-2xl bg-surface-2 p-4 space-y-1.5">
              <p className="text-xs font-medium text-text-muted">
                Original Sentence
              </p>
              <p className="font-jp text-base font-semibold text-text">
                {targetJapanese}
              </p>
            </div>

            <div className="rounded-2xl bg-surface-2 p-4 space-y-1.5">
              <p className="text-xs font-medium text-text-muted">
                My Speech Recognition
              </p>
              {!speechSupported ? (
                <p className="text-xs text-text-muted leading-relaxed">
                  Browser Speech Recognition is unavailable in this browser. Your audio recording still plays back cleanly for self-review.
                </p>
              ) : recognizedText ? (
                <p className="font-jp text-base font-semibold text-accent-strong dark:text-accent">
                  {recognizedText}
                </p>
              ) : (
                <p className="text-xs text-text-muted">
                  Start recording and speak in Japanese to capture browser speech recognition text.
                </p>
              )}
            </div>
          </div>

          <div className="rounded-2xl border border-line p-4 sm:p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h4 className="text-sm font-semibold text-text">
                  AI Pronunciation &amp; Grammar Analysis
                </h4>
                <p className="text-xs text-text-muted">
                  Server-side Japanese audio evaluation with Burmese coaching notes
                </p>
              </div>

              <button
                type="button"
                disabled={!recordedBlob || isEvaluating || isRecording}
                onClick={() => void handleAnalyzePronunciation()}
                className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-accent hover:bg-accent-strong disabled:opacity-50 text-on-accent text-xs font-semibold transition-colors whitespace-nowrap"
              >
                {isEvaluating ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Analyzing Audio...</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>Analyze My Pronunciation</span>
                  </>
                )}
              </button>
            </div>

            {evaluationError && (
              <div className="rounded-xl bg-danger-soft border border-danger/40 p-3 text-xs text-danger flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{evaluationError}</span>
              </div>
            )}

            {aiEvaluation && (
              <div className="space-y-3">
                <div className="rounded-xl bg-surface-2 p-3.5 flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0">
                    <p className="text-xs font-medium text-text-muted">
                      What Gemini Heard
                    </p>
                    <p className="font-jp text-sm sm:text-base font-semibold text-text">
                      {aiEvaluation!.heardJapanese || '—'}
                    </p>
                    {aiEvaluation!.heardHiragana && (
                      <p className="font-jp text-xs text-accent-strong dark:text-accent">
                        {aiEvaluation!.heardHiragana}
                      </p>
                    )}
                  </div>
                  <div className="inline-flex items-center gap-1.5 text-xs font-semibold">
                    <CheckCircle2
                      className={`w-4 h-4 ${
                        aiEvaluation!.matchLevel === 'accurate'
                          ? 'text-success'
                          : aiEvaluation!.matchLevel === 'close'
                            ? 'text-accent-strong'
                            : 'text-warning'
                      }`}
                    />
                    <span
                      className={
                        aiEvaluation!.matchLevel === 'accurate'
                          ? 'text-success'
                          : aiEvaluation!.matchLevel === 'close'
                            ? 'text-accent-strong dark:text-accent'
                            : 'text-warning'
                      }
                    >
                      {aiEvaluation!.matchLevel === 'accurate'
                        ? 'Accurate Pronunciation'
                        : aiEvaluation!.matchLevel === 'close'
                          ? 'Close — Minor Refinement'
                          : 'Needs More Practice'}
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div className="rounded-xl bg-surface-2 p-3.5 space-y-1">
                    <p className="font-semibold text-text">
                      Pronunciation &amp; Rhythm
                    </p>
                    <p className="text-text-muted leading-relaxed">
                      {aiEvaluation!.pronunciationFeedback}
                    </p>
                  </div>
                  <div className="rounded-xl bg-surface-2 p-3.5 space-y-1">
                    <p className="font-semibold text-text">
                      Grammar &amp; Register
                    </p>
                    <p className="text-text-muted leading-relaxed">
                      {aiEvaluation!.grammarFeedback}
                    </p>
                  </div>
                </div>

                {(aiEvaluation!.naturalSuggestion || aiEvaluation!.burmeseExplanation) && (
                  <div className="rounded-xl bg-surface-2 p-3.5 space-y-2 text-xs">
                    {aiEvaluation!.naturalSuggestion && (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="font-semibold text-text">
                            Natural Expression:{' '}
                          </span>
                          <span className="font-jp font-semibold text-accent-strong dark:text-accent">
                            {aiEvaluation!.naturalSuggestion}
                          </span>
                        </div>
                        {isSpeechSynthesisAvailable() && (
                          <button
                            type="button"
                            onClick={() => speakJapaneseText(aiEvaluation!.naturalSuggestion, 0.9)}
                            className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-surface border border-line text-accent-strong dark:text-accent font-medium whitespace-nowrap"
                          >
                            <Volume2 className="w-3.5 h-3.5" />
                            <span>Listen</span>
                          </button>
                        )}
                      </div>
                    )}
                    {aiEvaluation!.burmeseExplanation && (
                      <p className="font-mm text-xs sm:text-sm text-text-muted leading-relaxed">
                        {aiEvaluation!.burmeseExplanation}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
        )}
      </div>

      {/* Saved Recordings */}
      <section className="space-y-3">
        <SectionHeader
          title="Saved Speaking Takes"
          subtitle={`${speakingRecordings.length} local recordings`}
        />

        {speakingRecordings.length === 0 ? (
          <div className="rounded-2xl bg-surface border border-line p-5 text-sm text-text-muted">
            No saved speaking takes yet. Record a sentence and click Save to keep it here.
          </div>
        ) : (
          <div className="rounded-2xl bg-surface border border-line divide-y divide-line overflow-hidden">
            {speakingRecordings.map((rec) => (
              <div
                key={rec.id}
                className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="min-w-0 space-y-1">
                  <p className="font-jp text-sm font-semibold text-text truncate">
                    {rec.targetJapanese}
                  </p>
                  <p className="text-xs text-text-muted">
                    {formatTime(rec.durationSeconds)} · {new Date(rec.createdAt).toLocaleString()}
                    {rec.recognizedTranscript ? ` · Recognized: ${rec.recognizedTranscript}` : ''}
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {savedPlaybackUrls[rec.id] && (
                    <audio controls src={savedPlaybackUrls[rec.id]} className="h-9 max-w-[210px]" />
                  )}
                  <button
                    type="button"
                    onClick={() => setRecordingToDelete(rec)}
                    aria-label="Delete recording"
                    className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-text-muted hover:text-danger hover:bg-danger-soft"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <ConfirmDialog
        open={Boolean(recordingToDelete)}
        title="Delete voice recording?"
        description="This saved speaking take will be permanently removed from your local browser storage."
        confirmLabel="Delete"
        destructive
        onCancel={() => setRecordingToDelete(null)}
        onConfirm={() => {
          if (recordingToDelete) {
            void deleteRecording(recordingToDelete.id);
          }
          setRecordingToDelete(null);
        }}
      />
    </div>
  );
}
