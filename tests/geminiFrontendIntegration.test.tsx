import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LearningMaterial, Transcript } from '../src/types/index.ts';
import { transcribeYouTubeWithGemini } from '../src/services/aiArchitecture.ts';
import { GeminiProcessButton } from '../src/features/listening/GeminiProcessButton.tsx';
import {
  canProcessWithGemini,
  captionsFromTranscript,
  captionsFromTranscriptDraft,
  getYouTubeGeminiSource,
  getYouTubeSeekTime,
  InFlightGuard,
  mapYouTubeGeminiSentences,
  prepareYouTubeGeminiRequest,
} from '../src/features/listening/geminiTranscript.ts';

const VIDEO_ID = 'tuNxsrFgOVw';
const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
const SOURCE = {
  videoUrl: VIDEO_URL,
  videoId: VIDEO_ID,
  metadata: { title: 'Japanese lesson' },
};
const CAPTIONS = [{ text: 'こんにちは。', startTime: 0, endTime: 1.5 }];

const youtubeMaterial: LearningMaterial = {
  id: 'material-youtube',
  title: 'Japanese lesson',
  sourceType: 'youtube',
  sourceLabel: 'YouTube',
  sourceUrl: VIDEO_URL,
  videoId: VIDEO_ID,
  durationSeconds: 12,
  level: 'N4',
  isSample: false,
  lastPlayedPosition: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastAccessedAt: '2026-01-01T00:00:00.000Z',
};

const transcript: Transcript = {
  id: 'transcript-1',
  materialId: youtubeMaterial.id,
  videoId: VIDEO_ID,
  language: 'ja',
  isSample: false,
  timestampsAvailable: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  sentences: [
    {
      id: 'sentence-2',
      sentenceId: 's002',
      transcriptId: 'transcript-1',
      index: 1,
      startTime: 2,
      endTime: 3,
      timestampsAvailable: true,
      japanese: 'さようなら',
      hiragana: 'さようなら',
      romaji: '',
      burmese: 'နှုတ်ဆက်ပါတယ်',
    },
    {
      id: 'sentence-1',
      sentenceId: 's001',
      transcriptId: 'transcript-1',
      index: 0,
      startTime: 0,
      endTime: 1.5,
      timestampsAvailable: true,
      japanese: 'こんにちは。',
      hiragana: 'こんにちは。',
      romaji: '',
      burmese: 'မင်္ဂလာပါ',
    },
  ],
};

test('button enablement accepts YouTube-only, audio-only, and text-only sources', () => {
  const base = {
    isProcessing: false,
    hasValidYouTubeVideo: false,
    hasUploadedAudio: false,
    hasTranscriptText: false,
    hasActiveMaterial: true,
  };
  assert.equal(canProcessWithGemini({ ...base, hasValidYouTubeVideo: true }), true);
  assert.equal(canProcessWithGemini({ ...base, hasUploadedAudio: true }), true);
  assert.equal(canProcessWithGemini({ ...base, hasTranscriptText: true }), true);
  assert.equal(canProcessWithGemini(base), false);
  assert.equal(canProcessWithGemini({ ...base, hasValidYouTubeVideo: true, isProcessing: true }), false);
  assert.equal(canProcessWithGemini({ ...base, hasValidYouTubeVideo: true, hasActiveMaterial: false }), false);
});

test('YouTube source uses a real valid URL or ID and rejects mismatches', () => {
  assert.deepEqual(getYouTubeGeminiSource(youtubeMaterial), SOURCE);
  assert.equal(getYouTubeGeminiSource({ ...youtubeMaterial, sourceUrl: 'not-a-url', videoId: undefined }), null);
  assert.equal(getYouTubeGeminiSource({ ...youtubeMaterial, videoId: 'aaaaaaaaaaa' }), null);
  assert.equal(getYouTubeGeminiSource(null), null);
});

test('captions come only from saved transcript segments and preserve real timestamps', () => {
  assert.deepEqual(captionsFromTranscript(transcript), [
    { text: 'こんにちは。', startTime: 0, endTime: 1.5 },
    { text: 'さようなら', startTime: 2, endTime: 3 },
  ]);
  assert.deepEqual(captionsFromTranscript(null), []);
});

test('SRT, VTT, and plain paste drafts produce captions without inventing timestamps', () => {
  const srt = '1\n00:00:00,000 --> 00:00:01,500\nこんにちは。';
  const vtt = 'WEBVTT\n\n00:00:02.000 --> 00:00:03.000\nさようなら';
  assert.deepEqual(captionsFromTranscriptDraft(srt), CAPTIONS);
  assert.deepEqual(captionsFromTranscriptDraft(vtt), [
    { text: 'さようなら', startTime: 2, endTime: 3 },
  ]);
  const plain = captionsFromTranscriptDraft('こんにちは。\nさようなら');
  assert.equal(plain.length, 2);
  assert.equal(plain.every((caption) => caption.startTime === undefined && caption.endTime === undefined), true);
  assert.deepEqual(captionsFromTranscriptDraft(''), []);
});

