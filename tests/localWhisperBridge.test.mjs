import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createBridgeServer, isAllowedOrigin, isValidUploadName, tokenMatches } from '../scripts/localWhisperBridge.mjs';

const token = 'a'.repeat(43);
const origins = ['https://nihongo-wxkg.onrender.com', 'http://127.0.0.1:3000'];
const srt = '1\n00:00:00,000 --> 00:00:01,500\nこんにちは。\n';
let server;
let baseUrl;
let receivedPath;
let callCount = 0;

before(async () => {
  server = createBridgeServer({
    token,
    allowedOrigins: origins,
    transcribe: async ({ inputPath }) => {
      receivedPath = inputPath;
      callCount += 1;
      return srt;
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test('uses exact origin allowlisting and constant-time token comparison', () => {
  assert.equal(isAllowedOrigin(origins[0], origins), true);
  assert.equal(isAllowedOrigin('https://evil.example', origins), false);
  assert.equal(isAllowedOrigin('https://nihongo-wxkg.onrender.com.evil', origins), false);
  assert.equal(tokenMatches(token, token), true);
  assert.equal(tokenMatches('wrong', token), false);
});

test('accepts supported media file extensions and rejects pathless or unsupported names', () => {
  assert.equal(isValidUploadName(encodeURIComponent('lesson.webm')), true);
  assert.equal(isValidUploadName(encodeURIComponent('lesson.mp3')), true);
  assert.equal(isValidUploadName(encodeURIComponent('lesson.exe')), false);
  assert.equal(isValidUploadName('%E0%A4%A'), false);
});

test('health endpoint requires bearer token and returns only exact CORS origin', async () => {
  const missing = await fetch(`${baseUrl}/health`, { headers: { Origin: origins[0] } });
  assert.equal(missing.status, 401);
  const ok = await fetch(`${baseUrl}/health`, { headers: { Origin: origins[0], Authorization: `Bearer ${token}` } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('access-control-allow-origin'), origins[0]);
  assert.notEqual(ok.headers.get('access-control-allow-origin'), '*');
  const denied = await fetch(`${baseUrl}/health`, { headers: { Origin: 'https://evil.example', Authorization: `Bearer ${token}` } });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
});

test('preflight permits only required headers, methods, and exact origins', async () => {
  const response = await fetch(`${baseUrl}/transcribe`, {
    method: 'OPTIONS',
    headers: {
      Origin: origins[1],
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type,x-file-name',
      'Access-Control-Request-Private-Network': 'true',
    },
  });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), origins[1]);
  assert.equal(response.headers.get('access-control-allow-private-network'), 'true');
  const denied = await fetch(`${baseUrl}/transcribe`, {
    method: 'OPTIONS',
    headers: { Origin: origins[0], 'Access-Control-Request-Method': 'DELETE' },
  });
  assert.equal(denied.status, 403);
});

test('transcription streams selected media to the injected worker and returns SRT, then cleans temporary files', async () => {
  const response = await fetch(`${baseUrl}/transcribe`, {
    method: 'POST',
    headers: {
      Origin: origins[0],
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent('selected.webm'),
    },
    body: Buffer.from('user-selected media'),
  });
  assert.equal(response.status, 200);
  const events = (await response.text()).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(events.at(-1).stage, 'completed');
  assert.equal(events.at(-1).srt, srt);
  assert.equal(callCount, 1);
  await assert.rejects(import('node:fs/promises').then(({ access }) => access(receivedPath)));
});

test('rejects wrong token and unsupported content type before processing', async () => {
  const wrongToken = await fetch(`${baseUrl}/transcribe`, {
    method: 'POST',
    headers: { Origin: origins[0], Authorization: 'Bearer wrong', 'Content-Type': 'application/octet-stream', 'X-File-Name': 'x.wav' },
    body: Buffer.from('data'),
  });
  assert.equal(wrongToken.status, 401);
  const unsupported = await fetch(`${baseUrl}/transcribe`, {
    method: 'POST',
    headers: { Origin: origins[0], Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'x.exe' },
    body: Buffer.from('data'),
  });
  assert.equal(unsupported.status, 415);
  assert.equal(callCount, 1);
});

test('enforces the byte limit on streamed uploads even without a Content-Length header', async () => {
  const limitedServer = createBridgeServer({
    token,
    allowedOrigins: origins,
    maxRequestBytes: 3,
    transcribe: async () => { throw new Error('The oversized request must not reach transcription.'); },
  });
  await new Promise((resolve) => limitedServer.listen(0, '127.0.0.1', resolve));
  try {
    const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('more than three bytes')); controller.close(); } });
    const response = await fetch(`http://127.0.0.1:${limitedServer.address().port}/transcribe`, {
      method: 'POST',
      headers: { Origin: origins[0], Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'x.wav' },
      body,
      duplex: 'half',
    });
    const events = (await response.text()).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(events.at(-1).stage, 'failed');
    assert.match(events.at(-1).error, /2 GB/);
  } finally {
    await new Promise((resolve) => limitedServer.close(resolve));
  }
});

test('cancellation aborts the active worker and removes its temporary input', async () => {
  let receivedPath;
  let workerAborted = false;
  const cancelServer = createBridgeServer({
    token,
    allowedOrigins: origins,
    transcribe: async ({ inputPath, signal, onProgress }) => {
      receivedPath = inputPath;
      onProgress({ stage: 'transcribing', message: 'Test worker started.' });
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      workerAborted = true;
      throw new DOMException('Aborted', 'AbortError');
    },
  });
  await new Promise((resolve) => cancelServer.listen(0, '127.0.0.1', resolve));
  const controller = new AbortController();
  try {
    const responsePromise = fetch(`http://127.0.0.1:${cancelServer.address().port}/transcribe`, {
      method: 'POST',
      headers: { Origin: origins[0], Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'cancel.wav' },
      body: Buffer.from('selected media'),
      signal: controller.signal,
    });
    const response = await responsePromise;
    const reader = response.body.getReader();
    let eventText = '';
    while (!eventText.includes('"stage":"transcribing"')) {
      const { done, value } = await reader.read();
      if (done) break;
      eventText += new TextDecoder().decode(value);
    }
    controller.abort();
    await reader.cancel().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 75));
    assert.equal(workerAborted, true);
    await assert.rejects(import('node:fs/promises').then(({ access }) => access(receivedPath)));
  } finally {
    await new Promise((resolve) => cancelServer.close(resolve));
  }
});
