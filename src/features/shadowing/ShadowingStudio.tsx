import {
  ArrowLeft,
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  FileAudio,
  FileText,
  Film,
  Headphones,
  Link2,
  Mic,
  Pause,
  Play,
  RefreshCw,
  Repeat,
  RotateCcw,
  Square,
  Volume2,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  isMaterialProcessing,
  TranscriptProcessingPanel,
} from '../../components/TranscriptProcessingPanel';
import { EmptyState } from '../../components/ui/EmptyState';
import { SectionHeader } from '../../components/ui/SectionHeader';
import { YouTubePlayerHandle, YouTubeSyncPlayer } from '../../components/YouTubeSyncPlayer';
import { useNihongoStore } from '../../hooks/useNihongoStore';
import { useToast } from '../../hooks/useToast';
import { getApiUrl } from '../../utils/apiConfig';
import {
  getSupportedRecorderMimeType,
  isMediaRecorderSupported,
  isSpeechSynthesisAvailable,
  speakJapaneseText,
} from '../../services/audioEngine';
import {
  LearningMaterial,
  ShadowingPracticeMode,
  TranscriptSentence,
} from '../../types';
import { formatTime, parseYouTubeUrl } from '../../utils/format';

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2];

const PRACTICE_MODES: { id: ShadowingPracticeMode; label: string; hint: string }[] = [
  {
    id: 'listen-first',
    label: 'Listen First',
    hint: 'Plays the sentence once from startTime to endTime so you can focus on rhythm.',
  },
  {
    id: 'listen-repeat',
    label: 'Listen & Repeat',
    hint: 'Plays the sentence and pauses automatically at the end so you can repeat aloud.',
  },
  {
    id: 'record-compare',
    label: 'Record & Compare',
    hint: 'Record your voice on the current sentence and compare directly against the original.',
  },
  {
    id: 'sentence-loop',
    label: 'Sentence Loop',
    hint: 'Continuously repeats the active sentence timestamps for muscle-memory drilling.',
  },
  {
    id: 'full-shadowing',
    label: 'Full Audio Shadowing',
    hint: 'Plays the complete audio track while highlighting sentences in real time.',
  },
];

