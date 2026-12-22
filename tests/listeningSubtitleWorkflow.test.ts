import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ListeningSubtitleWorkflow,
  ListeningSubtitleWorkflowError,
  mapTranslationsToCues,
  publicTranscriptFetch,
  serializePreparedSubtitleTrack,
  SUBTITLE_TRANSLATION_BATCH_CUES,
  SUBTITLE_TRANSLATION_CONCURRENCY,
  TranslationRequestLimiter,
  type AuthenticatedFetch,
  type ListeningSubtitleTrackUpdate,
  type PreparedSubtitleTrack,
} from '../src/services/listeningSubtitleWorkflow.ts';
import { parseTranscriptImportFile } from '../src/utils/subtitleParser.ts';
import type { EditableSubtitleCue } from '../src/utils/subtitlePreview.ts';

const VIDEO_ID = 'tuNxsrFgOVw';
const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
const JAPANESE_VTT = `WEBVTT
Kind: captions
Language: ja

00:00:01.000 --> 00:00:02.500
今日は学校へ行きます。

00:00:03.000 --> 00:00:04.000
明日も行きます。
`;
const ENGLISH_VTT = `WEBVTT
Kind: captions
Language: en

00:00:01.000 --> 00:00:02.500
Good morning.

00:00:03.000 --> 00:00:04.000
See you tomorrow.
`;

function timedVtt(language: 'ja' | 'en', cueCount: number): string {
  const timestamp = (seconds: number) => {
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    return `00:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}.000`;
  };
  const blocks = Array.from({ length: cueCount }, (_, index) => {
    const start = index * 2;
    const text = language === 'ja' ? `日本語の文${index + 1}。` : `English sentence ${index + 1}.`;
    return `${timestamp(start)} --> ${timestamp(start + 1)}\n${text}`;
  });
  return `WEBVTT\nLanguage: ${language}\n\n${blocks.join('\n\n')}\n`;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function jsonResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as Response;
}

function extractionResponse(
  tracks: Array<{ language: 'ja' | 'en'; content: string }>,
  extra: Record<string, unknown> = {},
): Response {
  return jsonResponse({ videoId: VIDEO_ID, tracks, ...extra });
}

function translationResponse(body: { language: 'ja' | 'en'; cues: Array<{ cueId: string; text: string }> }): Response {
  const burmeseById: Record<string, string> = {
    s001: 'မင်္ဂလာပါ',
    s002: 'ကျေးဇူးတင်ပါတယ်',
  };
  return jsonResponse({
    language: body.language,
    translations: body.cues.map((cue) => ({
      cueId: cue.cueId,
      text: burmeseById[cue.cueId] ?? 'ဘာသာပြန်ထားသည်',
    })).reverse(),
  });
}

function makeFetch(
  handler: (path: string, body: any) => Response | Promise<Response>,
) {
  const calls: Array<{ path: string; body: any }> = [];
  const fetchFn: AuthenticatedFetch = async (path, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ path, body });
    return handler(path, body);
  };
  return { calls, fetchFn };
}

function extractionOnly(track: { language: 'ja' | 'en'; content: string }, extra: Record<string, unknown> = {}) {
  return makeFetch((path) => {
    assert.ok(path.includes('/api/listening-studio/youtube/subtitles'));
    return extractionResponse([track], extra);
  });
}

