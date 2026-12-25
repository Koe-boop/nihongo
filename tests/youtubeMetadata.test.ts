import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fetchSafeYouTubeOEmbedTitle,
  YouTubeMetadataError,
} from '../server/youtubeMetadataService.ts';
import { fetchYouTubeMetadata, YouTubeMetadataRequestError } from '../src/services/aiArchitecture.ts';
import { parseYouTubeUrl } from '../src/utils/format.ts';

const PUBLIC_URL = 'https://www.youtube.com/watch?v=tuNxsrFgOVw';
const VIDEO_ID = 'tuNxsrFgOVw';

function useFetch(t: test.TestContext, handler: typeof fetch): void {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  t.after(() => {
    globalThis.fetch = original;
  });
}

async function expectBackendError(
  promise: Promise<unknown>,
  status: number,
  code: string,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof YouTubeMetadataError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

test('oEmbed returns a trimmed title from a valid public response', async (t) => {
  let requestedUrl = '';
  useFetch(t, (async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({ title: '  Public video title  ' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch);

  assert.equal(await fetchSafeYouTubeOEmbedTitle(PUBLIC_URL), 'Public video title');
  assert.ok(requestedUrl.startsWith('https://www.youtube.com/oembed?url='));
  assert.ok(requestedUrl.includes('format=json'));
});

for (const [providerStatus, expectedStatus, code] of [
  [404, 404, 'YOUTUBE_METADATA_NOT_FOUND'],
  [429, 429, 'YOUTUBE_METADATA_RATE_LIMITED'],
  [500, 503, 'YOUTUBE_METADATA_UNAVAILABLE'],
  [503, 503, 'YOUTUBE_METADATA_UNAVAILABLE'],
] as const) {
  test(`oEmbed maps provider HTTP ${providerStatus} without exposing its body`, async (t) => {
    useFetch(t, (async () => new Response(JSON.stringify({ error: 'private provider detail' }), {
      status: providerStatus,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch);

    await expectBackendError(
      fetchSafeYouTubeOEmbedTitle(PUBLIC_URL),
      expectedStatus,
      code,
    );
  });
}

test('oEmbed rejects malformed JSON and invalid response shapes', async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  for (const response of [
    new Response('<html>not json</html>', { status: 200 }),
    new Response('null', { status: 200, headers: { 'content-type': 'application/json' } }),
    new Response(JSON.stringify({ title: 42 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  ]) {
    globalThis.fetch = (async () => response) as typeof fetch;
    await expectBackendError(
      fetchSafeYouTubeOEmbedTitle(PUBLIC_URL),
      502,
      'YOUTUBE_METADATA_INVALID_RESPONSE',
    );
  }
});

test('oEmbed maps network failure and timeout safely', async (t) => {
  useFetch(t, (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch);
  await expectBackendError(
    fetchSafeYouTubeOEmbedTitle(PUBLIC_URL),
    502,
    'YOUTUBE_METADATA_NETWORK_ERROR',
  );
});

test('oEmbed maps an aborted request to a timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  useFetch(t, ((_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(new DOMException('Aborted', 'AbortError'));
    });
  })) as typeof fetch);

  const pending = fetchSafeYouTubeOEmbedTitle(PUBLIC_URL);
  t.mock.timers.tick(4_500);
  await expectBackendError(pending, 504, 'YOUTUBE_METADATA_TIMEOUT');
});

test('frontend returns validated metadata including an optional null title', async (t) => {
  useFetch(t, (async () => new Response(JSON.stringify({
    videoId: VIDEO_ID,
    canonicalUrl: PUBLIC_URL,
    title: null,
  }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch);

  assert.deepEqual(await fetchYouTubeMetadata(PUBLIC_URL), {
    videoId: VIDEO_ID,
    canonicalUrl: PUBLIC_URL,
    title: null,
  });
});

for (const [status, code, message] of [
  [400, undefined, 'Invalid YouTube URL.'],
  [404, 'YOUTUBE_METADATA_NOT_FOUND', 'YouTube video metadata was not found.'],
  [429, 'YOUTUBE_METADATA_RATE_LIMITED', 'YouTube metadata rate limit reached. Please try again later.'],
  [503, 'YOUTUBE_METADATA_UNAVAILABLE', 'YouTube metadata provider is temporarily unavailable.'],
] as const) {
  test(`frontend preserves metadata error category for HTTP ${status}`, async (t) => {
    useFetch(t, (async () => new Response(JSON.stringify({
      error: 'private provider detail',
      ...(code ? { code } : {}),
    }), { status, headers: { 'content-type': 'application/json' } })) as typeof fetch);

    await assert.rejects(fetchYouTubeMetadata(PUBLIC_URL), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, message);
      assert.ok(!error.message.includes('private provider detail'));
      return true;
    });
  });
}

test('frontend metadata timeout emits a safe diagnostic', async (t) => {
  useFetch(t, (async () => new Response(JSON.stringify({
    error: 'private provider detail',
    code: 'YOUTUBE_METADATA_TIMEOUT',
  }), { status: 504, headers: { 'content-type': 'application/json' } })) as typeof fetch);
  const diagnostics: Array<{ stage: string; code: string; elapsedMs: number }> = [];

  await assert.rejects(
    fetchYouTubeMetadata(PUBLIC_URL, (event) => diagnostics.push(event)),
    { message: 'YouTube metadata request timed out.' },
  );
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].stage, 'metadata');
  assert.equal(diagnostics[0].code, 'YOUTUBE_METADATA_TIMEOUT');
  assert.deepEqual(Object.keys(diagnostics[0]).sort(), ['code', 'elapsedMs', 'stage']);
  assert.ok(!JSON.stringify(diagnostics).includes('private provider detail'));
});

test('frontend rejects malformed JSON and invalid successful response shapes', async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  for (const response of [
    new Response('<html>not json</html>', { status: 200 }),
    new Response(JSON.stringify({ videoId: VIDEO_ID }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  ]) {
    globalThis.fetch = (async () => response) as typeof fetch;
    await assert.rejects(fetchYouTubeMetadata(PUBLIC_URL), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'YouTube metadata returned an invalid response.');
      return true;
    });
  }
});

test('frontend maps network and abort failures to safe messages', async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  await assert.rejects(fetchYouTubeMetadata(PUBLIC_URL), {
    message: 'Could not reach YouTube metadata service. Please try again.',
  });

  globalThis.fetch = (async () => {
    throw new DOMException('Aborted', 'AbortError');
  }) as typeof fetch;
  const diagnostics: Array<{ stage: string; code: string; elapsedMs: number }> = [];
  await assert.rejects(fetchYouTubeMetadata(PUBLIC_URL, (event) => diagnostics.push(event)), {
    message: 'YouTube metadata request timed out.',
  });
  assert.ok(diagnostics.some((event) =>
    event.stage === 'metadata' && event.code === 'YOUTUBE_METADATA_TIMEOUT'
  ));
});

