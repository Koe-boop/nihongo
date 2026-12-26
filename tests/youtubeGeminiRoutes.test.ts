import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  createYouTubeGeminiRouter,
  YOUTUBE_GEMINI_TRANSCRIBE_PATH,
} from '../server/youtubeGeminiRoutes.ts';
import {
  YouTubeGeminiError,
  type YouTubeGeminiResult,
} from '../server/youtubeGeminiService.ts';
import { createPublicApiProtection } from '../server/publicApiProtection.ts';

const VIDEO_ID = 'tuNxsrFgOVw';
const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
const VALID_BODY = {
  videoUrl: VIDEO_URL,
  videoId: VIDEO_ID,
};
const RESULT: YouTubeGeminiResult = {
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

async function startServer(
  router: express.Router,
  protection?: ReturnType<typeof createPublicApiProtection>,
  options: { trustProxy?: boolean } = {},
) {
  const app = express();
  app.set('trust proxy', options.trustProxy ?? false);
  if (protection) app.use('/api', protection.middleware);
  app.use(router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      protection?.stop();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

function post(
  baseUrl: string,
  body: string = JSON.stringify(VALID_BODY),
  headers: Record<string, string> = {},
  path: string = YOUTUBE_GEMINI_TRANSCRIBE_PATH,
) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
}

test('guest request succeeds with a URL-only body and no session cookie', async () => {
  let calls = 0;
  const router = createYouTubeGeminiRouter({
    transcribe: async () => {
      calls += 1;
      return RESULT;
    },
  });
  const server = await startServer(router);
  try {
    const response = await post(server.baseUrl);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), RESULT);
    assert.equal(calls, 1);
  } finally {
    await server.close();
  }
});

test('guest access ignores missing, bogus, and expired session cookies', async () => {
  let calls = 0;
  const router = createYouTubeGeminiRouter({
    transcribe: async () => {
      calls += 1;
      return RESULT;
    },
  });
  const server = await startServer(router);
  try {
    const noCookie = await post(server.baseUrl);
    assert.equal(noCookie.status, 200);

    const bogusCookie = await post(server.baseUrl, JSON.stringify(VALID_BODY), {
      Cookie: 'nihongo_session=bogus-token',
    });
    assert.equal(bogusCookie.status, 200);

    const expiredCookie = await post(server.baseUrl, JSON.stringify(VALID_BODY), {
      Cookie: 'nihongo_session=expired-token',
    });
    assert.equal(expiredCookie.status, 200);
    assert.equal(calls, 3);
  } finally {
    await server.close();
  }
});

test('URL-only requests are accepted and forwarded without captions', async () => {
  let received: unknown;
  const router = createYouTubeGeminiRouter({
    transcribe: async (input) => {
      received = input;
      return RESULT;
    },
  });
  const server = await startServer(router);
  try {
    const urlOnly = await post(server.baseUrl, JSON.stringify({ videoUrl: VIDEO_URL }));
    assert.equal(urlOnly.status, 200);
    assert.deepEqual(received, { videoUrl: VIDEO_URL });
  } finally {
    await server.close();
  }
});

test('oversized requests are rejected with 413', async () => {
  let calls = 0;
  const smallRouter = createYouTubeGeminiRouter({
    jsonLimit: '32b',
    transcribe: async () => {
      calls += 1;
      return RESULT;
    },
  });
  const smallServer = await startServer(smallRouter);
  try {
    const oversized = await post(smallServer.baseUrl);
    assert.equal(oversized.status, 413);
    assert.equal((await oversized.json()).code, 'REQUEST_TOO_LARGE');
    assert.equal(calls, 0);
  } finally {
    await smallServer.close();
  }

});

test('guest rate limits return HTTP 429 from the dedicated youtube-gemini bucket', async () => {
  const protection = createPublicApiProtection({
    ai: { windowMs: 60_000, maxAttempts: 1 },
    'youtube-gemini': { windowMs: 60_000, maxAttempts: 1 },
  });
  const router = createYouTubeGeminiRouter({
    transcribe: async () => RESULT,
  });
  const server = await startServer(router, protection);
  try {
    // The shared "ai" bucket is exhausted by other AI endpoints...
    const otherAi = await post(server.baseUrl, JSON.stringify(VALID_BODY), {}, '/api/transcribe');
    assert.equal(otherAi.status, 404); // passed protection; no route in this test app
    const otherAiLimited = await post(server.baseUrl, JSON.stringify(VALID_BODY), {}, '/api/transcribe');
    assert.equal(otherAiLimited.status, 429);
    assert.equal((await otherAiLimited.json()).code, 'RATE_LIMITED');

    // ...without consuming the dedicated guest bucket for this endpoint.
    const first = await post(server.baseUrl);
    assert.equal(first.status, 200);
    const second = await post(server.baseUrl);
    assert.equal(second.status, 429);
    assert.equal((await second.json()).code, 'RATE_LIMITED');
    assert.ok(Number(second.headers.get('retry-after')) >= 1);
  } finally {
    await server.close();
  }
});