test('public transcript fetch omits credentials and does not add authorization', async (t) => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  globalThis.fetch = (async (input, init) => {
    calls.push({ input, init });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  await publicTranscriptFetch('/api/listening-studio/youtube/subtitles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });

  assert.equal(calls.length, 1);
  assert.equal(String(calls[0].input), '/api/listening-studio/youtube/subtitles');
  assert.equal(calls[0].init?.credentials, 'omit');
  assert.equal(new Headers(calls[0].init?.headers).get('authorization'), null);
});

test('Japanese extraction, local Hiragana, and exact-ID Burmese mapping preserve cues', async () => {
  const { calls, fetchFn } = makeFetch((path, body) => {
    if (path.includes('/youtube/subtitles')) return extractionResponse([{ language: 'ja', content: JAPANESE_VTT }]);
    assert.ok(path.includes('/subtitles/translate'));
    return translationResponse(body);
  });
  const workflow = new ListeningSubtitleWorkflow();
  const statuses: string[] = [];
  const result = await workflow.process({
    url: VIDEO_URL,
    fetchFn,
    onStatus: (status) => statuses.push(status.stage),
  });

  assert.equal(result.tracks.length, 1);
  const track = result.tracks[0];
  assert.equal(track.language, 'ja');
  assert.deepEqual(track.cues.map((cue) => cue.id), ['s001', 's002']);
  assert.deepEqual(track.cues.map((cue) => cue.burmese), ['မင်္ဂလာပါ', 'ကျေးဇူးတင်ပါတယ်']);
  assert.equal(track.cues[0].startTime, '1');
  assert.equal(track.cues[0].endTime, '2.5');
  assert.equal(track.cues[1].startTime, '3');
  assert.ok(track.cues.every((cue) => cue.japanese && cue.hiragana && cue.burmese));
  assert.ok(track.cues.every((cue) => !('romaji' in cue)));
  assert.ok(statuses.includes('extracting'));
  assert.ok(statuses.includes('translating-ja'));

  const extractionCall = calls.find((call) => call.path.includes('/youtube/subtitles'))!;
  assert.equal(extractionCall.path, '/api/listening-studio/youtube/subtitles');
  assert.deepEqual(extractionCall.body.languages, ['ja', 'en']);
  const translationCall = calls.find((call) => call.path.includes('/subtitles/translate'))!;
  assert.equal(translationCall.path, '/api/listening-studio/subtitles/translate');
  assert.equal(translationCall.body.language, 'ja');
  assert.deepEqual(translationCall.body.cues.map((cue: { cueId: string }) => cue.cueId), ['s001', 's002']);
  assert.ok(!JSON.stringify(translationCall.body).includes('hiragana'));
  assert.ok(!JSON.stringify(translationCall.body).includes('romaji'));

  const serialized = serializePreparedSubtitleTrack(track);
  const parsed = parseTranscriptImportFile(serialized, 'youtube-ja.srt');
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].startTime, 1);
  assert.equal(parsed.items[0].endTime, 2.5);
  assert.equal(parsed.items[0].japanese, '今日は学校へ行きます。');
  assert.ok(!serialized.includes('Romaji:'));
});

test('multiline automatic Japanese cues preserve full source through import', async () => {
  const source = 'です。\nなるほどな。';
  const content = `WEBVTT\nLanguage: ja\n\n00:00:01.000 --> 00:00:02.000\n${source}\n`;
  const { fetchFn } = makeFetch((path, body) => {
    if (path.includes('/youtube/subtitles')) return extractionResponse([{ language: 'ja', content }]);
    return translationResponse(body);
  });
  const result = await new ListeningSubtitleWorkflow().process({ url: VIDEO_URL, fetchFn });
  const track = result.tracks[0];

  assert.equal(track.cues[0].japanese, source);
  assert.ok(track.cues[0].hiragana.length > 0);
  const imported = parseTranscriptImportFile(
    serializePreparedSubtitleTrack(track),
    'youtube-ja.srt',
  ).items[0];
  assert.equal(imported.japanese, source);
  assert.equal(imported.startTime, 1);
  assert.equal(imported.endTime, 2);
  assert.equal(imported.burmese, 'မင်္ဂလာပါ');
  assert.ok(!('romaji' in track.cues[0]));
});

