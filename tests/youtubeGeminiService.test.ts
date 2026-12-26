import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseYouTubeVideoInput,
  resolveYouTubeGeminiProviderConfig,
  transcribeYouTubeVideoWithGemini,
  validateYouTubeGeminiSegments,
  YouTubeGeminiError,
  type YouTubeGeminiInteraction,
} from '../server/youtubeGeminiService.ts';

const VIDEO_ID = 'tuNxsrFgOVw';
const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
const VALID_RESPONSE = {
  language: 'ja',
  sentences: [
    {
      sentenceId: 's001',
      startTime: 0,
      endTime: 1.5,
      originalText: 'こんにちは。',
      language: 'ja',
      japanese: 'こんにちは。',
      hiragana: 'こんにちは。',
      burmese: 'မင်္ဂလာပါ',
    },
  ],
};

type InteractionParams = { model?: string; input?: unknown; response_format?: unknown; background?: boolean; store?: boolean };
type FakeInteraction = YouTubeGeminiInteraction | { text?: string };
type FakeAi = {
  ai: {
    models: { generateContent: (params: any) => Promise<{ text?: string }> };
    interactions: {
      create: (params: any, options?: any) => Promise<YouTubeGeminiInteraction>;
      get: (id: string, params?: any, options?: any) => Promise<YouTubeGeminiInteraction>;
      cancel: (id: string, params?: any, options?: any) => Promise<unknown>;
    };
  };
  calls: InteractionParams[];
  pollCalls: string[];
};

function fakeAi(
  handler: (params: InteractionParams) => FakeInteraction | Promise<FakeInteraction>,
  pollHandler?: (id: string) => YouTubeGeminiInteraction | Promise<YouTubeGeminiInteraction>,
): FakeAi {
  const calls: InteractionParams[] = [];
  const pollCalls: string[] = [];
  return {
    calls,
    pollCalls,
    ai: {
      models: { generateContent: async () => { throw new Error('generateContent must not be used'); } },
      interactions: {
        create: async (params: any) => {
          calls.push(params as InteractionParams);
          const response = await handler(params as InteractionParams);
          if ('status' in response) return response;
          return {
            id: 'interaction-1',
            status: 'completed',
            output_text: 'text' in response ? response.text : undefined,
          };
        },
        get: async (id: string) => {
          pollCalls.push(id);
          return pollHandler?.(id) ?? { id, status: 'completed', output_text: JSON.stringify(VALID_RESPONSE) };
        },
        cancel: async () => undefined,
      },
    },
  };
}

function optionsFor(fake: FakeAi, extra: Record<string, unknown> = {}) {
  return {
    ai: fake.ai,
    model: 'test-model',
    maxRetries: 0,
    retrySleep: async () => {},
    ...extra,
  };
}

