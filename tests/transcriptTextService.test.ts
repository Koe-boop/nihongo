import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TranscriptTextError,
  transcribeText,
} from '../server/transcriptTextService.ts';

test('transcribeText segments Japanese text, generates Burmese translation, and runs local Hiragana', async () => {
  const result = await transcribeText('今日はいい天気ですね。', {
    language: 'ja',
    ai: {
      models: {
        generateContent: async () => ({
          text: JSON.stringify([
            {
              sentenceId: 's001',
              originalText: '今日はいい天気ですね。',
              language: 'ja',
              translation: 'ဒီနေ့ ရာသီဥတုကောင်းတယ်နော်။',
            },
          ]),
        }),
      },
    },
  });

  assert.equal(result.language, 'ja');
  assert.equal(result.sentences.length, 1);
  assert.equal(result.sentences[0]?.japanese, '今日はいい天気ですね。');
  assert.equal(result.sentences[0]?.burmese, 'ဒီနေ့ ရာသီဥတုကောင်းတယ်နော်။');
  assert.equal(result.sentences[0]?.timestampsAvailable, false);
  assert.equal(result.sentences[0]?.startTime, null);
  assert.ok(result.sentences[0]?.hiragana.length);
});

test('transcribeText supports Burmese source text to Japanese translation', async () => {
  const result = await transcribeText('မင်္ဂလာပါ။', {
    ai: {
      models: {
        generateContent: async () => ({
          text: '```json\n[{"sentenceId":"s001","originalText":"မင်္ဂလာပါ။","language":"my","translation":"こんにちは。"}]\n```',
        }),
      },
    },
  });

  assert.equal(result.language, 'my');
  assert.equal(result.sentences[0]?.burmese, 'မင်္ဂလာပါ။');
  assert.equal(result.sentences[0]?.japanese, 'こんにちは。');
});

test('transcribeText rejects empty, oversized, and invalid language inputs without calling Gemini', async () => {
  let called = false;
  const ai = {
    models: {
      generateContent: async () => {
        called = true;
        return { text: '[]' };
      },
    },
  };

  await assert.rejects(
    () => transcribeText('   ', { ai }),
    (err: unknown) => err instanceof TranscriptTextError && err.status === 400 && err.code === 'EMPTY_TEXT',
  );
  await assert.rejects(
    () => transcribeText('あ'.repeat(12001), { ai }),
    (err: unknown) => err instanceof TranscriptTextError && err.status === 400 && err.code === 'TEXT_TOO_LARGE',
  );
  await assert.rejects(
    () => transcribeText('hello', { ai, language: 'fr' as any }),
    (err: unknown) => err instanceof TranscriptTextError && err.status === 400 && err.code === 'UNSUPPORTED_LANGUAGE',
  );
  assert.equal(called, false);
});

test('transcribeText retries transient 503/429 once and stops immediately on permanent 403', async () => {
  let transientCalls = 0;
  const recovered = await transcribeText('こんにちは', {
    maxRetries: 2,
    retrySleep: async () => {},
    ai: {
      models: {
        generateContent: async () => {
          transientCalls += 1;
          if (transientCalls === 1) {
            throw Object.assign(new Error('503 UNAVAILABLE'), { status: 503 });
          }
          return {
            text: JSON.stringify([
              {
                sentenceId: 's001',
                originalText: 'こんにちは',
                language: 'ja',
                translation: 'မင်္ဂလာပါ',
              },
            ]),
          };
        },
      },
    },
  });
  assert.equal(transientCalls, 2);
  assert.equal(recovered.sentences[0]?.burmese, 'မင်္ဂလာပါ');

  let authCalls = 0;
  await assert.rejects(
    () =>
      transcribeText('こんにちは', {
        maxRetries: 2,
        retrySleep: async () => {},
        ai: {
          models: {
            generateContent: async () => {
              authCalls += 1;
              throw Object.assign(new Error('API_KEY_INVALID'), { status: 403 });
            },
          },
        },
      }),
    /API_KEY_INVALID/,
  );
  assert.equal(authCalls, 1);
});

test('transcribeText times out cleanly with 504 TranscriptTextError', async () => {
  await assert.rejects(
    () =>
      transcribeText('こんにちは', {
        timeoutMs: 15,
        maxRetries: 0,
        ai: {
          models: {
            generateContent: ({ config }) =>
              new Promise((_resolve, reject) => {
                config.abortSignal.addEventListener('abort', () => {
                  reject(new Error('aborted'));
                });
              }),
          },
        },
      }),
    (err: unknown) => err instanceof TranscriptTextError && err.status === 504 && err.code === 'GEMINI_TIMEOUT',
  );
});