test('English extraction and translation stay separate and preserve source text', async () => {
  const { fetchFn } = makeFetch((path, body) => {
    if (path.includes('/youtube/subtitles')) return extractionResponse([{ language: 'en', content: ENGLISH_VTT }]);
    return translationResponse(body);
  });
  const result = await new ListeningSubtitleWorkflow().process({ url: VIDEO_URL, fetchFn });
  const track = result.tracks[0];

  assert.equal(track.language, 'en');
  assert.deepEqual(track.cues.map((cue) => cue.english), ['Good morning.', 'See you tomorrow.']);
  assert.deepEqual(track.cues.map((cue) => cue.burmese), ['မင်္ဂလာပါ', 'ကျေးဇူးတင်ပါတယ်']);
  assert.ok(track.cues.every((cue) => cue.hiragana === ''));
  assert.equal(track.cues[0].startTime, '1');
  assert.equal(track.cues[0].endTime, '2.5');
  const parsed = parseTranscriptImportFile(serializePreparedSubtitleTrack(track), 'youtube-en.srt');
  assert.equal(parsed.items[0].english, 'Good morning.');
  assert.equal(parsed.items[0].startTime, 1);
});

test('partial language availability returns only the available track', async () => {
  const { calls, fetchFn } = makeFetch((path, body) => {
    if (path.includes('/youtube/subtitles')) {
      return extractionResponse([{ language: 'ja', content: JAPANESE_VTT }], {
        missingLanguages: ['en'],
        errors: [{ language: 'en', code: 'NO_ENGLISH_SUBTITLES' }],
      });
    }
    return translationResponse(body);
  });
  const statuses: string[] = [];
  let finalMessage = '';
  const result = await new ListeningSubtitleWorkflow().process({
    url: VIDEO_URL,
    fetchFn,
    onStatus: (status) => {
      statuses.push(status.stage);
      finalMessage = status.message;
    },
  });

  assert.equal(result.tracks.length, 1);
  assert.equal(result.tracks[0].language, 'ja');
  assert.deepEqual(result.missingLanguages, ['en']);
  assert.equal(calls.filter((call) => call.path.includes('/subtitles/translate')).length, 1);
  assert.ok(statuses.includes('partial'));
  assert.equal(finalMessage, 'Only Japanese subtitles are available.');
});

test('translation failure retains source cues and timestamps without exposing internals', async () => {
  const { fetchFn } = makeFetch((path) => {
    if (path.includes('/youtube/subtitles')) return extractionResponse([{ language: 'ja', content: JAPANESE_VTT }]);
    return jsonResponse({ code: 'GEMINI_API_ERROR', error: 'provider secret detail' }, 502);
  });
  const result = await new ListeningSubtitleWorkflow().process({ url: VIDEO_URL, fetchFn });
  const track = result.tracks[0];

  assert.equal(track.translationError?.code, 'GEMINI_API_ERROR');
  assert.ok(track.cues.every((cue) => cue.burmese === ''));
  assert.deepEqual(track.cues.map((cue) => cue.japanese), ['今日は学校へ行きます。', '明日も行きます。']);
  assert.ok(track.cues.every((cue) => cue.hiragana.length > 0));
  assert.equal(track.cues[0].startTime, '1');
  assert.equal(track.cues[0].endTime, '2.5');
  const serialized = serializePreparedSubtitleTrack(track);
  assert.ok(serialized.includes('今日は学校へ行きます。'));
  assert.ok(!serialized.includes('provider secret detail'));
});