test('YouTube URL validation preserves supported forms and rejects invalid input', () => {
  for (const url of [
    PUBLIC_URL,
    `https://youtu.be/${VIDEO_ID}`,
    `https://www.youtube.com/shorts/${VIDEO_ID}`,
    `https://www.youtube.com/embed/${VIDEO_ID}`,
  ]) {
    const parsed = parseYouTubeUrl(url);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.videoId, VIDEO_ID);
    assert.equal(parsed.canonicalUrl, PUBLIC_URL);
  }
  assert.equal(parseYouTubeUrl('not-a-youtube-url').valid, false);
  assert.equal(parseYouTubeUrl('https://www.youtube.com/watch?v=short').valid, false);
  assert.equal(parseYouTubeUrl('https://example.com/watch?v=tuNxsrFgOVw').valid, false);
});

test('YouTube URL validation rejects malformed IDs and ambiguous URLs', () => {
  for (const url of [
    'https://www.youtube.com/watch?v=abc123',
    'https://www.youtube.com/watch?v=abcdefghijklmnopqrst',
    'http://www.youtube.com/watch?v=tuNxsrFgOVw',
    'https://user:pass@youtube.com/watch?v=tuNxsrFgOVw',
    'https://www.youtube.com/watch?v=tuNxsrFgOVw&v=tuNxsrFgOVw',
    'https://www.youtube.com/shorts/tuNxsrFgOVw/extra',
    'https://youtu.be/tuNxsrFgOVw/extra',
  ]) {
    assert.equal(parseYouTubeUrl(url).valid, false, url);
  }
});

test('frontend rejects an invalid URL before calling the backend', async (t) => {
  let calls = 0;
  useFetch(t, (async () => {
    calls += 1;
    return new Response('{}', { status: 200 });
  }) as typeof fetch);

  await assert.rejects(fetchYouTubeMetadata('not-a-youtube-url'), (error: unknown) => {
    assert.ok(error instanceof YouTubeMetadataRequestError);
    assert.equal(error.code, 'INVALID_YOUTUBE_URL');
    return true;
  });
  assert.equal(calls, 0);
});

test('frontend rejects metadata belonging to a different video', async (t) => {
  useFetch(t, (async () => new Response(JSON.stringify({
    videoId: 'aaaaaaaaaaa',
    canonicalUrl: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
    title: 'Wrong video',
  }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch);

  await assert.rejects(fetchYouTubeMetadata(PUBLIC_URL), (error: unknown) => {
    assert.ok(error instanceof YouTubeMetadataRequestError);
    assert.equal(error.code, 'YOUTUBE_METADATA_INVALID_RESPONSE');
    return true;
  });
});

test('frontend preserves an invalid-response error from the backend', async (t) => {
  useFetch(t, (async () => new Response(JSON.stringify({
    code: 'YOUTUBE_METADATA_INVALID_RESPONSE',
    error: 'private provider detail',
  }), { status: 502, headers: { 'content-type': 'application/json' } })) as typeof fetch);

  await assert.rejects(fetchYouTubeMetadata(PUBLIC_URL), (error: unknown) => {
    assert.ok(error instanceof YouTubeMetadataRequestError);
    assert.equal(error.code, 'YOUTUBE_METADATA_INVALID_RESPONSE');
    assert.equal(error.message, 'YouTube metadata returned an invalid response.');
    assert.ok(!error.message.includes('private provider detail'));
    return true;
  });
});

test('frontend accepts a missing optional title without inventing metadata', async (t) => {
  useFetch(t, (async () => new Response(JSON.stringify({
    videoId: VIDEO_ID,
    canonicalUrl: PUBLIC_URL,
  }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch);

  assert.deepEqual(await fetchYouTubeMetadata(PUBLIC_URL), {
    videoId: VIDEO_ID,
    canonicalUrl: PUBLIC_URL,
    title: null,
  });
});
