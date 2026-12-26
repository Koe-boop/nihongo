import assert from 'node:assert/strict';
import test from 'node:test';
import {
  transcribeYouTubeWithGemini,
  YouTubeGeminiRequestError,
} from '../src/services/aiArchitecture.ts';

const VIDEO_ID = 'tuNxsrFgOVw';
const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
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

test('frontend sends a validated URL-only request and accepts a matching response', async (t) => {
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

  const result = await transcribeYouTubeWithGemini({
    videoUrl: VIDEO_URL,
    videoId: VIDEO_ID,
  });
  assert.equal(result.videoId, VIDEO_ID);
  assert.equal(result.sentences[0].burmese, 'မင်္ဂလာပါ');
  assert.equal(requestedUrl, '/api/listening-studio/youtube/transcribe');
  assert.equal(requestedInit?.method, 'POST');
  assert.equal(requestedInit?.credentials, 'include');
  const headers = requestedInit?.headers as Record<string, string>;
  assert.equal(headers['Content-Type'], 'application/json');
  assert.equal(headers['X-Requested-With'], 'NihongoStudio');
  assert.deepEqual(JSON.parse(requestedInit?.body as string), {
    videoUrl: VIDEO_URL,
    videoId: VIDEO_ID,
  });
});

test('frontend rejects invalid URLs and missing or mismatched IDs before fetch', async (t) => {
  let calls = 0;
  useFetch(t, (async () => {
    calls += 1;
    return new Response('{}', { status: 200 });
  }) as typeof fetch);

  await expectRequestError(
    transcribeYouTubeWithGemini({ videoUrl: 'not-a-youtube-url' }),
    'INVALID_YOUTUBE_URL',
  );
  await expectRequestError(transcribeYouTubeWithGemini({}), 'MISSING_VIDEO_ID');
  await expectRequestError(
    transcribeYouTubeWithGemini({ videoUrl: VIDEO_URL, videoId: 'aaaaaaaaaaa' }),
    'VIDEO_ID_MISMATCH',
  );
  assert.equal(calls, 0);
});

test('frontend maps HTTP capacity, quota, and auth errors without exposing provider details', async (t) => {
  for (const [status, code, expectedCode] of [
    [503, 'GEMINI_MODEL_UNAVAILABLE', 'GEMINI_MODEL_UNAVAILABLE'],
    [429, 'GEMINI_RATE_LIMITED', 'GEMINI_RATE_LIMITED'],
    [403, 'GEMINI_LOCATION_UNSUPPORTED', 'GEMINI_LOCATION_UNSUPPORTED'],
    [401, 'UNAUTHENTICATED', 'UNAUTHENTICATED'],
    [401, 'SESSION_INVALID', 'SESSION_INVALID'],
    [401, 'SESSION_EXPIRED', 'SESSION_EXPIRED'],
  ] as const) {
    useFetch(t, (async () => new Response(JSON.stringify({
      code,
      error: 'private provider detail',
    }), { status, headers: { 'content-type': 'application/json' } })) as typeof fetch);
    await assert.rejects(
      transcribeYouTubeWithGemini({ videoUrl: VIDEO_URL }),
      (error: unknown) => {
        assert.ok(error instanceof YouTubeGeminiRequestError);
        assert.equal(error.code, expectedCode);
        assert.equal(error.status, status);
        if (status === 401) {
          assert.equal(error.message, 'Authentication is required. Please sign in again.');
        }
        if (code === 'GEMINI_LOCATION_UNSUPPORTED') {
          assert.equal(error.message, 'Gemini video processing is not available from this server region.');
        }
        assert.ok(!error.message.includes('private provider detail'));
        return true;
      },
    );
  }
});

test('frontend maps network failure and timeout to safe errors', async (t) => {
  useFetch(t, (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch);
  await expectRequestError(
    transcribeYouTubeWithGemini({ videoUrl: VIDEO_URL }),
    'GEMINI_NETWORK_ERROR',
    503,
  );

  useFetch(t, ((_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(new DOMException('Aborted', 'AbortError'));
    });
  })) as typeof fetch);
  await expectRequestError(
    transcribeYouTubeWithGemini(
      { videoUrl: VIDEO_URL },
      { timeoutMs: 10 },
    ),
    'GEMINI_TIMEOUT',
    504,
  );
});

test('frontend rejects malformed JSON and mismatched successful responses', async (t) => {
  useFetch(t, (async () => new Response('<html>not json</html>', {
    status: 200,
    headers: { 'content-type': 'text/html' },
  })) as typeof fetch);
  await expectRequestError(
    transcribeYouTubeWithGemini({ videoUrl: VIDEO_URL }),
    'INVALID_GEMINI_RESPONSE',
    502,
  );

  useFetch(t, (async () => new Response(JSON.stringify({
    ...SUCCESS,
    videoId: 'aaaaaaaaaaa',
  }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch);
  await expectRequestError(
    transcribeYouTubeWithGemini({ videoUrl: VIDEO_URL }),
    'INVALID_GEMINI_RESPONSE',
    502,
  );
});
