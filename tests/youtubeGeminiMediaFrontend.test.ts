import assert from 'node:assert/strict';
import test from 'node:test';
import {
  transcribeYouTubeMediaWithGemini,
  YouTubeGeminiRequestError,
  YOUTUBE_GEMINI_MEDIA_MAX_BYTES,
} from '../src/services/aiArchitecture.ts';

const VIDEO_ID = 'tuNxsrFgOVw';
const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
const INPUT = { videoUrl: VIDEO_URL, videoId: VIDEO_ID, metadata: { title: 'Japanese lesson' } };
const SUCCESS = {
  videoId: VIDEO_ID,
  canonicalUrl: VIDEO_URL,
  language: 'ja',
  sentences: [
    {
      sentenceId: 's001',
      originalText: 'こんにちは。',
      language: 'ja',
      japanese: 'こんにちは。',
      hiragana: 'こんにちは。',
      burmese: 'မင်္ဂလာပါ',
      startTime: 0,
      endTime: 1.5,
      timestampsAvailable: true,
    },
  ],
};

function useFetch(t: test.TestContext, handler: typeof fetch): void {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  t.after(() => {
    globalThis.fetch = original;
  });
}

async function expectRequestError(
  promise: Promise<unknown>,
  code: string,
  status?: number,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof YouTubeGeminiRequestError);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    return true;
  });
}

function audioBlob(): Blob {
  return new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/mpeg' });
}

test('guest media upload sends the file with identifying headers and no Authorization header', async (t) => {
  let requestedUrl = '';
  let requestedInit: RequestInit | undefined;
  useFetch(t, (async (input, init) => {
    requestedUrl = String(input);
    requestedInit = init;
    return new Response(JSON.stringify(SUCCESS), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch);

  const blob = audioBlob();
  const result = await transcribeYouTubeMediaWithGemini(
    blob,
    'lesson.mp3',
    'audio/mpeg',
    12,
    INPUT,
  );

  assert.equal(result.videoId, VIDEO_ID);
  assert.equal(result.sentences[0].burmese, 'မင်္ဂလာပါ');
  assert.equal(result.sentences[0].hiragana, 'こんにちは。');
  assert.equal(requestedUrl, '/api/listening-studio/youtube/transcribe-media');
  assert.equal(requestedInit?.method, 'POST');
  assert.equal(requestedInit?.body, blob);
  const headers = new Headers(requestedInit?.headers);
  assert.equal(headers.has('Authorization'), false);
  assert.equal(headers.get('Content-Type'), 'application/octet-stream');
  assert.equal(headers.get('x-file-name'), encodeURIComponent('lesson.mp3'));
  assert.equal(headers.get('x-mime-type'), 'audio/mpeg');
  assert.equal(headers.get('x-duration-seconds'), '12');
  assert.equal(headers.get('x-video-url'), encodeURIComponent(VIDEO_URL));
  assert.equal(headers.get('x-video-id'), VIDEO_ID);
  assert.equal(headers.get('x-video-title'), encodeURIComponent('Japanese lesson'));
});

test('empty, oversized, and unsupported media are rejected before fetch', async (t) => {
  let fetchCalls = 0;
  useFetch(t, (async () => {
    fetchCalls += 1;
    return new Response('{}', { status: 200 });
  }) as typeof fetch);

  await expectRequestError(
    transcribeYouTubeMediaWithGemini(new Blob([], { type: 'audio/mpeg' }), 'a.mp3', 'audio/mpeg', 0, INPUT),
    'EMPTY_MEDIA',
    400,
  );

  const huge = new Blob([new Uint8Array(YOUTUBE_GEMINI_MEDIA_MAX_BYTES + 1)], { type: 'audio/mpeg' });
  await expectRequestError(
    transcribeYouTubeMediaWithGemini(huge, 'huge.mp3', 'audio/mpeg', 0, INPUT),
    'REQUEST_TOO_LARGE',
    413,
  );

  await expectRequestError(
    transcribeYouTubeMediaWithGemini(
      new Blob(['hello'], { type: 'text/plain' }),
      'notes.txt',
      'text/plain',
      0,
      INPUT,
    ),
    'UNSUPPORTED_MEDIA_TYPE',
    400,
  );

  assert.equal(fetchCalls, 0);
});

test('invalid YouTube input is rejected before fetch', async (t) => {
  let fetchCalls = 0;
  useFetch(t, (async () => {
    fetchCalls += 1;
    return new Response('{}', { status: 200 });
  }) as typeof fetch);

  await expectRequestError(
    transcribeYouTubeMediaWithGemini(audioBlob(), 'a.mp3', 'audio/mpeg', 0, {
      videoUrl: 'not-a-url',
      videoId: '',
    }),
    'INVALID_YOUTUBE_URL',
    400,
  );
  await expectRequestError(
    transcribeYouTubeMediaWithGemini(audioBlob(), 'a.mp3', 'audio/mpeg', 0, {
      videoUrl: VIDEO_URL,
      videoId: 'aaaaaaaaaaa',
    }),
    'VIDEO_ID_MISMATCH',
    400,
  );
  assert.equal(fetchCalls, 0);
});

test('server error responses map to safe frontend errors', async (t) => {
  useFetch(t, (async () =>
    new Response(JSON.stringify({ error: 'Request rate limit reached.', code: 'RATE_LIMITED' }), {
      status: 429,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch);

  await expectRequestError(
    transcribeYouTubeMediaWithGemini(audioBlob(), 'a.mp3', 'audio/mpeg', 0, INPUT),
    'RATE_LIMITED',
    429,
  );
});

test('malformed successful responses are rejected', async (t) => {
  useFetch(t, (async () =>
    new Response(JSON.stringify({ videoId: 'wrong', canonicalUrl: VIDEO_URL, language: 'ja', sentences: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch);

  await expectRequestError(
    transcribeYouTubeMediaWithGemini(audioBlob(), 'a.mp3', 'audio/mpeg', 0, INPUT),
    'INVALID_GEMINI_RESPONSE',
    502,
  );
});

test('network failure and timeout map to safe errors', async (t) => {
  useFetch(t, (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch);
  await expectRequestError(
    transcribeYouTubeMediaWithGemini(audioBlob(), 'a.mp3', 'audio/mpeg', 0, INPUT),
    'GEMINI_NETWORK_ERROR',
    503,
  );

  useFetch(t, (async (_input, init) => {
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    });
  }) as typeof fetch);
  await expectRequestError(
    transcribeYouTubeMediaWithGemini(audioBlob(), 'a.mp3', 'audio/mpeg', 0, INPUT, { timeoutMs: 20 }),
    'GEMINI_TIMEOUT',
    504,
  );
});
