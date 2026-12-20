import assert from 'node:assert/strict';
import {
  createEmptySubtitleCue,
  exportEditableSubtitlePreview,
  parseEditableSubtitlePreview,
  serializeEditableSubtitlePreview,
  validateSubtitlePreview,
} from '../src/utils/subtitlePreview';
import { parseTranscriptImportFile } from '../src/utils/subtitleParser';

const japanese = '今日は学校へ行きます。';
const hiragana = 'きょうはがっこうへいきます。';

function validJapaneseCue() {
  return {
    id: 's001', sourceText: japanese, japanese, english: '', hiragana, burmese: '',
    startTime: '1', endTime: '2.5',
  };
}

{
  const source = `1\n00:00:01,000 --> 00:00:02,500\n${japanese}\n`;
  const parsed = parseEditableSubtitlePreview(source, 'lesson.srt', 'ja');
  assert.equal(parsed.cues.length, 1);
  assert.equal(parsed.cues[0].japanese, japanese);
  assert.equal(parsed.cues[0].startTime, '1');
  assert.deepEqual(validateSubtitlePreview(parsed.cues, 'ja'), []);

  const srt = exportEditableSubtitlePreview(parsed.cues, 'ja', 'srt');
  assert.match(srt, /00:00:01,000 --> 00:00:02,500/);
  assert.match(srt, new RegExp(japanese));
  const vtt = exportEditableSubtitlePreview(parsed.cues, 'ja', 'vtt');
  assert.ok(vtt.startsWith('WEBVTT\n'));
  assert.match(vtt, /00:00:01\.000 --> 00:00:02\.500/);
  assert.match(vtt, new RegExp(japanese));
  const shortCue = { ...parsed.cues[0], endTime: '1.05' };
  assert.match(exportEditableSubtitlePreview([shortCue], 'ja', 'srt'), /00:00:01,000 --> 00:00:01,050/);

  const edited = { ...parsed.cues[0], japanese: '明日も行きます。', hiragana, startTime: '1.25', endTime: '3', burmese: 'မနက်ဖြန်' };
  const roundTrip = parseTranscriptImportFile(serializeEditableSubtitlePreview([edited], 'ja', 'srt'), 'edited.srt').items[0];
  assert.equal(roundTrip.japanese, edited.japanese);
  assert.equal(roundTrip.hiragana, hiragana);
  assert.equal(roundTrip.burmese, edited.burmese);
  assert.equal(roundTrip.startTime, 1.25);
  assert.equal(roundTrip.endTime, 3);
  console.log('PASS: Editable Japanese cue SRT/VTT export and Unicode/timestamp round-trip');
}

{
  const englishPreview = parseEditableSubtitlePreview(
    '1\n00:00:02,000 --> 00:00:03,000\nGood morning.\n', 'english.srt', 'en',
  );
  assert.equal(englishPreview.cues[0].japanese, '');
  assert.equal(englishPreview.cues[0].english, 'Good morning.');
  const output = serializeEditableSubtitlePreview(englishPreview.cues, 'en', 'vtt');
  const roundTrip = parseTranscriptImportFile(output, 'english.vtt').items[0];
  assert.equal(roundTrip.japanese, '');
  assert.equal(roundTrip.english, 'Good morning.');
  console.log('PASS: English subtitle text stays in the English transcript field');
}

{
  const cue = validJapaneseCue();
  const errors = validateSubtitlePreview([
    { ...cue, startTime: '-1' },
    { ...cue, id: 's002', startTime: '4', endTime: '3', japanese: '' },
    { ...cue, id: 's003', startTime: '0.5', endTime: '1' },
  ], 'ja');
  assert.ok(errors.some((error) => error.message.includes('non-negative')));
  assert.ok(errors.some((error) => error.message.includes('later than start')));
  assert.ok(errors.some((error) => error.message.includes('cannot be empty')));
  assert.ok(errors.some((error) => error.message.includes('chronological order')));
  assert.ok(validateSubtitlePreview([cue], 'ja', 1).some((error) => error.message.includes('invalid or unreadable')));
  console.log('PASS: Negative, reversed, empty, malformed, and out-of-order cues are rejected');
}

{
  const cue = {
    ...validJapaneseCue(),
    japanese: '一行目。\n二行目。',
    burmese: 'ပထမကြောင်း\nဒုတိယကြောင်း',
  };
  const serialized = serializeEditableSubtitlePreview([cue], 'ja', 'srt');
  const roundTrip = parseTranscriptImportFile(serialized, 'multiline.srt').items[0];
  assert.equal(roundTrip.japanese, cue.japanese);
  assert.equal(roundTrip.burmese, cue.burmese);
  assert.equal(roundTrip.startTime, 1);
  assert.equal(roundTrip.endTime, 2.5);
  assert.equal(parseTranscriptImportFile(serialized, 'multiline.srt').items.length, 1);
  console.log('PASS: Multiline Japanese and Burmese stay in one timed cue through import serialization');
}

{
  const added = createEmptySubtitleCue('new-cue');
  assert.equal(added.startTime, '');
  assert.equal(added.endTime, '');
  assert.ok(validateSubtitlePreview([added], 'ja').length > 0);
  const edited = { ...added, startTime: '5', endTime: '6', japanese: '追加した文。' };
  assert.deepEqual(validateSubtitlePreview([edited], 'ja'), []);
  const afterDelete = [edited].filter((cue) => cue.id !== edited.id);
  assert.ok(validateSubtitlePreview(afterDelete, 'ja').some((error) => error.message.includes('at least one')));
  console.log('PASS: Added, edited, and deleted cue state validates predictably');
}