test('duplicate concurrent guest requests from the same IP are deduplicated', async () => {
  let calls = 0;
  let resolveResult: (result: YouTubeGeminiResult) => void = () => {};
  const pending = new Promise<YouTubeGeminiResult>((resolve) => {
    resolveResult = resolve;
  });
  const router = createYouTubeGeminiRouter({
    transcribe: async () => {
      calls += 1;
      return pending;
    },
  });
  const server = await startServer(router);
  try {
    const first = post(server.baseUrl);
    const second = post(server.baseUrl);
    for (let i = 0; i < 50 && calls === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(calls, 1);
    resolveResult(RESULT);
    const responses = await Promise.all([first, second]);
    assert.deepEqual(responses.map((response) => response.status), [200, 200]);
    assert.deepEqual(await responses[0].json(), RESULT);
    assert.deepEqual(await responses[1].json(), RESULT);
  } finally {
    await server.close();
  }
});

test('in-flight dedupe does not share work across different client IPs', async () => {
  let calls = 0;
  let resolveResult: (result: YouTubeGeminiResult) => void = () => {};
  const pending = new Promise<YouTubeGeminiResult>((resolve) => {
    resolveResult = resolve;
  });
  const router = createYouTubeGeminiRouter({
    transcribe: async () => {
      calls += 1;
      return pending;
    },
  });
  const server = await startServer(router, undefined, { trustProxy: true });
  const request = (ip: string) =>
    post(server.baseUrl, JSON.stringify(VALID_BODY), { 'x-forwarded-for': ip });
  try {
    const first = request('203.0.113.1');
    const second = request('203.0.113.2');
    for (let i = 0; i < 50 && calls < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(calls, 2);
    resolveResult(RESULT);
    const responses = await Promise.all([first, second]);
    assert.deepEqual(responses.map((response) => response.status), [200, 200]);
  } finally {
    await server.close();
  }
});

test('route returns safe parser errors for malformed and oversized JSON', async () => {
  let calls = 0;
  const router = createYouTubeGeminiRouter({
    jsonLimit: '64kb',
    transcribe: async () => {
      calls += 1;
      return RESULT;
    },
  });
  const server = await startServer(router);
  try {
    const malformed = await post(server.baseUrl, '{');
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), {
      error: 'Invalid JSON request body.',
      code: 'INVALID_JSON',
    });
    assert.equal(calls, 0);
  } finally {
    await server.close();
  }
});

test('route maps known service errors and hides unknown internal errors', async () => {
  const knownRouter = createYouTubeGeminiRouter({
    transcribe: async () => {
      throw new YouTubeGeminiError(503, 'GEMINI_MODEL_UNAVAILABLE', 'Gemini model is temporarily unavailable.');
    },
  });
  const knownServer = await startServer(knownRouter);
  try {
    const known = await post(knownServer.baseUrl);
    assert.equal(known.status, 503);
    assert.deepEqual(await known.json(), {
      error: 'Gemini model is temporarily unavailable.',
      code: 'GEMINI_MODEL_UNAVAILABLE',
    });
  } finally {
    await knownServer.close();
  }

  const unknownRouter = createYouTubeGeminiRouter({
    transcribe: async () => {
      throw new Error('secret stack trace and credential detail GEMINI_API_KEY=sk-test-secret');
    },
  });
  const unknownServer = await startServer(unknownRouter);
  try {
    const unknown = await post(unknownServer.baseUrl);
    assert.equal(unknown.status, 500);
    const payload = await unknown.json();
    assert.deepEqual(payload, {
      error: 'Unable to process YouTube video.',
      code: 'INTERNAL_ERROR',
    });
    const serialized = JSON.stringify(payload);
    assert.ok(!serialized.includes('secret'));
    assert.ok(!serialized.includes('sk-test-secret'));
    assert.ok(!serialized.includes('GEMINI_API_KEY'));
    assert.ok(!serialized.includes('apiKey'));
  } finally {
    await unknownServer.close();
  }
});

test('successful responses never include provider credentials', async () => {
  const router = createYouTubeGeminiRouter({
    transcribe: async () => RESULT,
  });
  const server = await startServer(router);
  try {
    const response = await post(server.baseUrl);
    assert.equal(response.status, 200);
    const serialized = JSON.stringify(await response.json());
    assert.ok(!serialized.includes('GEMINI_API_KEY'));
    assert.ok(!serialized.includes('apiKey'));
    assert.ok(!serialized.includes('api_key'));
  } finally {
    await server.close();
  }
});