test('invalid translation payloads are rejected by exact cue ID validation', () => {
  const cues: EditableSubtitleCue[] = [
    { id: 'cue-A', sourceText: 'One', japanese: '', english: 'One', hiragana: '', burmese: '', startTime: '1', endTime: '2' },
    { id: 'cue-B', sourceText: 'Two', japanese: '', english: 'Two', hiragana: '', burmese: '', startTime: '2', endTime: '3' },
  ];
  const valid = mapTranslationsToCues(cues, 'en', {
    language: 'en',
    translations: [
      { cueId: 'cue-B', text: 'နှစ်' },
      { cueId: 'cue-A', text: 'တစ်' },
    ],
  });
  assert.deepEqual(valid.map((cue) => [cue.id, cue.burmese]), [['cue-A', 'တစ်'], ['cue-B', 'နှစ်']]);
  const numeric = mapTranslationsToCues(cues.slice(0, 1), 'en', {
    language: 'en',
    translations: [{ cueId: 'cue-A', text: '2024' }],
  });
  assert.equal(numeric[0]?.burmese, '2024');

  const invalidPayloads = [
    { language: 'en', translations: [{ cueId: 'cue-A', text: 'တစ်' }] },
    { language: 'en', translations: [{ cueId: 'cue-A', text: 'တစ်' }, { cueId: 'cue-A', text: 'နှစ်' }] },
    { language: 'en', translations: [{ cueId: 'cue-A', text: 'တစ်' }, { cueId: 'unknown', text: 'နှစ်' }] },
    { language: 'en', translations: [{ cueId: 'cue-A', text: ' ' }, { cueId: 'cue-B', text: 'နှစ်' }] },
    { language: 'en', translations: [{ cueId: 'cue-A', text: 'Hello' }, { cueId: 'cue-B', text: 'နှစ်' }] },
  ];
  for (const payload of invalidPayloads) {
    assert.throws(
      () => mapTranslationsToCues(cues, 'en', payload),
      (error: unknown) => error instanceof ListeningSubtitleWorkflowError && error.code === 'INVALID_TRANSLATION_RESPONSE',
    );
  }
});

test('unchanged cue sets reuse successful track translations', async () => {
  let translationCalls = 0;
  const { calls, fetchFn } = makeFetch((path, body) => {
    if (path.includes('/youtube/subtitles')) return extractionResponse([{ language: 'ja', content: JAPANESE_VTT }]);
    translationCalls += 1;
    return translationResponse(body);
  });
  const workflow = new ListeningSubtitleWorkflow();
  const first = await workflow.process({ url: VIDEO_URL, fetchFn });
  const second = await workflow.process({ url: VIDEO_URL, fetchFn });

  assert.equal(translationCalls, 1);
  assert.equal(calls.filter((call) => call.path.includes('/youtube/subtitles')).length, 2);
  assert.equal(first.tracks[0].fromCache, false);
  assert.equal(second.tracks[0].fromCache, true);
});

test('authentication, missing-key, rate-limit, and no-subtitle errors remain safe', async () => {
  const unauthenticated = makeFetch(() => jsonResponse({ code: 'UNAUTHENTICATED', error: 'private detail' }, 401));
  await assert.rejects(
    new ListeningSubtitleWorkflow().process({ url: VIDEO_URL, fetchFn: unauthenticated.fetchFn }),
    (error: unknown) => error instanceof ListeningSubtitleWorkflowError &&
      error.code === 'UNAUTHENTICATED' && !error.message.includes('private detail'),
  );

  for (const [status, code] of [[503, 'GEMINI_API_KEY_MISSING'], [429, 'GEMINI_RATE_LIMITED']] as const) {
    const { fetchFn } = makeFetch((path) => {
      if (path.includes('/youtube/subtitles')) return extractionResponse([{ language: 'ja', content: JAPANESE_VTT }]);
      return jsonResponse({ code, error: 'private provider detail' }, status);
    });
    const result = await new ListeningSubtitleWorkflow().process({ url: VIDEO_URL, fetchFn });
    assert.equal(result.tracks[0].translationError?.code, code);
    assert.equal(
      result.tracks[0].translationError?.message,
      code === 'GEMINI_API_KEY_MISSING'
        ? 'Gemini API key is not configured on the server.'
        : 'The request rate limit was reached. Please try again later.',
    );
    assert.ok(result.tracks[0].cues.every((cue) => cue.burmese === ''));
    assert.ok(!result.tracks[0].translationError?.message.includes('private provider detail'));
  }

  const noSubtitles = makeFetch(() => jsonResponse({ code: 'NO_USABLE_SUBTITLES' }, 404));
  await assert.rejects(
    new ListeningSubtitleWorkflow().process({ url: VIDEO_URL, fetchFn: noSubtitles.fetchFn }),
    (error: unknown) => error instanceof ListeningSubtitleWorkflowError && error.code === 'NO_USABLE_SUBTITLES',
  );
});