export function ShadowingStudio() {
  const {
    materials,
    transcripts,
    shadowingSessions,
    settings,
    selectedMaterialId,
    setSelectedMaterialId,
    shadowingMaterialSelected,
    setShadowingMaterialSelected,
    getMaterialAudioUrl,
    saveRecording,
    recordPracticeCount,
    recordShadowingSession,
    setActiveTab,
    retryTranscription,
    cancelTranscription,
    relinkMediaFile,
    importSubtitleFileForMaterial,
  } = useNihongoStore();
  const { pushToast } = useToast();

  const [practiceMode, setPracticeMode] = useState<ShadowingPracticeMode>('sentence-loop');
  const [showJapanese, setShowJapanese] = useState(settings.displayLayers.showJapanese);
  const [showHiragana, setShowHiragana] = useState(settings.displayLayers.showHiragana);
  const [showRomaji, setShowRomaji] = useState(settings.displayLayers.showRomaji);
  const [showBurmese, setShowBurmese] = useState(settings.displayLayers.showBurmese);

  const activeMaterial = useMemo(
    () => materials.find((m) => m.id === selectedMaterialId) ?? materials[0] ?? null,
    [materials, selectedMaterialId]
  );

  const activeTranscript = useMemo(
    () =>
      activeMaterial
        ? transcripts.find((t) => t.materialId === activeMaterial.id) ?? null
        : null,
    [transcripts, activeMaterial]
  );

  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [waitingForRepeat, setWaitingForRepeat] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [speed, setSpeed] = useState(1);

  const [selectedSentenceIndex, setSelectedSentenceIndex] = useState(0);

  // A-B custom section loop
  const [loopStartA, setLoopStartA] = useState<number | null>(null);
  const [loopEndB, setLoopEndB] = useState<number | null>(null);
  const [abLoopActive, setAbLoopActive] = useState(false);

  // Shadowing recording state
  const [isRecording, setIsRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [myRecordingUrl, setMyRecordingUrl] = useState<string | null>(null);
  const [myRecordingBlob, setMyRecordingBlob] = useState<Blob | null>(null);
  const [isPlayingMyVoice, setIsPlayingMyVoice] = useState(false);
  const [isComparing, setIsComparing] = useState(false);

  const origMediaRef = useRef<HTMLVideoElement | null>(null);
  const ytPlayerRef = useRef<YouTubePlayerHandle | null>(null);
  const myAudioRef = useRef<HTMLAudioElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const timerRef = useRef<number | null>(null);
  const recordStartTimeRef = useRef<number>(0);
  const myRecordingUrlRef = useRef<string | null>(null);
  const restoredMaterialRef = useRef<string | null>(null);
  const subtitleInputRef = useRef<HTMLInputElement | null>(null);

  const youtubeVideoId = useMemo(() => {
    if (!activeMaterial || activeMaterial.sourceType !== 'youtube') return null;
    if (activeMaterial.videoId) return activeMaterial.videoId;
    if (activeMaterial.sourceUrl) {
      return parseYouTubeUrl(activeMaterial.sourceUrl).videoId ?? null;
    }
    return null;
  }, [activeMaterial]);

  const hasPlayableSource = Boolean(audioUrl || youtubeVideoId);

  const activeSentence: TranscriptSentence | null =
    activeTranscript?.sentences[selectedSentenceIndex] ?? null;

  useEffect(() => {
    let cancelled = false;
    let url: string | null = null;
    setIsPlaying(false);
    setWaitingForRepeat(false);
    setSelectedSentenceIndex(0);
    setLoopStartA(null);
    setLoopEndB(null);
    setAbLoopActive(false);

    if (
      !activeMaterial ||
      activeMaterial.sourceType === 'youtube' ||
      activeMaterial.sourceType === 'tiktok'
    ) {
      setAudioUrl(null);
      return;
    }

    void (async () => {
      url = await getMaterialAudioUrl(activeMaterial);
      if (cancelled) {
        if (url && url.startsWith('blob:')) URL.revokeObjectURL(url);
        return;
      }
      setAudioUrl(url);
    })();

    return () => {
      cancelled = true;
      if (url && url.startsWith('blob:')) URL.revokeObjectURL(url);
    };
  }, [activeMaterial?.id, activeMaterial?.serverMediaKey, getMaterialAudioUrl]);

  useEffect(() => {
    myRecordingUrlRef.current = myRecordingUrl;
  }, [myRecordingUrl]);

  useEffect(() => {
    if (!activeMaterial || !activeTranscript || activeTranscript.sentences.length === 0) {
      return;
    }
    if (restoredMaterialRef.current === activeMaterial.id) return;
    restoredMaterialRef.current = activeMaterial.id;
    const latestSession = shadowingSessions.find((s) => s.materialId === activeMaterial.id);
    if (
      latestSession &&
      latestSession.lastSentenceIndex >= 0 &&
      latestSession.lastSentenceIndex < activeTranscript.sentences.length
    ) {
      setSelectedSentenceIndex(latestSession.lastSentenceIndex);
    }
  }, [activeMaterial?.id, activeTranscript?.id, activeTranscript?.sentences.length, shadowingSessions]);

  useEffect(() => {
    if (origMediaRef.current) {
      origMediaRef.current.playbackRate = speed;
    }
  }, [speed, audioUrl]);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
      if (myRecordingUrlRef.current) URL.revokeObjectURL(myRecordingUrlRef.current);
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  const handleSelectMaterial = (mat: LearningMaterial) => {
    setSelectedMaterialId(mat.id);
    setShadowingMaterialSelected(true);
  };

  const seekMediaTo = (seconds: number, autoplay: boolean) => {
    if (youtubeVideoId) {
      ytPlayerRef.current?.seekTo(seconds, autoplay);
      setCurrentTime(seconds);
      if (autoplay) setIsPlaying(true);
      return;
    }
    const media = origMediaRef.current;
    if (!media) return;
    media.currentTime = seconds;
    setCurrentTime(seconds);
    if (autoplay) {
      void media.play();
      setIsPlaying(true);
    }
  };

  const pauseMedia = () => {
    if (youtubeVideoId) {
      ytPlayerRef.current?.pause();
    } else {
      origMediaRef.current?.pause();
    }
    setIsPlaying(false);
  };

  const processPlaybackTick = (t: number, playing: boolean) => {
    setCurrentTime(t);

    if (
      playing &&
      abLoopActive &&
      loopStartA !== null &&
      loopEndB !== null &&
      loopEndB > loopStartA
    ) {
      if (t >= loopEndB) {
        seekMediaTo(loopStartA, true);
        return;
      }
    }

    if (practiceMode === 'full-shadowing' && activeTranscript && playing) {
      const idx = activeTranscript.sentences.findIndex(
        (s) => s.startTime !== null && s.endTime !== null && t >= s.startTime && t < s.endTime
      );
      if (idx !== -1 && idx !== selectedSentenceIndex) {
        setSelectedSentenceIndex(idx);
      }
      return;
    }

    if (
      activeSentence &&
      activeSentence.startTime !== null &&
      activeSentence.endTime !== null &&
      playing &&
      t >= activeSentence.endTime
    ) {
      if (practiceMode === 'sentence-loop') {
        seekMediaTo(activeSentence.startTime, true);
      } else if (practiceMode === 'listen-repeat') {
        pauseMedia();
        setWaitingForRepeat(true);
      } else if (practiceMode === 'listen-first' || practiceMode === 'record-compare') {
        pauseMedia();
      }
    }
  };

  const handleTimeUpdate = () => {
    const media = origMediaRef.current;
    if (!media) return;
    processPlaybackTick(media.currentTime, !media.paused);
  };

  const playSentenceFromStart = async (idx: number) => {
    const s = activeTranscript?.sentences[idx];
    setSelectedSentenceIndex(idx);
    setWaitingForRepeat(false);
    if (!s) return;
    if (s.startTime === null) {
      if (isSpeechSynthesisAvailable()) {
        speakJapaneseText(s.japanese, speed);
      }
      return;
    }
    if (youtubeVideoId) {
      seekMediaTo(s.startTime, true);
      return;
    }
    const media = origMediaRef.current;
    if (!media || !audioUrl) return;
    media.currentTime = s.startTime;
    setCurrentTime(s.startTime);
    await media.play();
    setIsPlaying(true);
  };

  const toggleOriginalPlay = async () => {
    if (!hasPlayableSource) return;
    setWaitingForRepeat(false);

    if (youtubeVideoId) {
      if (isPlaying) {
        ytPlayerRef.current?.pause();
        setIsPlaying(false);
      } else {
        if (
          practiceMode !== 'full-shadowing' &&
          activeSentence &&
          activeSentence.startTime !== null &&
          activeSentence.endTime !== null &&
          (currentTime < activeSentence.startTime || currentTime >= activeSentence.endTime)
        ) {
          ytPlayerRef.current?.seekTo(activeSentence.startTime, true);
        } else {
          ytPlayerRef.current?.play();
        }
        setIsPlaying(true);
      }
      return;
    }

    const media = origMediaRef.current;
    if (!media || !audioUrl) return;

    if (media.paused) {
      if (
        practiceMode !== 'full-shadowing' &&
        activeSentence &&
        activeSentence.startTime !== null &&
        activeSentence.endTime !== null &&
        (media.currentTime < activeSentence.startTime ||
          media.currentTime >= activeSentence.endTime)
      ) {
        media.currentTime = activeSentence.startTime;
      }
      await media.play();
      setIsPlaying(true);
    } else {
      media.pause();
      setIsPlaying(false);
    }
  };

  const goSentence = (delta: number) => {
    if (!activeTranscript || activeTranscript.sentences.length === 0) return;
    const len = activeTranscript.sentences.length;
    const nextIdx = (selectedSentenceIndex + delta + len) % len;
    void playSentenceFromStart(nextIdx);
  };

  const startVoiceRecord = async () => {
    if (!isMediaRecorderSupported()) {
      pushToast({
        type: 'error',
        title: 'Microphone unavailable',
        description: 'Your browser does not support audio recording.',
      });
      return;
    }
    try {
      setWaitingForRepeat(false);
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mimeType = getSupportedRecorderMimeType();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      chunksRef.current = [];
      recordStartTimeRef.current = Date.now();
      setRecordSeconds(0);

      if (myRecordingUrl) {
        URL.revokeObjectURL(myRecordingUrl);
        setMyRecordingUrl(null);
      }

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        const elapsed = Math.max(
          1,
          Math.round((Date.now() - recordStartTimeRef.current) / 1000)
        );
        setRecordSeconds(elapsed);

        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        const url = URL.createObjectURL(blob);
        setMyRecordingBlob(blob);
        setMyRecordingUrl(url);
        stream.getTracks().forEach((t) => t.stop());

        if (activeMaterial) {
          void saveRecording({
            sentenceId: activeSentence?.id,
            materialId: activeMaterial.id,
            targetJapanese: activeSentence?.japanese ?? activeMaterial.title,
            durationSeconds: elapsed,
            mimeType: blob.type || 'audio/webm',
            blob,
            mode: 'shadowing',
          });
          void recordShadowingSession(
            activeMaterial.id,
            practiceMode,
            1,
            elapsed,
            selectedSentenceIndex
          );
        }
      };

      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsRecording(true);
      timerRef.current = window.setInterval(() => {
        const elapsed = Math.max(
          0,
          Math.floor((Date.now() - recordStartTimeRef.current) / 1000)
        );
        setRecordSeconds(elapsed);
      }, 400);
    } catch {
      pushToast({
        type: 'error',
        title: 'Microphone access denied',
        description: 'Allow microphone permission in browser settings to record shadowing audio.',
      });
    }
  };

  const stopVoiceRecord = () => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    const elapsed = Math.max(
      1,
      Math.round((Date.now() - recordStartTimeRef.current) / 1000)
    );
    setRecordSeconds(elapsed);
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    setIsRecording(false);
    void recordPracticeCount('shadowing', elapsed, activeMaterial?.id);
  };

  const playMyVoice = async () => {
    const audio = myAudioRef.current;
    if (!audio || !myRecordingUrl) return;
    if (audio.paused) {
      await audio.play();
      setIsPlayingMyVoice(true);
    } else {
      audio.pause();
      setIsPlayingMyVoice(false);
    }
  };

  const compareOriginalAndMine = async () => {
    if (!myAudioRef.current || !myRecordingUrl) {
      pushToast({ type: 'info', title: 'Record your voice first to compare' });
      return;
    }

    setIsComparing(true);
    const orig = origMediaRef.current;

    if ((orig && audioUrl) || youtubeVideoId) {
      const startAt = activeSentence?.startTime ?? 0;
      const stopAt =
        activeSentence?.endTime !== null && activeSentence?.endTime !== undefined
          ? activeSentence.endTime
          : Math.min(duration || 6, startAt + 6);

      seekMediaTo(startAt, true);

      const ms = Math.max(1000, ((stopAt - startAt) / speed) * 1000);
      window.setTimeout(async () => {
        pauseMedia();
        if (myAudioRef.current) {
          myAudioRef.current.currentTime = 0;
          await myAudioRef.current.play();
          setIsPlayingMyVoice(true);
        }
        setIsComparing(false);
      }, ms);
    } else {
      myAudioRef.current.currentTime = 0;
      await myAudioRef.current.play();
      setIsPlayingMyVoice(true);
      setIsComparing(false);
    }
  };

  const getMaterialIcon = (mat: LearningMaterial) => {
    if (mat.sourceType === 'video-file') return Film;
    if (mat.sourceType === 'youtube' || mat.sourceType === 'tiktok') return Link2;
    return FileAudio;
  };

  // SCREEN 1: Select Learning Material (Shared with Listening Studio)
  if (!shadowingMaterialSelected || !activeMaterial) {
    return (
      <div className="space-y-6">
        <SectionHeader
          title="Select Learning Material"
          subtitle="All audio and transcripts imported in Listening Studio appear here automatically."
          action={
            <button
              type="button"
              onClick={() => setActiveTab('listening')}
              className="min-h-[40px] px-4 py-2 rounded-xl bg-[#2563EB]/10 dark:bg-[#3B82F6]/15 text-[#2563EB] dark:text-[#60A5FA] text-xs font-semibold whitespace-nowrap"
            >
              Import in Listening Studio
            </button>
          }
        />

        {materials.length === 0 ? (
          <EmptyState
            icon={<Headphones className="w-6 h-6" />}
            title="No learning materials imported yet"
            description="Upload an audio or video file in Listening Studio first. It will automatically appear here for shadowing."
            action={
              <button
                type="button"
                onClick={() => setActiveTab('listening')}
                className="min-h-[44px] px-5 py-2 rounded-xl bg-[#2563EB] text-white text-sm font-semibold"
              >
                Open Listening Studio
              </button>
            }
          />
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {materials.map((mat) => {
              const Icon = getMaterialIcon(mat);
              const tr = transcripts.find((t) => t.materialId === mat.id);
              const sessionCount = shadowingSessions.filter((s) => s.materialId === mat.id).length;
              const transcriptText = tr
                ? `${tr.sentences.length} synced sentences`
                : mat.transcriptStatus === 'failed'
                  ? 'Transcription failed'
                  : mat.transcriptStatus && mat.transcriptStatus !== 'idle'
                    ? `Status: ${mat.transcriptStatus}`
                    : 'No transcript';

              return (
                <button
                  key={mat.id}
                  type="button"
                  onClick={() => handleSelectMaterial(mat)}
                  className="text-left rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 hover:border-[#2563EB] dark:hover:border-[#38BDF8] p-5 transition-all duration-150 flex items-start gap-4"
                >
                  <div className="w-12 h-12 rounded-2xl bg-[#2563EB]/10 dark:bg-[#3B82F6]/15 text-[#2563EB] dark:text-[#60A5FA] flex items-center justify-center shrink-0">
                    <Icon className="w-6 h-6" />
                  </div>
                  <div className="flex-1 min-w-0 space-y-1.5">
                    <h3 className="text-base font-semibold text-[#172033] dark:text-slate-100 truncate">
                      {mat.title}
                    </h3>
                    <p className="text-xs text-[#64748B] dark:text-slate-400 truncate">
                      {mat.sourceLabel} · JLPT {mat.level}
                      {mat.durationSeconds > 0 ? ` · ${formatTime(mat.durationSeconds)}` : ''}
                    </p>
                    <p className="text-xs text-[#2563EB] dark:text-[#38BDF8] font-medium">
                      {transcriptText}
                      {mat.lastPracticedAt
                        ? ` · Practiced ${new Date(mat.lastPracticedAt).toLocaleDateString()}`
                        : sessionCount > 0
                          ? ` · ${sessionCount} sessions`
                          : ' · Not shadowed yet'}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // SCREEN 2: Shadowing Practice
  const activeModeInfo = PRACTICE_MODES.find((m) => m.id === practiceMode);

  return (
    <div className="space-y-6">
      {/* Top Bar: Back to Material Selection + Speed */}
      <section className="rounded-3xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setShadowingMaterialSelected(false)}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 hover:bg-slate-200/70 dark:hover:bg-slate-700 text-xs font-semibold text-[#172033] dark:text-slate-200 shrink-0"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Select Material</span>
            </button>
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-[#172033] dark:text-slate-100 truncate">
                {activeMaterial.title}
              </h2>
              <p className="text-xs text-[#64748B] dark:text-slate-400 truncate">
                {activeMaterial.sourceLabel} · JLPT {activeMaterial.level}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1">
            {SPEED_OPTIONS.map((spd) => (
              <button
                key={spd}
                type="button"
                onClick={() => setSpeed(spd)}
                className={`min-h-[36px] px-2.5 py-1 rounded-xl text-xs font-mono-tabular font-medium transition-colors ${
                  speed === spd
                    ? 'bg-[#2563EB] text-white'
                    : 'bg-slate-100 dark:bg-slate-800 text-[#64748B] dark:text-slate-300'
                }`}
              >
                {spd}x
              </button>
            ))}
          </div>
        </div>

        {/* 5 Practice Mode Selector */}
        <div className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800/80">
          <div className="flex flex-wrap gap-1.5">
            {PRACTICE_MODES.map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => {
                  setPracticeMode(m.id);
                  setWaitingForRepeat(false);
                }}
                className={`min-h-[38px] px-3 py-1.5 rounded-xl text-xs font-semibold transition-colors whitespace-nowrap ${
                  practiceMode === m.id
                    ? 'bg-[#8B5CF6] text-white'
                    : 'bg-[#F5F8FF] dark:bg-slate-800 text-[#64748B] dark:text-slate-300'
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>
          {activeModeInfo && (
            <p className="text-xs text-[#64748B] dark:text-slate-400">{activeModeInfo.hint}</p>
          )}
        </div>

        {youtubeVideoId && (
          <div className="max-w-xl">
            <YouTubeSyncPlayer
              ref={ytPlayerRef}
              videoId={youtubeVideoId}
              playbackRate={speed}
              onPlayStateChange={(playing) => setIsPlaying(playing)}
              onDurationChange={(d) => {
                if (Number.isFinite(d) && d > 0) setDuration(d);
              }}
              onTimeUpdate={(t, d, playing) => {
                if (Number.isFinite(d) && d > 0) setDuration(d);
                processPlaybackTick(t, playing);
              }}
            />
          </div>
        )}

        {audioUrl && (
          <video
            ref={origMediaRef}
            src={audioUrl}
            playsInline
            controls={activeMaterial.sourceType === 'video-file'}
            className={
              activeMaterial.sourceType === 'video-file'
                ? 'w-full max-h-56 rounded-2xl bg-slate-950 object-contain'
                : 'hidden'
            }
            onLoadedMetadata={(e) => {
              const d = e.currentTarget.duration;
              if (Number.isFinite(d) && d > 0) setDuration(d);
            }}
            onError={() => {
              if (activeMaterial.serverMediaKey && !audioUrl.includes('track=audio')) {
                setAudioUrl(
                  getApiUrl(`/api/media/${encodeURIComponent(activeMaterial.serverMediaKey)}?track=audio`)
                );
              }
            }}
            onTimeUpdate={handleTimeUpdate}
            onEnded={() => setIsPlaying(false)}
          />
        )}

        {/* Scrubber + A-B Repeat */}
        {hasPlayableSource ? (
          <div className="space-y-2 pt-1">
            <input
              type="range"
              aria-label="Shadowing track position"
              min={0}
              max={Math.max(1, duration)}
              step={0.1}
              value={Math.min(currentTime, Math.max(1, duration))}
              onChange={(e) => {
                const val = Number(e.target.value);
                seekMediaTo(val, isPlaying);
              }}
              className="w-full accent-[#8B5CF6] cursor-pointer"
            />
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono-tabular text-[#64748B] dark:text-slate-400">
              <span>
                {formatTime(currentTime)} / {formatTime(duration)}
              </span>

              <div className="flex flex-wrap items-center gap-2 font-sans">
                <button
                  type="button"
                  onClick={() => setLoopStartA(currentTime)}
                  className="min-h-[34px] px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs font-mono-tabular text-[#172033] dark:text-slate-200"
                >
                  Set A {loopStartA !== null ? `(${formatTime(loopStartA)})` : ''}
                </button>
                <button
                  type="button"
                  onClick={() => setLoopEndB(currentTime)}
                  className="min-h-[34px] px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs font-mono-tabular text-[#172033] dark:text-slate-200"
                >
                  Set B {loopEndB !== null ? `(${formatTime(loopEndB)})` : ''}
                </button>
                <button
                  type="button"
                  disabled={loopStartA === null || loopEndB === null || loopEndB <= loopStartA}
                  onClick={() => setAbLoopActive((v) => !v)}
                  className={`min-h-[34px] px-3 py-1 rounded-lg text-xs font-medium disabled:opacity-40 ${
                    abLoopActive
                      ? 'bg-[#2563EB] text-white'
                      : 'bg-slate-100 dark:bg-slate-800 text-[#172033] dark:text-slate-200'
                  }`}
                >
                  A-B Loop {abLoopActive ? 'On' : 'Off'}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <p className="text-xs text-[#64748B] dark:text-slate-400 bg-[#F5F8FF] dark:bg-slate-900/60 rounded-xl p-3">
            TikTok embeds do not expose direct audio scrubbing for shadowing. Import a YouTube video or local MP3/M4A/WAV/MP4 in Listening Studio for synchronized sentence looping.
          </p>
        )}
      </section>

      {/* Main Split: Synchronized Sentence Focus + Controls */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Sentence Focus */}
        <section className="lg:col-span-7 rounded-3xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 sm:p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <SectionHeader
              title="Synchronized Sentence Focus"
              subtitle={
                activeSentence
                  ? `Sentence ${selectedSentenceIndex + 1} of ${activeTranscript?.sentences.length ?? 0} · ${
                      activeSentence.startTime !== null && activeSentence.endTime !== null
                        ? `${formatTime(activeSentence.startTime)} – ${formatTime(activeSentence.endTime)}`
                        : 'Timestamp unavailable'
                    }`
                  : 'No transcript available for this material'
              }
            />

            {activeSentence && (
              <div className="flex flex-wrap items-center gap-1.5">
                {[
                  { label: 'Japanese', active: showJapanese, toggle: () => setShowJapanese((v) => !v) },
                  { label: 'Hiragana', active: showHiragana, toggle: () => setShowHiragana((v) => !v) },
                  { label: 'Romaji', active: showRomaji, toggle: () => setShowRomaji((v) => !v) },
                  { label: 'Burmese', active: showBurmese, toggle: () => setShowBurmese((v) => !v) },
                ].map((layer) => (
                  <button
                    key={layer.label}
                    type="button"
                    onClick={layer.toggle}
                    className={`min-h-[34px] px-2.5 py-1 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                      layer.active
                        ? 'bg-[#2563EB]/12 text-[#2563EB] dark:bg-[#3B82F6]/20 dark:text-[#60A5FA]'
                        : 'bg-slate-100 dark:bg-slate-800 text-[#64748B] dark:text-slate-400'
                    }`}
                  >
                    {layer.label}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => {
                    const anyVisible = showJapanese || showHiragana || showRomaji || showBurmese;
                    setShowJapanese(!anyVisible);
                    setShowHiragana(!anyVisible);
                    setShowRomaji(!anyVisible);
                    setShowBurmese(!anyVisible);
                  }}
                  className="min-h-[34px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-medium text-[#172033] dark:text-slate-200 whitespace-nowrap"
                >
                  {showJapanese || showHiragana || showRomaji || showBurmese ? (
                    <>
                      <EyeOff className="w-3.5 h-3.5" />
                      <span>Blind Mode</span>
                    </>
                  ) : (
                    <>
                      <Eye className="w-3.5 h-3.5" />
                      <span>Show Scripts</span>
                    </>
                  )}
                </button>
              </div>
            )}
          </div>

          {activeSentence ? (
            <>
              <div className="rounded-2xl bg-[#F5F8FF] dark:bg-slate-900/70 p-5 space-y-2.5">
                {!showJapanese && !showHiragana && !showRomaji && !showBurmese ? (
                  <p className="text-sm text-[#64748B] dark:text-slate-400 py-4 text-center">
                    Blind Listening Mode active — focus on native rhythm and sound, then reveal scripts to check comprehension.
                  </p>
                ) : (
                  <>
                    {showJapanese && (
                      <p className="font-jp text-xl sm:text-2xl font-bold text-[#172033] dark:text-slate-100 leading-relaxed">
                        {activeSentence.japanese}
                      </p>
                    )}
                    {showHiragana && (
                      <p className="font-jp text-sm text-[#2563EB] dark:text-[#38BDF8]">
                        {activeSentence.hiragana}
                      </p>
                    )}
                    {showRomaji && (
                      <p className="text-xs text-[#64748B] dark:text-slate-400">
                        {activeSentence.romaji}
                      </p>
                    )}
                    {showBurmese && (
                      <p className="font-mm text-sm sm:text-base text-[#172033]/90 dark:text-slate-200 pt-1 leading-relaxed">
                        {activeSentence.burmese}
                      </p>
                    )}
                  </>
                )}
              </div>

              {waitingForRepeat && (
                <div className="rounded-xl bg-[#8B5CF6]/10 dark:bg-[#8B5CF6]/20 border border-[#8B5CF6]/30 px-4 py-3 text-xs font-medium text-[#6D28D9] dark:text-[#C4B5FD]">
                  Your turn — repeat this sentence aloud or tap Record My Voice to compare.
                </div>
              )}

              {/* Sentence Navigation Controls */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => goSentence(-1)}
                    className="min-h-[42px] px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold inline-flex items-center gap-1"
                  >
                    <ChevronLeft className="w-4 h-4" />
                    <span>Previous</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void playSentenceFromStart(selectedSentenceIndex)}
                    className="min-h-[42px] px-3.5 py-2 rounded-xl bg-[#2563EB]/10 dark:bg-[#3B82F6]/15 text-[#2563EB] dark:text-[#60A5FA] text-xs font-semibold inline-flex items-center gap-1.5"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Replay Sentence</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => goSentence(1)}
                    className="min-h-[42px] px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold inline-flex items-center gap-1"
                  >
                    <span>Next</span>
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Jump Pills (functional segmented buttons) */}
              <div className="flex flex-wrap gap-1.5 pt-2 border-t border-slate-100 dark:border-slate-800/80">
                {activeTranscript?.sentences.map((s, idx) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => void playSentenceFromStart(idx)}
                    className={`min-h-[34px] px-2.5 py-1 rounded-lg text-xs font-mono-tabular font-medium transition-colors ${
                      idx === selectedSentenceIndex
                        ? 'bg-[#2563EB] text-white'
                        : 'bg-slate-100 dark:bg-slate-800 text-[#172033] dark:text-slate-300'
                    }`}
                  >
                    #{idx + 1} · {s.startTime !== null ? formatTime(s.startTime) : 'No time'}
                  </button>
                ))}
              </div>
            </>
          ) : (
            <div className="space-y-4">
              <input
                ref={subtitleInputRef}
                type="file"
                accept=".srt,.vtt,.txt,text/plain,text/vtt,application/x-subrip"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file && activeMaterial) {
                    void importSubtitleFileForMaterial(activeMaterial.id, file);
                  }
                  e.currentTarget.value = '';
                }}
              />

              <TranscriptProcessingPanel
                material={activeMaterial}
                hasTranscript={Boolean(activeTranscript)}
                onRetry={(opts) => void retryTranscription(activeMaterial.id, opts)}
                onCancel={() => cancelTranscription(activeMaterial.id)}
                onRelinkFile={(file) => void relinkMediaFile(activeMaterial.id, file)}
                onUploadSubtitle={() => subtitleInputRef.current?.click()}
              />

              {!isMaterialProcessing(activeMaterial.transcriptStatus) &&
                activeMaterial.transcriptStatus !== 'failed' &&
                activeMaterial.transcriptStatus !== 'cancelled' && (
                  <div className="rounded-2xl bg-[#F5F8FF] dark:bg-slate-900/70 p-5 space-y-3">
                    <p className="text-sm text-[#64748B] dark:text-slate-400">
                      {activeMaterial.sourceType === 'youtube'
                        ? 'YouTube playback is ready. Upload an .SRT, .VTT, or .TXT transcript file to study and shadow.'
                        : 'No synchronized transcript yet for this material.'}
                    </p>
                    {activeMaterial.sourceType === 'youtube' ? (
                      <button
                        type="button"
                        onClick={() => subtitleInputRef.current?.click()}
                        className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold"
                      >
                        <FileText className="w-3.5 h-3.5" />
                        <span>Upload .SRT / .VTT / .TXT</span>
                      </button>
                    ) : activeMaterial.audioFileId || activeMaterial.serverMediaKey ? (
                      <div className="flex flex-wrap gap-2">
                        {activeMaterial.chunks?.some((c) => c.status === 'failed') &&
                          activeMaterial.chunks?.some((c) => c.status === 'completed') && (
                            <button
                              type="button"
                              onClick={() =>
                                void retryTranscription(activeMaterial.id, { retryFailedOnly: true })
                              }
                              className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#8B5CF6] text-white text-xs font-semibold"
                            >
                              <RefreshCw className="w-3.5 h-3.5" />
                              <span>Retry Failed Chunks</span>
                            </button>
                          )}
                        <button
                          type="button"
                          onClick={() => void retryTranscription(activeMaterial.id)}
                          className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          <span>Generate Synchronized Transcript</span>
                        </button>
                      </div>
                    ) : (
                      <label className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold cursor-pointer">
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>Relink Original Video &amp; Generate Transcript</span>
                        <input
                          type="file"
                          accept="audio/*,video/mp4,video/webm,video/quicktime,video/x-m4v,video/x-matroska,.mp4,.webm,.m4v,.mov,.mkv,.mp3,.m4a,.wav,.aac,.ogg,.flac,.opus"
                          className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) void relinkMediaFile(activeMaterial.id, f);
                            e.currentTarget.value = '';
                          }}
                        />
                      </label>
                    )}
                  </div>
                )}
            </div>
          )}
        </section>

        {/* Action Deck */}
        <section className="lg:col-span-5 rounded-3xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 sm:p-6 space-y-4">
          <SectionHeader
            title="Shadow & Compare"
            subtitle="No synthetic pronunciation scores—listen & compare directly"
          />

          <div className="space-y-3">
            <button
              type="button"
              disabled={!hasPlayableSource}
              onClick={toggleOriginalPlay}
              className="w-full min-h-[48px] px-4 py-3 rounded-2xl bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors"
            >
              {isPlaying ? (
                <>
                  <Pause className="w-4 h-4 fill-current" />
                  <span>Pause Original Audio</span>
                </>
              ) : (
                <>
                  <Play className="w-4 h-4 fill-current" />
                  <span>Play Original Audio</span>
                </>
              )}
            </button>

            {activeSentence && isSpeechSynthesisAvailable() && (
              <button
                type="button"
                onClick={() => speakJapaneseText(activeSentence.japanese, speed)}
                className="w-full min-h-[44px] px-4 py-2.5 rounded-2xl bg-[#2563EB]/10 dark:bg-[#3B82F6]/15 hover:bg-[#2563EB]/20 text-[#2563EB] dark:text-[#60A5FA] text-sm font-semibold flex items-center justify-center gap-2 transition-colors"
              >
                <Volume2 className="w-4 h-4" />
                <span>Speak Reference TTS</span>
              </button>
            )}

            <button
              type="button"
              onClick={isRecording ? stopVoiceRecord : startVoiceRecord}
              className={`w-full min-h-[48px] px-4 py-3 rounded-2xl text-sm font-semibold flex items-center justify-center gap-2 transition-colors ${
                isRecording
                  ? 'bg-red-600 hover:bg-red-700 text-white'
                  : 'bg-[#8B5CF6] hover:bg-[#7C3AED] text-white'
              }`}
            >
              {isRecording ? (
                <>
                  <Square className="w-4 h-4 fill-current" />
                  <span>Stop Recording ({formatTime(recordSeconds)})</span>
                </>
              ) : (
                <>
                  <Mic className="w-4 h-4" />
                  <span>Record My Voice</span>
                </>
              )}
            </button>

            {myRecordingUrl && (
              <>
                <audio
                  ref={myAudioRef}
                  src={myRecordingUrl}
                  onEnded={() => setIsPlayingMyVoice(false)}
                />

                <div className="grid grid-cols-2 gap-2.5 pt-1">
                  <button
                    type="button"
                    onClick={playMyVoice}
                    className="min-h-[44px] px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold text-[#172033] dark:text-slate-100 flex items-center justify-center gap-1.5"
                  >
                    {isPlayingMyVoice ? (
                      <>
                        <Pause className="w-3.5 h-3.5" />
                        <span>Pause Mine</span>
                      </>
                    ) : (
                      <>
                        <Play className="w-3.5 h-3.5" />
                        <span>Play My Voice</span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={compareOriginalAndMine}
                    disabled={isComparing || !myRecordingBlob}
                    className="min-h-[44px] px-3 py-2 rounded-xl bg-[#0EA5E9]/15 hover:bg-[#0EA5E9]/25 text-xs font-semibold text-[#0284C7] dark:text-[#38BDF8] flex items-center justify-center gap-1.5 disabled:opacity-50"
                  >
                    <ArrowLeftRight className="w-3.5 h-3.5" />
                    <span>{isComparing ? 'Comparing...' : 'Compare Original vs Mine'}</span>
                  </button>
                </div>
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
