import { Capacitor } from '@capacitor/core';

export const LOCAL_WHISPER_BRIDGE_URL = 'http://127.0.0.1:43187';

export function isLocalWhisperSupported(): boolean {
  return Capacitor.getPlatform() !== 'android';
}

function assertLocalWhisperSupported(): void {
  if (!isLocalWhisperSupported()) {
    throw new Error('Local Whisper is not available on Android.');
  }
}

export type LocalWhisperProgress = {
  stage: 'receiving' | 'converting' | 'transcribing' | 'completed' | 'failed';
  message?: string;
  srt?: string;
  error?: string;
};

type LoopbackRequestInit = RequestInit & { targetAddressSpace?: 'loopback' };

function loopbackFetch(url: string, init: RequestInit, token: string) {
  assertLocalWhisperSupported();
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  return fetch(url, {
    ...init,
    headers,
    credentials: 'omit',
    // Chrome's Local Network Access check for secure pages talking to loopback.
    targetAddressSpace: 'loopback',
  } as LoopbackRequestInit);
}

function bridgeError(error: unknown) {
  if (error instanceof TypeError) {
    return new Error('Cannot reach the local Whisper Bridge. Start it on this computer, allow local network access in Chrome, then retry.');
  }
  return error instanceof Error ? error : new Error('The local Whisper Bridge request failed.');
}

export async function checkLocalWhisperBridge(token: string, signal?: AbortSignal): Promise<void> {
  let response: Response;
  try {
    response = await loopbackFetch(`${LOCAL_WHISPER_BRIDGE_URL}/health`, { method: 'GET', signal }, token);
  } catch (error) {
    throw bridgeError(error);
  }
  if (response.status === 401) throw new Error('Bridge token was rejected. Copy the current token from the bridge window and retry.');
  if (!response.ok) throw new Error(`Local Whisper Bridge health check failed (${response.status}).`);
  const result = await response.json() as { ok?: boolean; engine?: string; language?: string };
  if (!result.ok || result.engine !== 'whisper-cli' || result.language !== 'ja') {
    throw new Error('The local service responded, but it is not a compatible Japanese Whisper Bridge.');
  }
}

export async function transcribeWithLocalWhisper(
  file: File,
  token: string,
  signal: AbortSignal,
  onProgress: (progress: LocalWhisperProgress) => void,
): Promise<string> {
  let response: Response;
  try {
    response = await loopbackFetch(`${LOCAL_WHISPER_BRIDGE_URL}/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent(file.name),
      },
      body: file,
      signal,
    }, token);
  } catch (error) {
    throw bridgeError(error);
  }
  if (!response.ok) {
    const result = await response.json().catch(() => ({})) as { error?: string };
    if (response.status === 401) throw new Error('Bridge token was rejected. Copy the current token from the bridge window and retry.');
    throw new Error(result.error || `Local transcription request failed (${response.status}).`);
  }
  if (!response.body) throw new Error('The local Bridge did not return transcription progress.');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let resultSrt: string | null = null;
  try {
    while (true) {
      const { done, value } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line) as LocalWhisperProgress;
        onProgress(event);
        if (event.stage === 'failed') throw new Error(event.error || 'Local transcription failed.');
        if (event.stage === 'completed') resultSrt = event.srt ?? null;
      }
      if (done) break;
    }
    if (pending.trim()) {
      const event = JSON.parse(pending) as LocalWhisperProgress;
      onProgress(event);
      if (event.stage === 'failed') throw new Error(event.error || 'Local transcription failed.');
      if (event.stage === 'completed') resultSrt = event.srt ?? null;
    }
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('The local Bridge returned an invalid progress response.');
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (!resultSrt?.trim()) throw new Error('Whisper returned no timestamped Japanese subtitles.');
  return resultSrt;
}