test('translation uses bounded batches, concurrent tracks, progressive updates, and timings', async () => {
  const cueCount = SUBTITLE_TRANSLATION_BATCH_CUES + 5;
  const events: string[] = [];
  const ready: PreparedSubtitleTrack[] = [];
  const updates: ListeningSubtitleTrackUpdate[] = [];
  const requestLanguages: string[] = [];
  let activeRequests = 0;
  let maxActiveRequests = 0;
  const fetchFn: AuthenticatedFetch = async (path, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (path.includes('/youtube/subtitles')) {
      await delay(25);
      return extractionResponse([
        { language: 'ja', content: timedVtt('ja', cueCount) },
        { language: 'en', content: timedVtt('en', cueCount) },
      ]);
    }
    events.push(`translate:${body.language}`);
    requestLanguages.push(body.language);
    activeRequests += 1;
    maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
    try {
      await delay(20);
      assert.ok(body.cues.length <= SUBTITLE_TRANSLATION_BATCH_CUES);
      return translationResponse(body);
    } finally {
      activeRequests -= 1;
    }
  };

  const result = await new ListeningSubtitleWorkflow().process({
    url: VIDEO_URL,
    fetchFn,
    onTrackReady: (track) => {
      ready.push(track);
      events.push(`ready:${track.language}`);
    },
    onTrackUpdate: (update) => {
      updates.push(update);
    },
  });

  assert.equal(ready.length, 2);
  assert.ok(ready.every((track) => track.translatedCueCount === 0));
  assert.equal(requestLanguages.length, 4);
  assert.ok(requestLanguages.includes('ja') && requestLanguages.includes('en'));
  assert.equal(maxActiveRequests, SUBTITLE_TRANSLATION_CONCURRENCY);
  assert.ok(maxActiveRequests <= SUBTITLE_TRANSLATION_CONCURRENCY);
  const firstTranslationEvent = events.findIndex((event) => event.startsWith('translate:'));
  assert.equal(events.slice(0, firstTranslationEvent).filter((event) => event.startsWith('ready:')).length, 2);
  assert.ok(updates.some((update) => update.completedCues === SUBTITLE_TRANSLATION_BATCH_CUES));
  assert.ok(result.tracks.every((track) => track.translatedCueCount === cueCount));
  assert.ok(result.timings.extractionMs >= 15);
  assert.ok(result.timings.hiraganaMs >= 0);
  assert.ok(result.timings.translationMs >= 15);
  assert.ok(result.timings.totalMs >= result.timings.translationMs);
});

test('successful batches are reused after a partial translation failure', async () => {
  const cueCount = SUBTITLE_TRANSLATION_BATCH_CUES + 5;
  let failSecondBatch = true;
  let translationRequests = 0;
  const { fetchFn } = makeFetch(async (path, body) => {
    if (path.includes('/youtube/subtitles')) {
      return extractionResponse([{ language: 'ja', content: timedVtt('ja', cueCount) }]);
    }
    translationRequests += 1;
    if (failSecondBatch && body.cues[0]?.cueId === `s${String(SUBTITLE_TRANSLATION_BATCH_CUES + 1).padStart(3, '0')}`) {
      failSecondBatch = false;
      return jsonResponse({ code: 'GEMINI_API_ERROR' }, 502);
    }
    return translationResponse(body);
  });
  const workflow = new ListeningSubtitleWorkflow();

  const first = await workflow.process({ url: VIDEO_URL, fetchFn });
  assert.equal(first.tracks[0].translationError?.code, 'GEMINI_API_ERROR');
  assert.equal(first.tracks[0].translatedCueCount, SUBTITLE_TRANSLATION_BATCH_CUES);
  assert.equal(translationRequests, 2);
  assert.ok(first.tracks[0].cues.slice(0, SUBTITLE_TRANSLATION_BATCH_CUES).every((cue) => cue.burmese));
  assert.ok(first.tracks[0].cues.slice(SUBTITLE_TRANSLATION_BATCH_CUES).every((cue) => !cue.burmese));

  const second = await workflow.process({ url: VIDEO_URL, fetchFn });
  assert.equal(second.tracks[0].translationError, null);
  assert.equal(second.tracks[0].translatedCueCount, cueCount);
  assert.equal(translationRequests, 3);

  const third = await workflow.process({ url: VIDEO_URL, fetchFn });
  assert.equal(third.tracks[0].fromCache, true);
  assert.equal(translationRequests, 3);
});

