import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareJapaneseSentences,
  tokenizeJapaneseForComparison,
} from '../src/features/listening/SentenceShadowingPanel.tsx';

test('tokenizeJapaneseForComparison strips punctuation and splits Japanese scripts', () => {
  const tokens = tokenizeJapaneseForComparison('今日はいい天気ですね。');
  assert.deepEqual(tokens, ['今日', 'はいい', '天気', 'ですね']);
});

test('compareJapaneseSentences identifies missing and differing tokens without inventing scores', () => {
  const exact = compareJapaneseSentences('今日はいい天気ですね。', '今日はいい天気ですね。');
  assert.deepEqual(exact.missingTokens, []);
  assert.deepEqual(exact.extraTokens, []);

  const diff = compareJapaneseSentences('今日はいい天気ですね。', '今日はいい天気です。');
  assert.deepEqual(diff.missingTokens, ['ですね']);
  assert.deepEqual(diff.extraTokens, ['です']);
});
