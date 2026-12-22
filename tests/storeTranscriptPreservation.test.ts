import assert from 'node:assert/strict';
import test from 'node:test';
import { preservePreviousTranscriptFields } from '../src/hooks/useNihongoStore.tsx';

const previous = {
  hiragana: 'きょうはがっこうへいきます。',
  burmese: 'ယခင်ဘာသာပြန်',
};

function incoming(overrides: Record<string, unknown> = {}) {
  return {
    id: 's001',
    japanese: '今日は学校へ行きます。',
    hiragana: '',
    burmese: '',
    startTime: 1,
    endTime: 2.5,
    ...overrides,
  };
}

test('empty incoming fields preserve previous Hiragana and Burmese without changing source data', () => {
  const items = [
    incoming(),
    incoming({ id: 's002', japanese: '明日も行きます。', startTime: 3, endTime: 4 }),
  ];
  const sourceSnapshot = items.map((item) => ({
    id: item.id,
    japanese: item.japanese,
    startTime: item.startTime,
    endTime: item.endTime,
  }));

  for (const item of items) preservePreviousTranscriptFields(item, previous);

  assert.ok(items.every((item) => item.hiragana === previous.hiragana));
  assert.ok(items.every((item) => item.burmese === previous.burmese));
  assert.deepEqual(items.map((item) => ({
    id: item.id,
    japanese: item.japanese,
    startTime: item.startTime,
    endTime: item.endTime,
  })), sourceSnapshot);
});

test('valid incoming translations are not replaced by previous values', () => {
  const item = incoming({
    hiragana: '新しい読み',
    burmese: 'အသစ်ဘာသာပြန်',
  });

  preservePreviousTranscriptFields(item, previous);

  assert.equal(item.hiragana, '新しい読み');
  assert.equal(item.burmese, 'အသစ်ဘာသာပြန်');
  assert.equal(item.japanese, '今日は学校へ行きます。');
  assert.equal(item.startTime, 1);
  assert.equal(item.endTime, 2.5);
});

test('partial recovery preserves successful cues and accepts missing translations', () => {
  const successfulPrevious = { hiragana: '既存の読み', burmese: 'ယခင်အောင်မြင်သောဘာသာပြန်' };
  const first = incoming();
  const second = incoming({
    id: 's002',
    japanese: '明日も行きます。',
    hiragana: 'あしたもいきます。',
    burmese: 'မနက်ဖြန်ဘာသာပြန်',
    startTime: 3,
    endTime: 4,
  });
  const items = [first, second];

  preservePreviousTranscriptFields(first, successfulPrevious);
  preservePreviousTranscriptFields(second, successfulPrevious);

  assert.equal(first.burmese, successfulPrevious.burmese);
  assert.equal(first.hiragana, successfulPrevious.hiragana);
  assert.equal(second.burmese, 'မနက်ဖြန်ဘာသာပြန်');
  assert.equal(second.hiragana, 'あしたもいきます。');
  assert.deepEqual(items.map((item) => item.id), ['s001', 's002']);
  assert.deepEqual(items.map((item) => item.japanese), ['今日は学校へ行きます。', '明日も行きます。']);
  assert.deepEqual(items.map((item) => [item.startTime, item.endTime]), [[1, 2.5], [3, 4]]);
});

test('whitespace-only fields are treated as missing and absent previous data is safe', () => {
  const item = incoming({ hiragana: '  ', burmese: '\n' });
  preservePreviousTranscriptFields(item, previous);
  assert.equal(item.hiragana, previous.hiragana);
  assert.equal(item.burmese, previous.burmese);

  const withoutPrevious = incoming({ hiragana: ' incoming ', burmese: ' incoming' });
  preservePreviousTranscriptFields(withoutPrevious, undefined);
  assert.equal(withoutPrevious.hiragana, ' incoming ');
  assert.equal(withoutPrevious.burmese, ' incoming');
});