test('an oversized cue is rejected before a provider request', async () => {
  const content = `WEBVTT\nLanguage: en\n\n00:00:00.000 --> 00:00:01.000\n${'x'.repeat(50 * 1024)}\n`;
  let translationRequests = 0;
  const { fetchFn } = makeFetch((path) => {
    if (path.includes('/youtube/subtitles')) return extractionResponse([{ language: 'en', content }]);
    translationRequests += 1;
    return translationResponse({ language: 'en', cues: [] });
  });
  const result = await new ListeningSubtitleWorkflow().process({ url: VIDEO_URL, fetchFn });

  assert.equal(result.tracks[0].translationError?.code, 'TRANSLATION_BATCH_TOO_LARGE');
  assert.equal(translationRequests, 0);
  assert.equal(result.tracks[0].cues[0].english.length, 50 * 1024);
});

test('request limiter enforces a rolling request window', async () => {
  const limiter = new TranslationRequestLimiter(2, 2, 40);
  const starts: number[] = [];
  const run = () => limiter.run(async () => {
    starts.push(Date.now());
    await delay(5);
  });

  await Promise.all([run(), run(), run()]);
  assert.equal(starts.length, 3);
  assert.ok(starts[2] - starts[0] >= 25);
});

test('extraction timeout rejects safely even when fetch does not honor abort', async () => {
  const { fetchFn } = makeFetch(() => new Promise<Response>(() => undefined));
  await assert.rejects(
    new ListeningSubtitleWorkflow().process({
      url: VIDEO_URL,
      fetchFn,
      extractionTimeoutMs: 10,
    }),
    (error: unknown) => error instanceof ListeningSubtitleWorkflowError &&
      error.code === 'REQUEST_TIMEOUT' && error.status === 504,
  );
});

test('translation timeout preserves source cues and returns a safe track error', async () => {
  const { fetchFn } = makeFetch((path) => {
    if (path.includes('/youtube/subtitles')) {
      return extractionResponse([{ language: 'en', content: ENGLISH_VTT }]);
    }
    return new Promise<Response>(() => undefined);
  });
  const result = await new ListeningSubtitleWorkflow().process({
    url: VIDEO_URL,
    fetchFn,
    translationTimeoutMs: 10,
  });

  assert.equal(result.tracks[0].translationError?.code, 'REQUEST_TIMEOUT');
  assert.equal(result.tracks[0].translatedCueCount, 0);
  assert.deepEqual(result.tracks[0].cues.map((cue) => cue.english), ['Good morning.', 'See you tomorrow.']);
});

test('yt-dlp configuration errors retain a safe actionable message', async () => {
  const { calls, fetchFn } = makeFetch(() =>
    jsonResponse({ code: 'YTDLP_NOT_CONFIGURED', error: 'private detail' }, 503),
  );

  await assert.rejects(
    new ListeningSubtitleWorkflow().process({ url: VIDEO_URL, fetchFn }),
    (error: unknown) => {
      assert.ok(error instanceof ListeningSubtitleWorkflowError);
      assert.equal(error.code, 'YTDLP_NOT_CONFIGURED');
      assert.equal(error.status, 503);
      assert.equal(
        error.message,
        'Subtitle extraction is not configured correctly on the server. Please contact the administrator.',
      );
      assert.ok(!error.message.includes('private detail'));
      return true;
    },
  );
  assert.deepEqual(calls.map((call) => call.path), [
    '/api/listening-studio/youtube/subtitles',
  ]);
});

