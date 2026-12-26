import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  createYouTubeGeminiMediaRouter,
  YOUTUBE_GEMINI_MEDIA_TRANSCRIBE_PATH,
} from '../server/youtubeGeminiMediaRoutes.ts';
import { createYouTubeGeminiRouter } from '../server/youtubeGeminiRoutes.ts';
import {
  YouTubeGeminiError,
  transcribeYouTubeMediaWithGemini,
  type YouTubeGeminiMediaInput,
  type YouTubeGeminiMediaOptions,
  type YouTubeGeminiResult,
} from '../server/youtubeGeminiService.ts';
import { createPublicApiProtection } from '../server/publicApiProtection.ts';

const VIDEO_ID = 'tuNxsrFgOVw';
const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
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

const MEDIA_BYTES = new Uint8Array([1, 2, 3, 4]);

async function startServer(
  router: express.Router,
  protection?: ReturnType<typeof createPublicApiProtection>,
) {
  const app = express();
  app.set('trust proxy', false);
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

function postMedia(
  baseUrl: string,
  body: Uint8Array = MEDIA_BYTES,
  headers: Record<string, string> = {},
) {
  return fetch(`${baseUrl}${YOUTUBE_GEMINI_MEDIA_TRANSCRIBE_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-file-name': encodeURIComponent('lesson.mp3'),
      'x-mime-type': 'audio/mpeg',
      'x-video-url': encodeURIComponent(VIDEO_URL),
      'x-video-id': VIDEO_ID,
      ...headers,
    },
    body: body as unknown as BodyInit,
  });
}

test('guest media upload succeeds without any session cookie', async () => {
  let receivedInput: YouTubeGeminiMediaInput | null = null;
  let receivedOptions: YouTubeGeminiMediaOptions | null = null;
  const router = createYouTubeGeminiMediaRouter({
    transcribe: async (input, options) => {
      receivedInput = input;
      receivedOptions = options;
      return RESULT;
    },
  });
  const server = await startServer(router);
  try {
    const response = await postMedia(server.baseUrl, MEDIA_BYTES, {
      'x-video-title': encodeURIComponent('Japanese lesson'),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), RESULT);

    assert.deepEqual(receivedInput, {
      videoUrl: VIDEO_URL,
      videoId: VIDEO_ID,
      metadata: { title: 'Japanese lesson' },
    });
    const opts = receivedOptions as unknown as YouTubeGeminiMediaOptions;
    assert.equal(opts.media.fileName, 'lesson.mp3');
    assert.equal(opts.media.mimeType, 'audio/mpeg');
    assert.deepEqual([...opts.media.data], [1, 2, 3, 4]);
  } finally {
    await server.close();
  }
});

test('empty media body is rejected', async () => {
  const router = createYouTubeGeminiMediaRouter({
    transcribe: async () => RESULT,
  });
  const server = await startServer(router);
  try {
    const response = await postMedia(server.baseUrl, new Uint8Array(0));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'EMPTY_MEDIA');
  } finally {
    await server.close();
  }
});

test('oversized media body is rejected with 413', async () => {
  let calls = 0;
  const router = createYouTubeGeminiMediaRouter({
    rawLimit: '32b',
    transcribe: async () => {
      calls += 1;
      return RESULT;
    },
  });
  const server = await startServer(router);
  try {
    const response = await postMedia(server.baseUrl, new Uint8Array(64));
    assert.equal(response.status, 413);
    assert.equal((await response.json()).code, 'REQUEST_TOO_LARGE');
    assert.equal(calls, 0);
  } finally {
    await server.close();
  }
});

test('guest rate limits return HTTP 429 from the youtube-gemini bucket', async () => {
  const protection = createPublicApiProtection({
    'youtube-gemini': { windowMs: 60_000, maxAttempts: 1 },
  });
  const router = createYouTubeGeminiMediaRouter({
    transcribe: async () => RESULT,
  });
  const server = await startServer(router, protection);
  try {
    const first = await postMedia(server.baseUrl);
    assert.equal(first.status, 200);
    const second = await postMedia(server.baseUrl);
    assert.equal(second.status, 429);
    assert.equal((await second.json()).code, 'RATE_LIMITED');
    assert.ok(Number(second.headers.get('retry-after')) >= 1);
  } finally {
    await server.close();
  }
});

test('the captions endpoint and media endpoint share the strict guest bucket', async () => {
  const protection = createPublicApiProtection({
    'youtube-gemini': { windowMs: 60_000, maxAttempts: 2 },
  });
  const mediaRouter = createYouTubeGeminiMediaRouter({
    transcribe: async () => RESULT,
  });
  const captionsRouter = createYouTubeGeminiRouter({
    transcribe: async () => RESULT,
  });
  const app = express();
  app.use('/api', protection.middleware);
  app.use(mediaRouter);
  app.use(captionsRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    // One media request + one captions request exhaust the shared bucket.
    const media = await postMedia(baseUrl);
    assert.equal(media.status, 200);
    const captions = await fetch(`${baseUrl}/api/listening-studio/youtube/transcribe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ videoId: VIDEO_ID, captions: [{ text: 'x' }] }),
    });
    assert.equal(captions.status, 200);
    const third = await postMedia(baseUrl);
    assert.equal(third.status, 429);
    assert.equal((await third.json()).code, 'RATE_LIMITED');
  } finally {
    protection.stop();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test('duplicate concurrent uploads from the same IP are deduplicated', async () => {
  let calls = 0;
  let resolveResult: (result: YouTubeGeminiResult) => void = () => {};
  const pending = new Promise<YouTubeGeminiResult>((resolve) => {
    resolveResult = resolve;
  });
  const router = createYouTubeGeminiMediaRouter({
    transcribe: async () => {
      calls += 1;
      return pending;
    },
  });
  const server = await startServer(router);
  try {
    const first = postMedia(server.baseUrl);
    const second = postMedia(server.baseUrl);
    for (let i = 0; i < 50 && calls === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(calls, 1);
    resolveResult(RESULT);
    const responses = await Promise.all([first, second]);
    assert.deepEqual(responses.map((response) => response.status), [200, 200]);
  } finally {
    await server.close();
  }
});

test('invalid YouTube URL headers are rejected by the real service before Gemini', async () => {
  const router = createYouTubeGeminiMediaRouter({
    transcribe: transcribeYouTubeMediaWithGemini,
  });
  const server = await startServer(router);
  try {
    const badUrl = await postMedia(server.baseUrl, MEDIA_BYTES, {
      'x-video-url': encodeURIComponent('not-a-url'),
      'x-video-id': '',
    });
    assert.equal(badUrl.status, 400);
    assert.equal((await badUrl.json()).code, 'INVALID_YOUTUBE_URL');

    const unsupported = await postMedia(server.baseUrl, MEDIA_BYTES, {
      'x-mime-type': 'text/plain',
      'x-file-name': encodeURIComponent('notes.txt'),
    });
    assert.equal(unsupported.status, 400);
    assert.equal((await unsupported.json()).code, 'UNSUPPORTED_MEDIA_TYPE');
  } finally {
    await server.close();
  }
});

test('known service errors pass through and unknown errors stay generic', async () => {
  const knownRouter = createYouTubeGeminiMediaRouter({
    transcribe: async () => {
      throw new YouTubeGeminiError(503, 'GEMINI_MODEL_UNAVAILABLE', 'Gemini model is temporarily unavailable.');
    },
  });
  const knownServer = await startServer(knownRouter);
  try {
    const known = await postMedia(knownServer.baseUrl);
    assert.equal(known.status, 503);
    assert.deepEqual(await known.json(), {
      error: 'Gemini model is temporarily unavailable.',
      code: 'GEMINI_MODEL_UNAVAILABLE',
    });
  } finally {
    await knownServer.close();
  }

  const unknownRouter = createYouTubeGeminiMediaRouter({
    transcribe: async () => {
      throw new Error('secret GEMINI_API_KEY=sk-test detail');
    },
  });
  const unknownServer = await startServer(unknownRouter);
  try {
    const unknown = await postMedia(unknownServer.baseUrl);
    assert.equal(unknown.status, 500);
    const payload = await unknown.json();
    assert.deepEqual(payload, {
      error: 'Unable to process the uploaded media.',
      code: 'INTERNAL_ERROR',
    });
    const serialized = JSON.stringify(payload);
    assert.ok(!serialized.includes('secret'));
    assert.ok(!serialized.includes('sk-test'));
    assert.ok(!serialized.includes('GEMINI_API_KEY'));
  } finally {
    await unknownServer.close();
  }
});