async function expectServiceError(
  promise: Promise<unknown>,
  status: number,
  code: string,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof YouTubeGeminiError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

test('YouTube input accepts supported URL forms and a bare video ID', () => {
  for (const url of [
    VIDEO_URL,
    `https://youtu.be/${VIDEO_ID}`,
    `https://www.youtube.com/shorts/${VIDEO_ID}`,
    `https://www.youtube.com/embed/${VIDEO_ID}`,
    `https://www.youtube.com/live/${VIDEO_ID}`,
  ]) {
    assert.deepEqual(parseYouTubeVideoInput(url, undefined), {
      videoId: VIDEO_ID,
      canonicalUrl: VIDEO_URL,
    });
  }
  assert.deepEqual(parseYouTubeVideoInput(undefined, VIDEO_ID), {
    videoId: VIDEO_ID,
    canonicalUrl: VIDEO_URL,
  });
});

test('provider configuration selects Enterprise only when explicitly enabled', () => {
  assert.deepEqual(resolveYouTubeGeminiProviderConfig({
    GEMINI_PROVIDER: 'enterprise',
    GOOGLE_CLOUD_PROJECT: 'nihongo-test',
    GOOGLE_CLOUD_LOCATION: 'global',
  }), {
    enterprise: true,
    project: 'nihongo-test',
    location: 'global',
  });
  assert.deepEqual(resolveYouTubeGeminiProviderConfig({ GEMINI_API_KEY: 'test-key' }), {
    enterprise: false,
    apiKey: 'test-key',
  });
  assert.throws(
    () => resolveYouTubeGeminiProviderConfig({ GEMINI_PROVIDER: 'enterprise' }),
    (error: unknown) => error instanceof YouTubeGeminiError && error.code === 'GEMINI_ENTERPRISE_CONFIG_MISSING',
  );
});

test('YouTube input rejects invalid URLs, missing IDs, and mismatched IDs before Gemini', async () => {
  const fake = fakeAi(() => ({ text: JSON.stringify(VALID_RESPONSE) }));
  const cases: Array<[unknown, unknown, string]> = [
    ['not-a-youtube-url', undefined, 'INVALID_YOUTUBE_URL'],
    ['https://example.com/watch?v=tuNxsrFgOVw', undefined, 'INVALID_YOUTUBE_URL'],
    [VIDEO_URL, 'aaaaaaaaaaa', 'VIDEO_ID_MISMATCH'],
    [undefined, 'short', 'MISSING_VIDEO_ID'],
    [undefined, undefined, 'MISSING_VIDEO_ID'],
  ];
  for (const [url, id, code] of cases) {
    await expectServiceError(
      transcribeYouTubeVideoWithGemini(
        { videoUrl: url, videoId: id },
        optionsFor(fake),
      ),
      400,
      code,
    );
  }
  assert.equal(fake.calls.length, 0);
});

test('URL-only video input uses the Interactions API with the direct YouTube URI', async () => {
  const fake = fakeAi(() => ({ text: JSON.stringify(VALID_RESPONSE) }));
  const result = await transcribeYouTubeVideoWithGemini(
    { videoUrl: VIDEO_URL },
    optionsFor(fake),
  );

  assert.equal(result.videoId, VIDEO_ID);
  assert.equal(result.canonicalUrl, VIDEO_URL);
  assert.equal(result.language, 'ja');
  assert.equal(result.sentences.length, 1);
  assert.equal(result.sentences[0].japanese, 'こんにちは。');
  assert.equal(result.sentences[0].burmese, 'မင်္ဂလာပါ');
  assert.equal(result.sentences[0].startTime, 0);
  assert.equal(result.sentences[0].endTime, 1.5);
  assert.equal(result.sentences[0].timestampsAvailable, true);
  assert.ok(result.sentences[0].hiragana.length > 0);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].model, 'test-model');
  assert.equal(fake.calls[0].background, true);
  const request = fake.calls[0].input as Array<Record<string, unknown>>;
  assert.deepEqual(request[0], { type: 'video', uri: VIDEO_URL });
  assert.equal(request[1]?.type, 'text');
  assert.match(String(request[1]?.text), /Transcribe the spoken audio/);
  const outputFormat = fake.calls[0].response_format as {
    mime_type?: string;
    schema?: { properties?: { sentences?: { items?: { required?: string[] } } } };
  };
  assert.equal(outputFormat.mime_type, 'application/json');
  assert.ok(outputFormat.schema?.properties?.sentences?.items?.required?.includes('hiragana'));
  assert.ok(!JSON.stringify(fake.calls[0]).includes('GEMINI_API_KEY'));
});

test('background interactions are polled until a completed transcript is available', async () => {
  const fake = fakeAi(
    () => ({ id: 'interaction-pending', status: 'in_progress' }),
    () => ({ id: 'interaction-pending', status: 'completed', output_text: JSON.stringify(VALID_RESPONSE) }),
  );
  const result = await transcribeYouTubeVideoWithGemini(
    { videoUrl: VIDEO_URL },
    optionsFor(fake),
  );
  assert.equal(result.sentences.length, 1);
  assert.deepEqual(fake.pollCalls, ['interaction-pending']);
});

test('empty, malformed, and empty-sentence Gemini responses are classified safely', async () => {
  for (const [raw, status, code] of [
    ['', 502, 'INVALID_GEMINI_RESPONSE'],
    ['not json', 502, 'INVALID_GEMINI_RESPONSE'],
    [JSON.stringify({ language: 'ja', sentences: [] }), 422, 'EMPTY_TRANSCRIPT'],
    [JSON.stringify({ language: 'ja' }), 502, 'INVALID_GEMINI_RESPONSE'],
    [JSON.stringify({ language: 'ja', sentences: {} }), 502, 'INVALID_GEMINI_RESPONSE'],
  ] as const) {
    const fake = fakeAi(() => ({ text: raw }));
    await expectServiceError(
      transcribeYouTubeVideoWithGemini(
        { videoUrl: VIDEO_URL },
        optionsFor(fake),
      ),
      status,
      code,
    );
  }
  const missingHiragana = {
    language: 'ja',
    sentences: [{ ...VALID_RESPONSE.sentences[0], hiragana: undefined }],
  };
  const missingReading = fakeAi(() => ({ text: JSON.stringify(missingHiragana) }));
  await expectServiceError(
    transcribeYouTubeVideoWithGemini({ videoUrl: VIDEO_URL }, optionsFor(missingReading)),
    502,
    'INVALID_GEMINI_RESPONSE',
  );
});