test('partial yt-dlp failures preserve source cues and use a specific error message', async () => {
  const { fetchFn } = makeFetch((path, body) => {
    if (path.includes('/youtube/subtitles')) {
      return extractionResponse([{ language: 'ja', content: JAPANESE_VTT }], {
        missingLanguages: ['en'],
        errors: [{ language: 'en', code: 'YTDLP_FAILED' }],
      });
    }
    return translationResponse(body);
  });

  const result = await new ListeningSubtitleWorkflow().process({ url: VIDEO_URL, fetchFn });
  assert.equal(result.tracks.length, 1);
  assert.equal(result.tracks[0].translatedCueCount, 2);
  assert.equal(result.errors[0]?.code, 'YTDLP_FAILED');
  assert.equal(
    result.errors[0]?.message,
    'Subtitle extraction failed for one or more tracks. Please try again.',
  );
  assert.ok(result.tracks[0].cues.every((cue) => cue.japanese && cue.burmese));
});

test('retry deadline preserves Japanese, Hiragana, timestamps, and successful batches', async () => {
  const cueCount = SUBTITLE_TRANSLATION_BATCH_CUES + 1;
  const content = timedVtt('ja', cueCount).replace(
    /日本語の文\d+。/g,
    '今日は学校へ行きます。',
  );
  let failSecondBatch = true;
  let translationRequests = 0;
  const diagnostics: Array<{ stage: string; code: string; elapsedMs: number }> = [];
  const { fetchFn } = makeFetch(async (path, body) => {
    if (path.includes('/youtube/subtitles')) {
      return extractionResponse([{ language: 'ja', content }]);
    }
    translationRequests += 1;
    const firstCueId = body.cues[0]?.cueId;
    if (
      failSecondBatch &&
      firstCueId === `s${String(SUBTITLE_TRANSLATION_BATCH_CUES + 1).padStart(3, '0')}`
    ) {
      failSecondBatch = false;
      return jsonResponse({ code: 'GEMINI_RETRY_DEADLINE_EXCEEDED', error: 'private detail' }, 504);
    }
    return translationResponse(body);
  });
  const workflow = new ListeningSubtitleWorkflow();

  const first = await workflow.process({
    url: VIDEO_URL,
    fetchFn,
    onDiagnostic: (event) => diagnostics.push(event),
  });
  const firstTrack = first.tracks[0];
  assert.equal(firstTrack.translationError?.code, 'GEMINI_RETRY_DEADLINE_EXCEEDED');
  assert.equal(firstTrack.translatedCueCount, SUBTITLE_TRANSLATION_BATCH_CUES);
  assert.ok(firstTrack.cues.slice(0, SUBTITLE_TRANSLATION_BATCH_CUES).every((cue) => cue.burmese));
  assert.equal(firstTrack.cues.at(-1)?.burmese, '');
  assert.ok(firstTrack.cues.every((cue) =>
    cue.japanese === '今日は学校へ行きます。' && cue.hiragana.length > 0
  ));
  assert.deepEqual(
    firstTrack.cues.map((cue) => cue.id),
    Array.from({ length: cueCount }, (_, index) => `s${String(index + 1).padStart(3, '0')}`),
  );
  assert.equal(firstTrack.cues[0]?.startTime, '0');
  assert.equal(firstTrack.cues.at(-1)?.startTime, '160');
  assert.equal(firstTrack.cues.at(-1)?.endTime, '161');
  assert.ok(firstTrack.cues.every((cue) => !('romaji' in cue)));
  assert.ok(diagnostics.some((event) =>
    event.stage === 'gemini_retry_deadline' &&
    event.code === 'GEMINI_RETRY_DEADLINE_EXCEEDED'
  ));
  assert.ok(!JSON.stringify(diagnostics).includes('今日は'));
  assert.ok(!JSON.stringify(diagnostics).includes('private detail'));

  const second = await workflow.process({ url: VIDEO_URL, fetchFn });
  assert.equal(second.tracks[0].translationError, null);
  assert.equal(second.tracks[0].translatedCueCount, cueCount);
  assert.ok(second.tracks[0].cues.every((cue) => cue.burmese));
  assert.equal(translationRequests, 3);
});

