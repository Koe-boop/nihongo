import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  resolveMediaMimeType,
  transcribeYouTubeMediaWithGemini,
  YouTubeGeminiError,
  type YouTubeGeminiMediaOptions,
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
      burmese: 'မင်္ဂလာပါ',
    },
  ],
};

type GenerateParams = {
  model?: string;
  contents?: { parts?: Array<Record<string, unknown>> };
  config?: { abortSignal?: AbortSignal };
};

function fakeAi(
  handler: (params: GenerateParams) => { text?: string } | Promise<{ text?: string }>,
  files?: {
    upload: (params: { file: string; config?: { mimeType?: string } }) => Promise<Record<string, unknown>>;
    get: (params: { name: string }) => Promise<Record<string, unknown>>;
  },
) {
  const calls: GenerateParams[] = [];
  return {
    calls,
    ai: {
      models: {
        generateContent: async (params: any) => {
          calls.push(params as GenerateParams);
          return handler(params as GenerateParams);
        },
      },
      ...(files ? { files } : {}),
    },
  };
}

function baseOptions(extra: Record<string, unknown> = {}): YouTubeGeminiMediaOptions {
  return {
    model: 'test-model',
    maxRetries: 0,
    retrySleep: async () => {},
    ...extra,
  } as unknown as YouTubeGeminiMediaOptions;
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

function makeTempDir(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-media-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('small audio is sent inline as base64 and returns Japanese, Hiragana, and Burmese without Romaji', async () => {
  const fake = fakeAi(() => ({ text: JSON.stringify(VALID_RESPONSE) }));
  const result = await transcribeYouTubeMediaWithGemini(
    { videoUrl: VIDEO_URL, videoId: VIDEO_ID, metadata: { title: 'Japanese lesson' } },
    baseOptions({
      ai: fake.ai,
      media: { data: new Uint8Array([1, 2, 3]), mimeType: 'audio/mpeg', fileName: 'lesson.mp3' },
    }),
  );

  assert.equal(result.videoId, VIDEO_ID);
  assert.equal(result.canonicalUrl, VIDEO_URL);
  assert.equal(result.sentences.length, 1);
  const sentence = result.sentences[0];
  assert.equal(sentence.japanese, 'こんにちは。');
  assert.equal(sentence.burmese, 'မင်္ဂလာပါ');
  assert.equal(sentence.timestampsAvailable, true);
  assert.equal('romaji' in sentence, false);

  const parts = fake.calls[0].contents?.parts ?? [];
  assert.equal(parts.length, 2);
  const inline = parts[0].inlineData as { mimeType: string; data: string };
  assert.equal(inline.mimeType, 'audio/mpeg');
  assert.equal(Buffer.from(inline.data, 'base64').length, 3);
  const instruction = String(parts[1].text);
  assert.match(instruction, /Do NOT generate Romaji/);
  assert.match(instruction, new RegExp(`Canonical YouTube URL: ${VIDEO_URL.replace(/[?]/g, '\\?')}`));
});

test('video media goes through the Gemini Files API and the temp file is cleaned up', async (t) => {
  const tempDir = makeTempDir(t);
  const uploadCalls: Array<{ file: string; mimeType?: string }> = [];
  const getCalls: string[] = [];
  const files = {
    upload: async (params: { file: string; config?: { mimeType?: string } }) => {
      uploadCalls.push({ file: params.file, mimeType: params.config?.mimeType });
      assert.ok(fs.existsSync(params.file), 'temp file must exist during upload');
      return {
        name: 'files/abc123',
        uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123',
        state: 'PROCESSING',
        mimeType: params.config?.mimeType,
      };
    },
    get: async (params: { name: string }) => {
      getCalls.push(params.name);
      return {
        name: params.name,
        uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123',
        state: 'ACTIVE',
        mimeType: 'video/mp4',
      };
    },
  };
  const fake = fakeAi(() => ({ text: JSON.stringify(VALID_RESPONSE) }), files);

  const result = await transcribeYouTubeMediaWithGemini(
    { videoUrl: VIDEO_URL, videoId: VIDEO_ID },
    baseOptions({
      ai: fake.ai,
      tempDir,
      media: { data: new Uint8Array([4, 5, 6]), mimeType: 'video/mp4', fileName: 'lesson.mp4' },
    }),
  );

  assert.equal(result.sentences.length, 1);
  assert.equal(uploadCalls.length, 1);
  assert.equal(uploadCalls[0].mimeType, 'video/mp4');
  assert.ok(uploadCalls[0].file.startsWith(tempDir));
  assert.ok(uploadCalls[0].file.endsWith('.mp4'));
  assert.deepEqual(getCalls, ['files/abc123']);

  const parts = fake.calls[0].contents?.parts ?? [];
  const fileData = parts[0].fileData as { fileUri: string; mimeType: string };
  assert.equal(fileData.fileUri, 'https://generativelanguage.googleapis.com/v1beta/files/abc123');
  assert.equal(fileData.mimeType, 'video/mp4');
  assert.equal(parts[0].inlineData, undefined);

  // Temp file removed after processing.
  assert.deepEqual(fs.readdirSync(tempDir), []);
});

test('audio larger than 10 MB also uses the Files API upload path', async (t) => {
  const tempDir = makeTempDir(t);
  let uploaded = false;
  const files = {
    upload: async () => {
      uploaded = true;
      return { name: 'files/big', uri: 'https://example.test/files/big', state: 'ACTIVE', mimeType: 'audio/mpeg' };
    },
    get: async () => ({ name: 'files/big', uri: 'https://example.test/files/big', state: 'ACTIVE', mimeType: 'audio/mpeg' }),
  };
  const fake = fakeAi(() => ({ text: JSON.stringify(VALID_RESPONSE) }), files);
  const big = new Uint8Array(10 * 1024 * 1024 + 1);

  await transcribeYouTubeMediaWithGemini(
    { videoId: VIDEO_ID },
    baseOptions({
      ai: fake.ai,
      tempDir,
      media: { data: big, mimeType: 'audio/mpeg', fileName: 'big.mp3' },
    }),
  );

  assert.equal(uploaded, true);
  const parts = fake.calls[0].contents?.parts ?? [];
  assert.ok(parts[0].fileData);
  assert.deepEqual(fs.readdirSync(tempDir), []);
});

test('empty, unsupported, and oversized media are rejected before Gemini', async () => {
  const fake = fakeAi(() => ({ text: JSON.stringify(VALID_RESPONSE) }));

  await expectServiceError(
    transcribeYouTubeMediaWithGemini(
      { videoId: VIDEO_ID },
      baseOptions({ ai: fake.ai, media: { data: new Uint8Array(0), mimeType: 'audio/mpeg', fileName: 'a.mp3' } }),
    ),
    400,
    'EMPTY_MEDIA',
  );

  await expectServiceError(
    transcribeYouTubeMediaWithGemini(
      { videoId: VIDEO_ID },
      baseOptions({ ai: fake.ai, media: { data: new Uint8Array([1]), mimeType: 'text/plain', fileName: 'notes.txt' } }),
    ),
    400,
    'UNSUPPORTED_MEDIA_TYPE',
  );

  await expectServiceError(
    transcribeYouTubeMediaWithGemini(
      { videoId: VIDEO_ID },
      baseOptions({
        ai: fake.ai,
        maxMediaBytes: 100,
        media: { data: new Uint8Array(101), mimeType: 'audio/mpeg', fileName: 'a.mp3' },
      }),
    ),
    413,
    'REQUEST_TOO_LARGE',
  );

  assert.equal(fake.calls.length, 0);
});

test('invalid YouTube input and metadata are rejected before media processing', async () => {
  const fake = fakeAi(() => ({ text: JSON.stringify(VALID_RESPONSE) }));
  const media = { data: new Uint8Array([1]), mimeType: 'audio/mpeg', fileName: 'a.mp3' };

  await expectServiceError(
    transcribeYouTubeMediaWithGemini({ videoUrl: 'not-a-url' }, baseOptions({ ai: fake.ai, media })),
    400,
    'INVALID_YOUTUBE_URL',
  );
  await expectServiceError(
    transcribeYouTubeMediaWithGemini({}, baseOptions({ ai: fake.ai, media })),
    400,
    'MISSING_VIDEO_ID',
  );
  await expectServiceError(
    transcribeYouTubeMediaWithGemini(
      { videoUrl: VIDEO_URL, videoId: 'aaaaaaaaaaa' },
      baseOptions({ ai: fake.ai, media }),
    ),
    400,
    'VIDEO_ID_MISMATCH',
  );
  await expectServiceError(
    transcribeYouTubeMediaWithGemini(
      { videoId: VIDEO_ID, metadata: { title: 'x'.repeat(201) } },
      baseOptions({ ai: fake.ai, media }),
    ),
    400,
    'INVALID_METADATA',
  );
  assert.equal(fake.calls.length, 0);
});

test('mime type is inferred from the file extension when the header is missing', async () => {
  const fake = fakeAi(() => ({ text: JSON.stringify(VALID_RESPONSE) }));
  await transcribeYouTubeMediaWithGemini(
    { videoId: VIDEO_ID },
    baseOptions({
      ai: fake.ai,
      media: { data: new Uint8Array([1]), mimeType: '', fileName: 'lecture.mp3' },
    }),
  );
  const parts = fake.calls[0].contents?.parts ?? [];
  const inline = parts[0].inlineData as { mimeType: string };
  assert.equal(inline.mimeType, 'audio/mpeg');

  assert.equal(resolveMediaMimeType('', 'clip.webm'), 'video/webm');
  assert.equal(resolveMediaMimeType('audio/wav', 'clip.bin'), 'audio/wav');
  assert.equal(resolveMediaMimeType('text/plain', 'notes.txt'), 'text/plain');
});

test('provider rate limits and retryable failures are classified and bounded', async () => {
  const rateLimited = fakeAi(() => {
    throw Object.assign(new Error('quota exceeded'), { status: 429 });
  });
  await expectServiceError(
    transcribeYouTubeMediaWithGemini(
      { videoId: VIDEO_ID },
      baseOptions({
        ai: rateLimited.ai,
        maxRetries: 2,
        media: { data: new Uint8Array([1]), mimeType: 'audio/mpeg', fileName: 'a.mp3' },
      }),
    ),
    429,
    'GEMINI_RATE_LIMITED',
  );
  assert.equal(rateLimited.calls.length, 1, '429 must not be retried');

  let attempts = 0;
  const flaky = fakeAi(() => {
    attempts += 1;
    if (attempts === 1) throw Object.assign(new Error('overloaded'), { status: 503 });
    return { text: JSON.stringify(VALID_RESPONSE) };
  });
  const result = await transcribeYouTubeMediaWithGemini(
    { videoId: VIDEO_ID },
    baseOptions({
      ai: flaky.ai,
      maxRetries: 1,
      media: { data: new Uint8Array([1]), mimeType: 'audio/mpeg', fileName: 'a.mp3' },
    }),
  );
  assert.equal(result.sentences.length, 1);
  assert.equal(flaky.calls.length, 2);
});

test('invalid Gemini responses are rejected with safe errors', async () => {
  const media = { data: new Uint8Array([1]), mimeType: 'audio/mpeg', fileName: 'a.mp3' };

  const empty = fakeAi(() => ({ text: '   ' }));
  await expectServiceError(
    transcribeYouTubeMediaWithGemini({ videoId: VIDEO_ID }, baseOptions({ ai: empty.ai, media })),
    502,
    'INVALID_GEMINI_RESPONSE',
  );

  const noSentences = fakeAi(() => ({ text: JSON.stringify({ language: 'ja', sentences: [] }) }));
  await expectServiceError(
    transcribeYouTubeMediaWithGemini({ videoId: VIDEO_ID }, baseOptions({ ai: noSentences.ai, media })),
    422,
    'EMPTY_TRANSCRIPT',
  );

  const badTimestamps = fakeAi(() => ({
    text: JSON.stringify({
      language: 'ja',
      sentences: [
        { sentenceId: 's001', startTime: 5, endTime: 2, originalText: 'x', language: 'ja', japanese: 'x', burmese: 'x' },
      ],
    }),
  }));
  await expectServiceError(
    transcribeYouTubeMediaWithGemini({ videoId: VIDEO_ID }, baseOptions({ ai: badTimestamps.ai, media })),
    422,
    'INVALID_TIMESTAMPS',
  );
});

test('unknown provider failures return a generic error without internals', async () => {
  const fake = fakeAi(() => {
    throw new Error('secret GEMINI_API_KEY=sk-test detail');
  });
  await expectServiceError(
    transcribeYouTubeMediaWithGemini(
      { videoId: VIDEO_ID },
      baseOptions({ ai: fake.ai, media: { data: new Uint8Array([1]), mimeType: 'audio/mpeg', fileName: 'a.mp3' } }),
    ),
    502,
    'GEMINI_API_ERROR',
  );
});