test('timestamp validation rejects missing, coerced, negative, and non-chronological values', () => {
  const base = VALID_RESPONSE.sentences[0];
  const invalidSentences = [
    { ...base, startTime: undefined },
    { ...base, endTime: null },
    { ...base, startTime: '0' },
    { ...base, startTime: -1 },
    { ...base, endTime: -1 },
    { ...base, startTime: 2, endTime: 1 },
  ];
  for (const sentence of invalidSentences) {
    assert.throws(
      () => validateYouTubeGeminiSegments(JSON.stringify({ language: 'ja', sentences: [sentence] })),
      (error: unknown) => {
        assert.ok(error instanceof YouTubeGeminiError);
        assert.equal(error.code, 'INVALID_TIMESTAMPS');
        return true;
      },
    );
  }
  assert.throws(
    () => validateYouTubeGeminiSegments(JSON.stringify({
      language: 'ja',
      sentences: [
        { ...base, sentenceId: 's001', startTime: 3, endTime: 4 },
        { ...base, sentenceId: 's002', startTime: 2, endTime: 3 },
      ],
    })),
    (error: unknown) => error instanceof YouTubeGeminiError && error.code === 'INVALID_TIMESTAMPS',
  );
  assert.equal(
    validateYouTubeGeminiSegments(JSON.stringify(VALID_RESPONSE)).items[0].startTime,
    0,
  );
});

test('HTTP 503 is model unavailability and create is not retried to avoid duplicate interactions', async () => {
  const fake = fakeAi(() => {
    throw Object.assign(new Error('503 UNAVAILABLE video input unsupported due to model capacity'), { status: 503 });
  });
  await expectServiceError(
    transcribeYouTubeVideoWithGemini(
      { videoUrl: VIDEO_URL },
      optionsFor(fake, { maxRetries: 1 }),
    ),
    503,
    'GEMINI_MODEL_UNAVAILABLE',
  );
  assert.equal(fake.calls.length, 1);
});

test('provider location restrictions map to a safe server-region error', async () => {
  const fake = fakeAi(() => {
    throw Object.assign(new Error('User location is not supported for the API use.'), { status: 400 });
  });
  await expectServiceError(
    transcribeYouTubeVideoWithGemini({ videoUrl: VIDEO_URL }, optionsFor(fake)),
    403,
    'GEMINI_LOCATION_UNSUPPORTED',
  );
  assert.equal(fake.calls.length, 1);
});

test('incomplete background interactions never return a transcript as success', async () => {
  const fake = fakeAi(() => ({ id: 'interaction-incomplete', status: 'incomplete' }));
  await expectServiceError(
    transcribeYouTubeVideoWithGemini({ videoUrl: VIDEO_URL }, optionsFor(fake)),
    422,
    'INCOMPLETE_TRANSCRIPT',
  );
});

test('HTTP 429 quota/rate limiting is not retried and returns a frontend-safe error', async () => {
  const fake = fakeAi(() => {
    throw Object.assign(new Error('429 RESOURCE_EXHAUSTED quota'), { status: 429 });
  });
  await expectServiceError(
    transcribeYouTubeVideoWithGemini(
      { videoUrl: VIDEO_URL },
      optionsFor(fake, { maxRetries: 2 }),
    ),
    429,
    'GEMINI_RATE_LIMITED',
  );
  assert.equal(fake.calls.length, 1);
});

test('network failures and authentication failures are classified without raw provider details', async () => {
  const network = fakeAi(() => {
    throw new TypeError('fetch failed: private socket detail');
  });
  await expectServiceError(
    transcribeYouTubeVideoWithGemini(
      { videoUrl: VIDEO_URL },
      optionsFor(network),
    ),
    503,
    'GEMINI_NETWORK_ERROR',
  );

  for (const status of [401, 403]) {
    const auth = fakeAi(() => {
      throw Object.assign(new Error('PERMISSION_DENIED private credential detail'), { status });
    });
    await expectServiceError(
      transcribeYouTubeVideoWithGemini(
        { videoUrl: VIDEO_URL },
        optionsFor(auth),
      ),
      status === 401 ? 502 : 403,
      status === 401 ? 'GEMINI_AUTH_ERROR' : 'GEMINI_PERMISSION_DENIED',
    );
    assert.equal(auth.calls.length, 1);
  }
});