test('partial yt-dlp timeout diagnostics preserve the available track', async () => {
  const diagnostics: Array<{ stage: string; code: string; elapsedMs: number }> = [];
  const { fetchFn } = makeFetch((path, body) => {
    if (path.includes('/youtube/subtitles')) {
      return extractionResponse([{ language: 'en', content: ENGLISH_VTT }], {
        errors: [{ language: 'ja', code: 'YTDLP_TIMEOUT' }],
      });
    }
    return translationResponse(body);
  });

  const result = await new ListeningSubtitleWorkflow().process({
    url: VIDEO_URL,
    fetchFn,
    onDiagnostic: (event) => diagnostics.push(event),
  });
  assert.equal(result.tracks.length, 1);
  assert.equal(result.tracks[0].language, 'en');
  assert.equal(result.errors[0]?.code, 'YTDLP_TIMEOUT');
  assert.ok(diagnostics.some((event) =>
    event.stage === 'yt_dlp_extraction' && event.code === 'YTDLP_TIMEOUT'
  ));
});

test('workflow diagnostics distinguish yt-dlp, frontend timeout, and caller cancellation', async () => {
  const extractionDiagnostics: Array<{ stage: string; code: string; elapsedMs: number }> = [];
  const extractionFailure = makeFetch(() =>
    jsonResponse({ code: 'YTDLP_TIMEOUT', error: 'private detail' }, 504),
  );
  await assert.rejects(
    new ListeningSubtitleWorkflow().process({
      url: VIDEO_URL,
      fetchFn: extractionFailure.fetchFn,
      onDiagnostic: (event) => extractionDiagnostics.push(event),
    }),
    (error: unknown) => error instanceof ListeningSubtitleWorkflowError && error.code === 'YTDLP_TIMEOUT',
  );
  assert.ok(extractionDiagnostics.some((event) =>
    event.stage === 'yt_dlp_extraction' && event.code === 'YTDLP_TIMEOUT'
  ));

  const frontendDiagnostics: Array<{ stage: string; code: string; elapsedMs: number }> = [];
  const frontendTimeout = makeFetch((path) => {
    if (path.includes('/youtube/subtitles')) {
      return extractionResponse([{ language: 'en', content: ENGLISH_VTT }]);
    }
    return new Promise<Response>(() => undefined);
  });
  const timeoutResult = await new ListeningSubtitleWorkflow().process({
    url: VIDEO_URL,
    fetchFn: frontendTimeout.fetchFn,
    translationTimeoutMs: 10,
    onDiagnostic: (event) => frontendDiagnostics.push(event),
  });
  assert.equal(timeoutResult.tracks[0].translationError?.code, 'REQUEST_TIMEOUT');
  assert.ok(frontendDiagnostics.some((event) =>
    event.stage === 'frontend_request' && event.code === 'REQUEST_TIMEOUT'
  ));

  const controller = new AbortController();
  controller.abort();
  const cancellationDiagnostics: Array<{ stage: string; code: string; elapsedMs: number }> = [];
  const cancelledFetch = makeFetch(() => new Promise<Response>(() => undefined));
  await assert.rejects(
    new ListeningSubtitleWorkflow().process({
      url: VIDEO_URL,
      fetchFn: cancelledFetch.fetchFn,
      signal: controller.signal,
      onDiagnostic: (event) => cancellationDiagnostics.push(event),
    }),
    (error: unknown) => error instanceof ListeningSubtitleWorkflowError && error.code === 'WORKFLOW_CANCELLED',
  );
  assert.equal(cancelledFetch.calls.length, 0);
  assert.ok(cancellationDiagnostics.some((event) =>
    event.stage === 'caller_cancellation' && event.code === 'WORKFLOW_CANCELLED'
  ));
});
