import {
  AlertCircle,
  Loader2,
  MessageSquare,
  Mic,
  MicOff,
  PhoneCall,
  PhoneOff,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  Volume2,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/ui/ConfirmDialog';
import { useNihongoStore } from '../../hooks/useNihongoStore';
import { useToast } from '../../hooks/useToast';
import { enrichJapaneseUtterance, sendKaiwaTextTurn } from '../../services/aiArchitecture';
import { isSpeechSynthesisAvailable, speakJapaneseText } from '../../services/audioEngine';
import { KaiwaLevel, KaiwaMode } from '../../types';
import { getWebSocketUrl } from '../../utils/apiConfig';

const KAIWA_MODES: KaiwaMode[] = [
  'Free Conversation',
  'Daily Life',
  'Convenience Store',
  'Restaurant',
  'Job Interview',
  'Workplace',
  'Travel',
  'Shopping',
];

const KAIWA_LEVELS: KaiwaLevel[] = [
  'Beginner',
  'Intermediate',
  'Advanced',
  'JLPT N2',
  'JLPT N1',
];

const VOICE_OPTIONS = [
  { id: 'Kore', label: 'Kore (Warm)' },
  { id: 'Zephyr', label: 'Zephyr (Bright)' },
  { id: 'Puck', label: 'Puck (Upbeat)' },
  { id: 'Charon', label: 'Charon (Calm)' },
  { id: 'Fenrir', label: 'Fenrir (Clear)' },
  { id: 'Fola', label: 'Fola (Gentle)' },
];

function appendStreamChunk(prev: string, chunk: string): string {
  if (!prev) return chunk;
  if (!chunk) return prev;
  const lastChar = prev.slice(-1);
  const firstChar = chunk.slice(0, 1);
  const needsSpace = /[a-zA-Z0-9]$/.test(lastChar) && /^[a-zA-Z0-9]/.test(firstChar);
  return needsSpace ? `${prev} ${chunk}` : `${prev}${chunk}`;
}

type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';
type VoiceTurnState = 'idle' | 'listening' | 'user-speaking' | 'ai-responding';

function float32ToBase64Pcm16(float32: Float32Array): string {
  const int16 = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const bytes = new Uint8Array(int16.buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64Pcm16ToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const int16 = new Int16Array(bytes.buffer);
  const float32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) {
    float32[i] = int16[i] / 32768;
  }
  return float32;
}

export function KaiwaStudio() {
  const {
    conversations,
    settings,
    appendKaiwaMessage,
    updateKaiwaMessage,
    clearKaiwaSession,
  } = useNihongoStore();
  const { pushToast } = useToast();

  const [selectedMode, setSelectedMode] = useState<KaiwaMode>('Free Conversation');
  const [selectedLevel, setSelectedLevel] = useState<KaiwaLevel>('Intermediate');
  const [selectedVoice, setSelectedVoice] = useState<string>('Kore');
  const [draftText, setDraftText] = useState('');
  const [isSendingText, setIsSendingText] = useState(false);
  const [autoSpeakTextReplies, setAutoSpeakTextReplies] = useState(true);

  // Layer toggles
  const [showHiragana, setShowHiragana] = useState(settings.displayLayers.showHiragana);
  const [showRomaji, setShowRomaji] = useState(settings.displayLayers.showRomaji);
  const [showBurmese, setShowBurmese] = useState(settings.displayLayers.showBurmese);

  // Live API states
  const [connectionState, setConnectionState] = useState<ConnectionState>('disconnected');
  const [voiceTurnState, setVoiceTurnState] = useState<VoiceTurnState>('idle');
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [isMicMuted, setIsMicMuted] = useState(false);
  const [waveformBars, setWaveformBars] = useState<number[]>(Array(16).fill(0.12));

  // Streaming live transcript buffers
  const [liveUserTranscript, setLiveUserTranscript] = useState('');
  const [liveAiTranscript, setLiveAiTranscript] = useState('');
  const liveUserRef = useRef('');
  const liveAiRef = useRef('');

  // Refs for WebSocket & Web Audio (avoids stale closures in onaudioprocess)
  const wsRef = useRef<WebSocket | null>(null);
  const inputAudioCtxRef = useRef<AudioContext | null>(null);
  const outputAudioCtxRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const activeSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const isMicMutedRef = useRef(false);
  const selectedModeRef = useRef<KaiwaMode>(selectedMode);
  const selectedLevelRef = useRef<KaiwaLevel>(selectedLevel);
  const selectedVoiceRef = useRef<string>(selectedVoice);
  const manualStopRef = useRef(false);
  const reconnectAttemptRef = useRef(0);
  const chatBottomRef = useRef<HTMLDivElement | null>(null);

  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => {
    isMicMutedRef.current = isMicMuted;
  }, [isMicMuted]);

  useEffect(() => {
    selectedModeRef.current = selectedMode;
    selectedLevelRef.current = selectedLevel;
    selectedVoiceRef.current = selectedVoice;
  }, [selectedMode, selectedLevel, selectedVoice]);

  const connectionStateRef = useRef<ConnectionState>('disconnected');
  const updateConnectionState = (next: ConnectionState) => {
    connectionStateRef.current = next;
    setConnectionState(next);
  };

  const activeSession = useMemo(
    () =>
      conversations.find(
        (c) => c.mode === selectedMode && c.level === selectedLevel
      ) ?? null,
    [conversations, selectedMode, selectedLevel]
  );

  const messages = activeSession?.messages ?? [];

  useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [messages.length, liveUserTranscript, liveAiTranscript]);

  const flushPlaybackQueue = () => {
    for (const src of activeSourcesRef.current) {
      try {
        src.stop();
      } catch {
        // Ignore already stopped buffer
      }
    }
    activeSourcesRef.current = [];
    nextStartTimeRef.current = 0;
  };

  const play24kPcmChunk = (base64Audio: string) => {
    const ctx = outputAudioCtxRef.current;
    if (!ctx) return;
    if (ctx.state === 'suspended') {
      void ctx.resume();
    }

    const floatData = base64Pcm16ToFloat32(base64Audio);
    const buffer = ctx.createBuffer(1, floatData.length, 24000);
    buffer.getChannelData(0).set(floatData);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.02, nextStartTimeRef.current);
    source.start(startAt);
    nextStartTimeRef.current = startAt + buffer.duration;

    activeSourcesRef.current.push(source);
    setVoiceTurnState('ai-responding');

    // Animate waveform gently during AI speech
    setWaveformBars(
      Array.from({ length: 16 }, () => 0.25 + Math.random() * 0.7)
    );

    source.onended = () => {
      activeSourcesRef.current = activeSourcesRef.current.filter((s) => s !== source);
      if (activeSourcesRef.current.length === 0 && wsRef.current?.readyState === WebSocket.OPEN) {
        setVoiceTurnState('listening');
        setWaveformBars(Array(16).fill(0.14));
      }
    };
  };

  const commitTurnTranscripts = async () => {
    const userText = liveUserRef.current.trim();
    const aiText = liveAiRef.current.trim();
    liveUserRef.current = '';
    liveAiRef.current = '';
    setLiveUserTranscript('');
    setLiveAiTranscript('');

    const mode = selectedModeRef.current;
    const level = selectedLevelRef.current;

    const enrichAndPatch = async (
      sessionId: string,
      msgId: string,
      jpText: string,
      speaker: 'user' | 'assistant'
    ) => {
      try {
        const enriched = await enrichJapaneseUtterance(jpText, speaker, mode, level);
        await updateKaiwaMessage(sessionId, msgId, {
          hiragana: enriched.hiragana,
          romaji: enriched.romaji,
          burmese: enriched.burmese,
          grammarNote: enriched.grammarNote || undefined,
          naturalSuggestion: enriched.naturalSuggestion || undefined,
        });
      } catch {
        // Keep Japanese transcript even if enrichment fails
      }
    };

    if (userText) {
      const { sessionId, messageId } = await appendKaiwaMessage(mode, level, {
        role: 'user',
        japanese: userText,
        hasVoiceMemo: true,
      });
      void enrichAndPatch(sessionId, messageId, userText, 'user');
    }

    if (aiText) {
      const { sessionId, messageId } = await appendKaiwaMessage(mode, level, {
        role: 'assistant',
        japanese: aiText,
      });
      void enrichAndPatch(sessionId, messageId, aiText, 'assistant');
    }
  };

  const teardownLiveAudio = () => {
    flushPlaybackQueue();
    if (processorRef.current) {
      try {
        processorRef.current.disconnect();
      } catch {
        // Ignore
      }
      processorRef.current.onaudioprocess = null;
      processorRef.current = null;
    }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
    }
    if (inputAudioCtxRef.current) {
      void inputAudioCtxRef.current.close().catch(() => {});
      inputAudioCtxRef.current = null;
    }
    if (outputAudioCtxRef.current) {
      void outputAudioCtxRef.current.close().catch(() => {});
      outputAudioCtxRef.current = null;
    }
    if (wsRef.current) {
      try {
        if (wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'stop' }));
        }
        wsRef.current.close();
      } catch {
        // Ignore
      }
      wsRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      manualStopRef.current = true;
      teardownLiveAudio();
    };
  }, []);

  const startLiveConversation = async () => {
    manualStopRef.current = false;
    setConnectionError(null);
    updateConnectionState('connecting');
    setVoiceTurnState('idle');

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      micStreamRef.current = stream;

      const inputCtx = new AudioContext({ sampleRate: 16000 });
      const outputCtx = new AudioContext({ sampleRate: 24000 });
      inputAudioCtxRef.current = inputCtx;
      outputAudioCtxRef.current = outputCtx;

      const ws = new WebSocket(getWebSocketUrl('/ws/kaiwa-live'));
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: 'start',
            mode: selectedModeRef.current,
            level: selectedLevelRef.current,
            voiceName: selectedVoiceRef.current,
          })
        );

        // Wire microphone PCM capture (16kHz mono Int16)
        const source = inputCtx.createMediaStreamSource(stream);
        const processor = inputCtx.createScriptProcessor(4096, 1, 1);
        processorRef.current = processor;

        processor.onaudioprocess = (e) => {
          const channel = e.inputBuffer.getChannelData(0);

          // Compute RMS energy for live mic activity & waveform
          let sum = 0;
          for (let i = 0; i < channel.length; i++) {
            sum += channel[i] * channel[i];
          }
          const rms = Math.sqrt(sum / channel.length);

          if (!isMicMutedRef.current && ws.readyState === WebSocket.OPEN) {
            const base64 = float32ToBase64Pcm16(channel);
            ws.send(JSON.stringify({ type: 'audio', audio: base64 }));

            if (activeSourcesRef.current.length === 0) {
              if (rms > 0.015) {
                setVoiceTurnState('user-speaking');
                const scale = Math.min(1, rms * 10);
                setWaveformBars(
                  Array.from({ length: 16 }, () => Math.max(0.15, scale * (0.5 + Math.random() * 0.5)))
                );
              } else {
                setVoiceTurnState('listening');
                setWaveformBars(Array(16).fill(0.14));
              }
            }
          }
        };

        source.connect(processor);
        processor.connect(inputCtx.destination);
      };

      ws.onmessage = (event) => {
        const msg = JSON.parse(event.data) as {
          type?: string;
          status?: ConnectionState;
          audio?: string;
          text?: string;
          error?: string;
        };

        if (msg.type === 'status' && msg.status) {
          updateConnectionState(msg.status);
          if (msg.status === 'connected') {
            reconnectAttemptRef.current = 0;
            setVoiceTurnState('listening');
          }
        } else if (msg.type === 'audio' && msg.audio) {
          play24kPcmChunk(msg.audio);
        } else if (msg.type === 'input_transcript' && msg.text) {
          liveUserRef.current = appendStreamChunk(liveUserRef.current, msg.text);
          setLiveUserTranscript(liveUserRef.current);
        } else if (msg.type === 'output_transcript' && msg.text) {
          liveAiRef.current = appendStreamChunk(liveAiRef.current, msg.text);
          setLiveAiTranscript(liveAiRef.current);
        } else if (msg.type === 'interrupted') {
          flushPlaybackQueue();
          setVoiceTurnState('listening');
        } else if (msg.type === 'turn_complete') {
          void commitTurnTranscripts();
        } else if (msg.type === 'error') {
          setConnectionError(msg.error || 'Live AI Kaiwa connection error.');
          updateConnectionState('error');
          teardownLiveAudio();
        }
      };

      ws.onerror = () => {
        if (!manualStopRef.current) {
          setConnectionError('WebSocket connection error with Live AI service.');
          updateConnectionState('error');
        }
      };

      ws.onclose = () => {
        if (connectionStateRef.current === 'error') {
          setVoiceTurnState('idle');
          return;
        }
        if (!manualStopRef.current && reconnectAttemptRef.current < 1) {
          reconnectAttemptRef.current += 1;
          updateConnectionState('reconnecting');
          teardownLiveAudio();
          window.setTimeout(() => {
            if (!manualStopRef.current) {
              void startLiveConversation();
            }
          }, 1500);
          return;
        }
        if (!manualStopRef.current) {
          updateConnectionState('disconnected');
          setVoiceTurnState('idle');
        }
      };
    } catch (err) {
      const msg =
        err instanceof Error && err.name === 'NotAllowedError'
          ? 'Microphone permission denied. Please allow microphone access to start Live Voice Kaiwa.'
          : err instanceof Error
            ? err.message
            : 'Unable to access microphone.';
      setConnectionError(msg);
      updateConnectionState('error');
      teardownLiveAudio();
      pushToast({ type: 'error', title: 'Live Voice failed', description: msg });
    }
  };

  const stopLiveConversation = () => {
    manualStopRef.current = true;
    void commitTurnTranscripts();
    teardownLiveAudio();
    updateConnectionState('disconnected');
    setVoiceTurnState('idle');
    setWaveformBars(Array(16).fill(0.12));
  };

  const handleSendTextMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = draftText.trim();
    if (!trimmed || isSendingText) return;

    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      setDraftText('');
      wsRef.current.send(JSON.stringify({ type: 'text', text: trimmed }));
      const { sessionId, messageId } = await appendKaiwaMessage(selectedMode, selectedLevel, {
        role: 'user',
        japanese: trimmed,
      });
      try {
        const enriched = await enrichJapaneseUtterance(trimmed, 'user', selectedMode, selectedLevel);
        void updateKaiwaMessage(sessionId, messageId, {
          hiragana: enriched.hiragana,
          romaji: enriched.romaji,
          burmese: enriched.burmese,
          grammarNote: enriched.grammarNote || undefined,
          naturalSuggestion: enriched.naturalSuggestion || undefined,
        });
      } catch {
        // Ignore enrichment failure
      }
      return;
    }

    // Text-based AI Sensei roleplay mode (works without microphone / live WebSocket)
    setDraftText('');
    setIsSendingText(true);
    try {
      const historyPayload = messages
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .slice(-10)
        .map((m) => ({
          role: m.role as 'user' | 'assistant',
          japanese: m.japanese,
        }));

      const { sessionId, messageId } = await appendKaiwaMessage(selectedMode, selectedLevel, {
        role: 'user',
        japanese: trimmed,
      });

      const reply = await sendKaiwaTextTurn(
        selectedMode,
        selectedLevel,
        trimmed,
        historyPayload
      );

      await updateKaiwaMessage(sessionId, messageId, {
        hiragana: reply.userHiragana || undefined,
        romaji: reply.userRomaji || undefined,
        burmese: reply.userBurmese || undefined,
        grammarNote: reply.grammarNote || undefined,
        naturalSuggestion: reply.naturalSuggestion || undefined,
      });

      await appendKaiwaMessage(selectedMode, selectedLevel, {
        role: 'assistant',
        japanese: reply.japanese,
        hiragana: reply.hiragana,
        romaji: reply.romaji,
        burmese: reply.burmese,
      });

      if (autoSpeakTextReplies && isSpeechSynthesisAvailable()) {
        speakJapaneseText(reply.japanese, settings.defaultPlaybackSpeed || 0.95);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to send message.';
      pushToast({
        type: 'error',
        title: 'AI Kaiwa reply failed',
        description: msg,
      });
    } finally {
      setIsSendingText(false);
    }
  };

  const isLiveActive =
    connectionState === 'connected' ||
    connectionState === 'connecting' ||
    connectionState === 'reconnecting';

  const statusBadgeText =
    connectionState === 'error'
      ? 'Connection Error'
      : connectionState === 'connecting'
        ? 'Connecting to Gemini Live...'
        : connectionState === 'reconnecting'
          ? 'Reconnecting...'
          : voiceTurnState === 'user-speaking'
            ? 'User is speaking'
            : voiceTurnState === 'ai-responding'
              ? 'AI is responding'
              : connectionState === 'connected'
                ? 'AI is listening'
                : 'Ready to start live voice';

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <section className="relative overflow-hidden rounded-3xl bg-[#172033] text-white">
        <img
          src="/src/assets/images/kaiwa_cafe_conversation_1797070437963.jpg"
          alt="Japanese cafe conversation setting"
          referrerPolicy="no-referrer"
          className="absolute inset-0 w-full h-full object-cover"
        />
        <div className="absolute inset-0 bg-gradient-to-r from-[#0F172A]/92 via-[#172033]/82 to-[#1E3A8A]/70" />
        <div className="relative z-10 p-6 sm:p-7 flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <div className="space-y-2 max-w-2xl">
            <p className="text-xs font-medium text-sky-200">
              Gemini Live Bidirectional Audio · Native Japanese Tutor
            </p>
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight">
              Live AI Kaiwa Studio
            </h1>
            <p className="text-xs sm:text-sm text-slate-200/90 leading-relaxed">
              Speak naturally in Japanese. Your AI conversation partner listens in real time, responds with voice, suggests natural phrasing, and explains tricky points in Burmese.
            </p>
          </div>

          {activeSession && messages.length > 0 && (
            <button
              type="button"
              onClick={() => setConfirmClear(true)}
              className="min-h-[42px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white/15 hover:bg-white/25 backdrop-blur-sm text-xs font-semibold text-white whitespace-nowrap self-start sm:self-end"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Clear History</span>
            </button>
          )}
        </div>
      </section>

      {/* Mode & Difficulty Settings */}
      <section className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-4 sm:p-5 space-y-4">
        <div className="space-y-2">
          <span className="block text-xs font-medium text-[#64748B] dark:text-slate-400">
            Conversation Mode
          </span>
          <div className="flex flex-wrap gap-1.5">
            {KAIWA_MODES.map((mode) => (
              <button
                key={mode}
                type="button"
                disabled={isLiveActive}
                onClick={() => setSelectedMode(mode)}
                className={`min-h-[38px] px-3 py-1.5 rounded-xl text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-60 ${
                  selectedMode === mode
                    ? 'bg-[#2563EB] text-white'
                    : 'bg-[#F5F8FF] dark:bg-slate-800 text-[#172033] dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700'
                }`}
              >
                {mode}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 pt-3 border-t border-slate-100 dark:border-slate-800/80">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-[#64748B] dark:text-slate-400 mr-1">
              Difficulty:
            </span>
            {KAIWA_LEVELS.map((lvl) => (
              <button
                key={lvl}
                type="button"
                disabled={isLiveActive}
                onClick={() => setSelectedLevel(lvl)}
                className={`min-h-[34px] px-2.5 py-1 rounded-lg text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-60 ${
                  selectedLevel === lvl
                    ? 'bg-[#0EA5E9] text-white'
                    : 'bg-slate-100 dark:bg-slate-800 text-[#64748B] dark:text-slate-400'
                }`}
              >
                {lvl}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 text-xs text-[#64748B] dark:text-slate-400">
              <span className="font-medium">Voice:</span>
              <select
                value={selectedVoice}
                disabled={isLiveActive}
                onChange={(e) => setSelectedVoice(e.target.value)}
                className="h-8 px-2 rounded-lg bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs text-[#172033] dark:text-slate-200 disabled:opacity-60"
              >
                {VOICE_OPTIONS.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.label}
                  </option>
                ))}
              </select>
            </label>

            {isSpeechSynthesisAvailable() && (
              <button
                type="button"
                onClick={() => setAutoSpeakTextReplies((v) => !v)}
                className={`min-h-[34px] px-2.5 py-1 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                  autoSpeakTextReplies
                    ? 'bg-[#0EA5E9]/15 text-[#0284C7] dark:text-[#38BDF8]'
                    : 'bg-slate-100 dark:bg-slate-800 text-[#64748B] dark:text-slate-400'
                }`}
              >
                Auto-Speak: {autoSpeakTextReplies ? 'On' : 'Off'}
              </button>
            )}

            {[
              { label: 'Hiragana', active: showHiragana, toggle: () => setShowHiragana((v) => !v) },
              { label: 'Romaji', active: showRomaji, toggle: () => setShowRomaji((v) => !v) },
              { label: 'Burmese', active: showBurmese, toggle: () => setShowBurmese((v) => !v) },
            ].map((l) => (
              <button
                key={l.label}
                type="button"
                onClick={l.toggle}
                className={`min-h-[34px] px-2.5 py-1 rounded-lg text-xs font-medium transition-colors ${
                  l.active
                    ? 'bg-[#2563EB]/12 text-[#2563EB] dark:bg-[#3B82F6]/20 dark:text-[#60A5FA]'
                    : 'bg-slate-100 dark:bg-slate-800 text-[#64748B] dark:text-slate-400'
                }`}
              >
                {l.label}
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* Live Voice Stage + Live Transcript Split */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Live Voice Control Panel */}
        <section className="lg:col-span-5 rounded-3xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-6 flex flex-col items-center text-center space-y-5">
          <div className="space-y-1">
            <p
              className={`text-xs font-semibold ${
                connectionState === 'error'
                  ? 'text-red-600 dark:text-red-400'
                  : voiceTurnState === 'user-speaking'
                    ? 'text-[#16A34A] dark:text-emerald-400'
                    : voiceTurnState === 'ai-responding'
                      ? 'text-[#8B5CF6] dark:text-[#A78BFA]'
                      : isLiveActive
                        ? 'text-[#2563EB] dark:text-[#38BDF8]'
                        : 'text-[#64748B] dark:text-slate-400'
              }`}
            >
              {statusBadgeText}
            </p>
            <h2 className="text-lg font-bold text-[#172033] dark:text-slate-100">
              {selectedMode} · {selectedLevel}
            </h2>
          </div>

          {/* Large Interactive Mic / Voice Orb */}
          <div className="relative flex items-center justify-center py-2">
            <button
              type="button"
              onClick={isLiveActive ? () => setIsMicMuted((m) => !m) : () => void startLiveConversation()}
              aria-label={
                isLiveActive
                  ? isMicMuted
                    ? 'Unmute microphone'
                    : 'Mute microphone'
                  : 'Start Live Conversation'
              }
              className={`w-28 h-28 rounded-full flex items-center justify-center shadow-xl transition-transform active:scale-95 ${
                connectionState === 'error'
                  ? 'bg-red-600 text-white'
                  : voiceTurnState === 'ai-responding'
                    ? 'bg-gradient-to-br from-[#8B5CF6] to-[#2563EB] text-white shadow-violet-600/25'
                    : voiceTurnState === 'user-speaking'
                      ? 'bg-gradient-to-br from-[#16A34A] to-[#0EA5E9] text-white shadow-emerald-600/25'
                      : isLiveActive
                        ? isMicMuted
                          ? 'bg-slate-600 text-white'
                          : 'bg-gradient-to-br from-[#2563EB] to-[#0EA5E9] text-white shadow-blue-600/25'
                        : 'bg-gradient-to-br from-[#2563EB] to-[#0EA5E9] hover:brightness-105 text-white shadow-blue-600/25'
              }`}
            >
              {isLiveActive ? (
                isMicMuted ? (
                  <MicOff className="w-10 h-10" />
                ) : (
                  <Mic className="w-10 h-10" />
                )
              ) : (
                <PhoneCall className="w-10 h-10" />
              )}
            </button>
          </div>

          {/* Real-Time Audio Waveform Visualization */}
          <div
            aria-hidden="true"
            className="h-12 flex items-center justify-center gap-1.5 w-full max-w-[240px]"
          >
            {waveformBars.map((level, idx) => (
              <span
                key={idx}
                className={`w-1.5 rounded-full transition-all duration-100 ${
                  voiceTurnState === 'ai-responding'
                    ? 'bg-[#8B5CF6]'
                    : voiceTurnState === 'user-speaking'
                      ? 'bg-[#16A34A]'
                      : isLiveActive
                        ? 'bg-[#2563EB] dark:bg-[#38BDF8]'
                        : 'bg-slate-300 dark:bg-slate-700'
                }`}
                style={{ height: `${Math.max(6, Math.round(level * 44))}px` }}
              />
            ))}
          </div>

          {/* Primary Connection Action Buttons */}
          <div className="w-full space-y-2.5">
            {!isLiveActive ? (
              <button
                type="button"
                onClick={() => void startLiveConversation()}
                className="w-full min-h-[48px] px-5 py-3 rounded-2xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-sm font-semibold flex items-center justify-center gap-2 shadow-sm"
              >
                <PhoneCall className="w-4 h-4" />
                <span>Start Live Conversation</span>
              </button>
            ) : (
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => setIsMicMuted((m) => !m)}
                  className={`min-h-[46px] px-3 py-2.5 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 ${
                    isMicMuted
                      ? 'bg-amber-100 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300'
                      : 'bg-slate-100 dark:bg-slate-800 text-[#172033] dark:text-slate-100'
                  }`}
                >
                  {isMicMuted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
                  <span>{isMicMuted ? 'Mic Muted' : 'Mute Mic'}</span>
                </button>
                <button
                  type="button"
                  onClick={stopLiveConversation}
                  className="min-h-[46px] px-3 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5"
                >
                  <PhoneOff className="w-4 h-4" />
                  <span>End Session</span>
                </button>
              </div>
            )}
          </div>

          {connectionError && (
            <div className="w-full rounded-2xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 p-4 text-left space-y-2.5">
              <div className="flex items-start gap-2 text-xs text-red-700 dark:text-red-300">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span className="leading-relaxed">{connectionError}</span>
              </div>
              <button
                type="button"
                onClick={() => void startLiveConversation()}
                className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-semibold"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Reconnect</span>
              </button>
            </div>
          )}
        </section>

        {/* Live Transcript Stream */}
        <section className="lg:col-span-7 rounded-3xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 overflow-hidden flex flex-col">
          <div className="px-5 py-3.5 bg-[#F5F8FF] dark:bg-slate-900/70 border-b border-slate-200/70 dark:border-slate-800 flex items-center justify-between gap-2 text-xs text-[#64748B] dark:text-slate-400">
            <span className="font-medium">Live Conversation Transcript</span>
            <span className="font-mono-tabular">
              {messages.length} saved turns
            </span>
          </div>

          <div className="p-5 space-y-4 min-h-[360px] max-h-[540px] overflow-y-auto">
            {messages.length === 0 && !liveUserTranscript && !liveAiTranscript ? (
              <div className="py-12 text-center space-y-2">
                <div className="w-11 h-11 mx-auto rounded-2xl bg-[#2563EB]/10 dark:bg-[#3B82F6]/15 text-[#2563EB] dark:text-[#60A5FA] flex items-center justify-center">
                  <MessageSquare className="w-5 h-5" />
                </div>
                <p className="text-sm font-semibold text-[#172033] dark:text-slate-100">
                  Start speaking Japanese with AI Sensei
                </p>
                <p className="text-xs text-[#64748B] dark:text-slate-400 max-w-md mx-auto leading-relaxed">
                  Click &quot;Start Live Conversation&quot; to open a real-time Gemini Live voice stream. Your Japanese speech and AI replies will transcribe here automatically with Hiragana, Romaji, and Burmese translations.
                </p>
              </div>
            ) : (
              <>
                {messages.map((msg) => {
                  const isUser = msg.role === 'user';
                  return (
                    <div
                      key={msg.id}
                      className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
                    >
                      <div
                        className={`max-w-[90%] sm:max-w-[82%] rounded-2xl px-4 py-3.5 space-y-1.5 ${
                          isUser
                            ? 'bg-[#2563EB] text-white'
                            : 'bg-[#F5F8FF] dark:bg-slate-800/90 text-[#172033] dark:text-slate-100 border border-slate-200/70 dark:border-slate-700/70'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <p className="font-jp text-sm sm:text-base font-semibold leading-relaxed">
                            {msg.japanese}
                          </p>
                          {isSpeechSynthesisAvailable() && (
                            <button
                              type="button"
                              onClick={() => speakJapaneseText(msg.japanese, 0.95)}
                              aria-label="Replay spoken phrase"
                              className={`p-1 rounded-lg shrink-0 ${
                                isUser
                                  ? 'text-sky-100 hover:bg-white/15'
                                  : 'text-[#2563EB] dark:text-[#38BDF8] hover:bg-white dark:hover:bg-slate-700'
                              }`}
                            >
                              <Volume2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>

                        {showHiragana && msg.hiragana && (
                          <p
                            className={`font-jp text-xs ${
                              isUser ? 'text-sky-100' : 'text-[#2563EB] dark:text-[#38BDF8]'
                            }`}
                          >
                            {msg.hiragana}
                          </p>
                        )}
                        {showRomaji && msg.romaji && (
                          <p
                            className={`text-xs ${
                              isUser ? 'text-sky-100/85' : 'text-[#64748B] dark:text-slate-400'
                            }`}
                          >
                            {msg.romaji}
                          </p>
                        )}
                        {showBurmese && msg.burmese && (
                          <p
                            className={`font-mm text-xs sm:text-sm pt-1 leading-relaxed ${
                              isUser ? 'text-white/95' : 'text-[#172033]/90 dark:text-slate-200'
                            }`}
                          >
                            {msg.burmese}
                          </p>
                        )}
                        {(msg.naturalSuggestion || msg.grammarNote) && (
                          <div
                            className={`mt-2 pt-2 border-t text-xs space-y-1 ${
                              isUser
                                ? 'border-white/20 text-sky-100'
                                : 'border-slate-200/80 dark:border-slate-700 text-[#64748B] dark:text-slate-300'
                            }`}
                          >
                            {msg.naturalSuggestion && (
                              <p className="font-jp flex items-center gap-1.5">
                                <Sparkles className="w-3.5 h-3.5 shrink-0" />
                                <span>
                                  Natural phrasing: <strong>{msg.naturalSuggestion}</strong>
                                </span>
                              </p>
                            )}
                            {msg.grammarNote && (
                              <p className="font-mm leading-relaxed">{msg.grammarNote}</p>
                            )}
                          </div>
                        )}
                      </div>
                      <span className="mt-1 px-1 text-[11px] text-[#64748B] dark:text-slate-500">
                        {isUser ? 'You' : 'AI Sensei'}
                      </span>
                    </div>
                  );
                })}

                {/* Active Streaming Bubbles */}
                {liveUserTranscript && (
                  <div className="flex flex-col items-end">
                    <div className="max-w-[85%] rounded-2xl px-4 py-3 bg-[#2563EB]/85 text-white">
                      <p className="font-jp text-sm sm:text-base">{liveUserTranscript}</p>
                    </div>
                    <span className="mt-1 px-1 text-[11px] text-[#64748B]">You · Speaking...</span>
                  </div>
                )}

                {liveAiTranscript && (
                  <div className="flex flex-col items-start">
                    <div className="max-w-[85%] rounded-2xl px-4 py-3 bg-[#F5F8FF] dark:bg-slate-800 border border-[#2563EB]/40 text-[#172033] dark:text-slate-100">
                      <p className="font-jp text-sm sm:text-base">{liveAiTranscript}</p>
                    </div>
                    <span className="mt-1 px-1 text-[11px] text-[#8B5CF6]">AI Sensei · Speaking...</span>
                  </div>
                )}
                <div ref={chatBottomRef} />
              </>
            )}
          </div>

          {/* Text Input: works in Live Voice session AND offline/text AI Sensei mode */}
          <form
            onSubmit={handleSendTextMessage}
            className="p-3 sm:p-4 border-t border-slate-200/80 dark:border-slate-800 bg-white dark:bg-[#0F172A] flex items-center gap-2"
          >
            <input
              type="text"
              value={draftText}
              onChange={(e) => setDraftText(e.target.value)}
              disabled={isSendingText}
              placeholder={
                isLiveActive
                  ? 'Type a Japanese message during live session...'
                  : 'Type Japanese or English to chat with AI Sensei...'
              }
              className="flex-1 h-11 px-4 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm font-jp focus:outline-none focus:ring-2 focus:ring-[#2563EB] disabled:opacity-60"
            />

            <button
              type="submit"
              disabled={isSendingText || !draftText.trim()}
              aria-label="Send message to AI Sensei"
              className="min-h-[44px] px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 text-white text-sm font-semibold inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap"
            >
              {isSendingText ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Send className="w-4 h-4" />
              )}
              <span className="hidden sm:inline">{isSendingText ? 'Sending...' : 'Send'}</span>
            </button>
          </form>
        </section>
      </div>

      <ConfirmDialog
        open={confirmClear}
        title="Clear conversation history?"
        description={`All messages in "${selectedMode} (${selectedLevel})" will be removed from local storage.`}
        confirmLabel="Clear History"
        destructive
        onCancel={() => setConfirmClear(false)}
        onConfirm={() => {
          if (activeSession) {
            void clearKaiwaSession(activeSession.id);
          }
          setConfirmClear(false);
        }}
      />
    </div>
  );
}
