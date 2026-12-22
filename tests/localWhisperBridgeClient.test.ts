import assert from 'node:assert/strict';
import { Capacitor } from '@capacitor/core';
import { checkLocalWhisperBridge, isLocalWhisperSupported, transcribeWithLocalWhisper } from '../src/services/localWhisperBridge';

const originalFetch = globalThis.fetch;
const originalGetPlatform = Capacitor.getPlatform;
const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];

async function run() {
  try {
    Capacitor.getPlatform = () => 'android';
    assert.equal(isLocalWhisperSupported(), false);
    let androidFetchCount = 0;
    globalThis.fetch = (async () => {
      androidFetchCount += 1;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    await assert.rejects(checkLocalWhisperBridge('local-test-token'), /not available on Android/);
    await assert.rejects(
      transcribeWithLocalWhisper(
        new File(['local media'], 'android.webm', { type: 'video/webm' }),
        'local-test-token',
        new AbortController().signal,
        () => {},
      ),
      /not available on Android/,
    );
    assert.equal(androidFetchCount, 0);

    Capacitor.getPlatform = () => 'web';
    assert.equal(isLocalWhisperSupported(), true);
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init });
      return new Response(JSON.stringify({ ok: true, engine: 'whisper-cli', language: 'ja' }), { status: 200 });
    }) as typeof fetch;
    await checkLocalWhisperBridge('local-test-token');
    assert.equal(String(calls[0].input), 'http://127.0.0.1:43187/health');
    assert.equal(new Headers(calls[0].init?.headers).get('authorization'), 'Bearer local-test-token');
    assert.equal((calls[0].init as RequestInit & { targetAddressSpace?: string }).targetAddressSpace, 'loopback');

    const cues = '1\n00:00:00,000 --> 00:00:01,000\nこんにちは。\n';
    const progressEvents: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init });
      return new Response([
        JSON.stringify({ stage: 'receiving', message: 'Receiving media.' }),
        JSON.stringify({ stage: 'converting', message: 'Converting.' }),
        JSON.stringify({ stage: 'transcribing', message: 'Transcribing.' }),
        JSON.stringify({ stage: 'completed', srt: cues }),
      ].join('\n') + '\n', { status: 200 });
    }) as typeof fetch;
    const file = new File(['local media'], 'authorized clip.webm', { type: 'video/webm' });
    const transcript = await transcribeWithLocalWhisper(file, 'local-test-token', new AbortController().signal, (event) => progressEvents.push(event.stage));
    assert.equal(transcript, cues);
    assert.deepEqual(progressEvents, ['receiving', 'converting', 'transcribing', 'completed']);
    const request = calls.at(-1)!;
    assert.equal(String(request.input), 'http://127.0.0.1:43187/transcribe');
    assert.equal(new Headers(request.init?.headers).get('x-file-name'), encodeURIComponent(file.name));
    assert.equal(new Headers(request.init?.headers).get('content-type'), 'application/octet-stream');
    assert.equal(request.init?.body, file);

    globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'Bridge token was rejected.' }), { status: 401 })) as typeof fetch;
    await assert.rejects(checkLocalWhisperBridge('wrong'), /token was rejected/i);
    console.log('PASS: Local bridge health, loopback request, streamed progress, selected-file headers and Japanese SRT response');
  } finally {
    Capacitor.getPlatform = originalGetPlatform;
    globalThis.fetch = originalFetch;
  }
}

void run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