test('provider invalid requests are distinct from explicit unsupported media', async () => {
  const invalid = fakeAi(() => {
    throw Object.assign(new Error('INVALID_ARGUMENT bad request'), { status: 400 });
  });
  await expectServiceError(
    transcribeYouTubeVideoWithGemini(
      { videoUrl: VIDEO_URL },
      optionsFor(invalid),
    ),
    400,
    'INVALID_REQUEST',
  );

  const unsupported = fakeAi(() => {
    throw Object.assign(new Error('video format unsupported'), { status: 400 });
  });
  await expectServiceError(
    transcribeYouTubeVideoWithGemini(
      { videoUrl: VIDEO_URL },
      optionsFor(unsupported),
    ),
    422,
    'VIDEO_INPUT_UNSUPPORTED',
  );
});

test('provider diagnostics retain status and classify access, location, auth, quota, and unsupported errors safely', async () => {
  const cases = [
    { error: Object.assign(new Error('private video is not accessible'), { status: 422, code: 'VIDEO_UNAVAILABLE' }), code: 'VIDEO_ACCESS_RESTRICTED' },
    { error: Object.assign(new Error('User location is not supported for the API use.'), { status: 400, code: 'FAILED_PRECONDITION' }), code: 'GEMINI_LOCATION_UNSUPPORTED' },
    { error: Object.assign(new Error('PERMISSION_DENIED'), { status: 403, code: 'PERMISSION_DENIED' }), code: 'GEMINI_PERMISSION_DENIED' },
    { error: Object.assign(new Error('RESOURCE_EXHAUSTED quota'), { status: 429, code: 'RESOURCE_EXHAUSTED' }), code: 'GEMINI_QUOTA_ERROR' },
    { error: Object.assign(new Error('unsupported video input'), { status: 422, code: 'INVALID_ARGUMENT' }), code: 'VIDEO_INPUT_UNSUPPORTED' },
  ] as const;

  for (const item of cases) {
    const fake = fakeAi(() => { throw item.error; });
    const diagnostics: unknown[] = [];
    await assert.rejects(
      transcribeYouTubeVideoWithGemini(
        { videoUrl: VIDEO_URL },
        optionsFor(fake, { requestId: 'req-test', diagnostic: (diagnostic: unknown) => diagnostics.push(diagnostic) }),
      ),
    );
    assert.equal(diagnostics.length, 1);
    const diagnostic = diagnostics[0] as Record<string, unknown>;
    assert.equal(diagnostic.internalCode, item.code);
    assert.equal(diagnostic.providerHttpStatus, item.error.status);
    assert.equal(diagnostic.requestId, 'req-test');
    assert.equal(diagnostic.videoId, VIDEO_ID);
    assert.equal(diagnostic.model, 'test-model');
    assert.ok(typeof diagnostic.stage === 'string');
    assert.ok(!JSON.stringify(diagnostic).includes('https://www.youtube.com'));
    assert.ok(!JSON.stringify(diagnostic).includes('GEMINI_API_KEY'));
    assert.ok(!JSON.stringify(diagnostic).includes('Authorization'));
  }
});

test('malformed provider errors produce redacted diagnostics without secrets', async () => {
  const fake = fakeAi(() => {
    throw Object.assign(new Error('https://www.youtube.com/watch?v=tuNxsrFgOVw x-goog-api-key=secret Authorization=Bearer token'), {
      status: 422,
    });
  });
  const diagnostics: unknown[] = [];
  await assert.rejects(
    transcribeYouTubeVideoWithGemini(
      { videoUrl: VIDEO_URL },
      optionsFor(fake, { diagnostic: (diagnostic: unknown) => diagnostics.push(diagnostic) }),
    ),
  );
  const message = String((diagnostics[0] as Record<string, unknown>).sanitizedMessage);
  assert.ok(message.includes('[URL_REDACTED]'));
  assert.ok(message.includes('[SECRET_REDACTED]'));
  assert.ok(!message.includes(VIDEO_ID));
  assert.ok(!message.includes('secret'));
  assert.ok(!message.includes('Bearer token'));
});

test('processing timeout returns 504 even when the fake client ignores abort', async () => {
  const fake = fakeAi(() => new Promise<{ text?: string }>(() => {}));
  await expectServiceError(
    transcribeYouTubeVideoWithGemini(
      { videoUrl: VIDEO_URL },
      optionsFor(fake, { timeoutMs: 10 }),
    ),
    504,
    'GEMINI_TIMEOUT',
  );
  assert.equal(fake.calls.length, 1);
});