test('request preparation accepts a YouTube URL without captions', () => {
  assert.deepEqual(prepareYouTubeGeminiRequest(SOURCE), {
    kind: 'ready',
    input: SOURCE,
  });
});

test('helper invocation sends a URL-only request to the existing endpoint', async () => {
  let requestedPath = '';
  let requestedBody: unknown = null;
  const result = await transcribeYouTubeWithGemini(
    SOURCE,
    {
      fetchFn: async (path, init) => {
        requestedPath = path;
        requestedBody = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({
          videoId: VIDEO_ID,
          canonicalUrl: VIDEO_URL,
          language: 'ja',
          sentences: [{
            sentenceId: 's001',
            originalText: 'こんにちは。',
            language: 'ja',
            japanese: 'こんにちは。',
            hiragana: 'こんにちは。',
            burmese: 'မင်္ဂလာပါ',
            startTime: 0,
            endTime: 1.5,
            timestampsAvailable: true,
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    },
  );
  assert.equal(requestedPath, '/api/listening-studio/youtube/transcribe');
  assert.deepEqual(requestedBody, SOURCE);
  assert.equal(result.sentences[0].burmese, 'မင်္ဂလာပါ');
});

test('Gemini segments map to Japanese, Hiragana, Burmese, and existing timestamps', () => {
  const mapped = mapYouTubeGeminiSentences({
    language: 'ja',
    sentences: [{
      sentenceId: 's001',
      japanese: 'こんにちは。',
      hiragana: 'こんにちは。',
      burmese: 'မင်္ဂလာပါ',
      startTime: 0,
      endTime: 1.5,
      timestampsAvailable: true,
    }],
  });
  assert.deepEqual(mapped, [{
    sentenceId: 's001',
    japanese: 'こんにちは。',
    hiragana: 'こんにちは。',
    burmese: 'မင်္ဂလာပါ',
    startTime: 0,
    endTime: 1.5,
    timestampsAvailable: true,
  }]);
});

test('YouTube seek times reject missing, negative, and non-finite values', () => {
  assert.equal(getYouTubeSeekTime(0), 0);
  assert.equal(getYouTubeSeekTime(12.5), 12.5);
  for (const value of [null, undefined, -1, Number.NaN, Number.POSITIVE_INFINITY, '12']) {
    assert.equal(getYouTubeSeekTime(value), null);
  }
});

test('in-flight guard prevents duplicate clicks and permits retry after finish', () => {
  const guard = new InFlightGuard();
  assert.equal(guard.tryStart(), true);
  assert.equal(guard.tryStart(), false);
  assert.equal(guard.isActive, true);
  guard.finish();
  assert.equal(guard.tryStart(), true);
  guard.finish();
});

test('Gemini button stays rendered with disabled, enabled, and loading states', () => {
  const disabled = renderToStaticMarkup(
    <GeminiProcessButton disabled={true} isProcessing={false} onClick={() => {}} />,
  );
  assert.match(disabled, /data-testid="process-with-gemini"/);
  assert.match(disabled, /Process with Gemini/);
  assert.match(disabled, /disabled=""/);

  const enabled = renderToStaticMarkup(
    <GeminiProcessButton disabled={false} isProcessing={false} onClick={() => {}} />,
  );
  assert.doesNotMatch(enabled, /disabled=""/);

  const loading = renderToStaticMarkup(
    <GeminiProcessButton disabled={true} isProcessing={true} onClick={() => {}} />,
  );
  assert.match(loading, /Processing with Gemini\.\.\./);
  assert.match(loading, /aria-busy="true"/);
  assert.match(loading, /animate-spin/);
});

test('guest flow uses the default fetch with no Authorization header or session requirement', async (t) => {
  const original = globalThis.fetch;
  let requestedUrl = '';
  let requestedInit: RequestInit | undefined;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    requestedUrl = String(input);
    requestedInit = init;
    return new Response(
      JSON.stringify({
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
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  // No fetchFn override: the same call the ListeningStudio guest flow makes.
  const result = await transcribeYouTubeWithGemini({
    ...SOURCE,
  });
  assert.equal(result.sentences[0].burmese, 'မင်္ဂလာပါ');
  assert.equal(requestedUrl, '/api/listening-studio/youtube/transcribe');
  const headers = new Headers(requestedInit?.headers);
  assert.equal(headers.has('Authorization'), false);
  assert.equal(headers.get('X-Requested-With'), 'NihongoStudio');
});
