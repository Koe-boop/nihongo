/**
 * Browser Audio, Sample Waveform, Recording & Speech Recognition Utilities
 * Designed for clean separation from React UI components and future Capacitor compatibility.
 */

export function createSampleStudyWavBlob(durationSeconds: number, segmentMarkers: number[]): Blob {
  const sampleRate = 16000;
  const totalSamples = Math.max(1, Math.floor(durationSeconds * sampleRate));
  const buffer = new ArrayBuffer(44 + totalSamples * 2);
  const view = new DataView(buffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  // RIFF / WAVE PCM 16-bit mono header
  writeString(0, 'RIFF');
  view.setUint32(4, 36 + totalSamples * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, totalSamples * 2, true);

  // Soft pentatonic study chime markers at sentence boundaries so sample audio plays smoothly
  const pentatonicFreqs = [523.25, 587.33, 659.25, 783.99];
  const chimeDurationSamples = Math.floor(sampleRate * 0.45);

  for (let m = 0; m < segmentMarkers.length; m++) {
    const startSample = Math.floor(segmentMarkers[m] * sampleRate);
    const freq = pentatonicFreqs[m % pentatonicFreqs.length];
    for (let i = 0; i < chimeDurationSamples; i++) {
      const idx = startSample + i;
      if (idx >= totalSamples) break;
      const t = i / sampleRate;
      const env = Math.exp(-t * 6.5) * Math.min(1, i / 120);
      const sample = Math.sin(2 * Math.PI * freq * t) * 0.18 * env;
      const int16 = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
      view.setInt16(44 + idx * 2, int16, true);
    }
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

export function isSpeechSynthesisAvailable(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}

export function speakJapaneseText(text: string, rate = 1): void {
  if (!isSpeechSynthesisAvailable()) return;
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = 'ja-JP';
  utterance.rate = Math.max(0.5, Math.min(2, rate));
  const voices = window.speechSynthesis.getVoices();
  const jpVoice = voices.find((v) => v.lang.toLowerCase().startsWith('ja'));
  if (jpVoice) {
    utterance.voice = jpVoice;
  }
  window.speechSynthesis.speak(utterance);
}

export function stopJapaneseSpeech(): void {
  if (!isSpeechSynthesisAvailable()) return;
  window.speechSynthesis.cancel();
}

export function isMediaRecorderSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof MediaRecorder !== 'undefined'
  );
}

export interface SpeechRecognitionCtor {
  new (): {
    lang: string;
    interimResults: boolean;
    continuous: boolean;
    onresult: ((event: SpeechRecognitionResultEvent) => void) | null;
    onerror: ((event: { error: string }) => void) | null;
    onend: (() => void) | null;
    start: () => void;
    stop: () => void;
  };
}

export interface SpeechRecognitionResultEvent {
  results: {
    length: number;
    [index: number]: {
      isFinal: boolean;
      [altIndex: number]: {
        transcript: string;
        confidence: number;
      };
    };
  };
}

export function getJapaneseSpeechRecognition(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function getSupportedRecorderMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return 'audio/webm';
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  for (const type of candidates) {
    if (MediaRecorder.isTypeSupported(type)) {
      return type;
    }
  }
  return '';
}

export async function probeAudioDuration(blob: Blob): Promise<number> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const audio = new Audio();
    audio.preload = 'metadata';
    let settled = false;
    const timeout = window.setTimeout(() => finish(0), 10_000);
    const cleanup = () => {
      window.clearTimeout(timeout);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      audio.removeAttribute('src');
      audio.load();
      URL.revokeObjectURL(url);
    };
    const finish = (duration: number) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(duration);
    };
    audio.onloadedmetadata = () => {
      const duration = Number.isFinite(audio.duration) ? Math.round(audio.duration) : 0;
      finish(duration);
    };
    audio.onerror = () => finish(0);
    audio.src = url;
  });
}
