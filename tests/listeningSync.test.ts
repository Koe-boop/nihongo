import assert from 'node:assert/strict';
import { TranscriptSentence } from '../src/types';
import { formatTranscriptTimeRange, parseSubtitleContent, parseTranscriptImportFile, serializeTranscriptForEditing } from '../src/utils/subtitleParser';
import { addMissingTranscriptHiragana } from '../src/services/transcriptHiragana';
import {
  computeCenteredScrollTop,
  findActiveSubtitleSentence,
  getDistanceFromContainerCenter,
} from '../src/utils/subtitleSync';

function makeSentence(
  id: string,
  startTime: number | null,
  endTime: number | null,
  text = 'テスト'
): TranscriptSentence {
  return {
    id,
    sentenceId: id,
    transcriptId: 'tr_test',
    index: 0,
    startTime,
    endTime,
    timestampsAvailable: startTime !== null && endTime !== null,
    japanese: text,
    hiragana: 'てすと',
    romaji: 'tesuto',
    burmese: 'စမ်းသပ်ချက်',
  };
}

async function run() {
  // 1. Unavailable timestamps must not produce active sync
  {
    const sentences = [makeSentence('s1', 0, 5), makeSentence('s2', 5, 10)];
    const res = findActiveSubtitleSentence(sentences, 3, false);
    assert.equal(res.hasTimedSubtitles, true);
    assert.equal(res.activeSentenceId, 's1');

    const untimed = [makeSentence('u1', null, null), makeSentence('u2', null, null)];
    const res2 = findActiveSubtitleSentence(untimed, 3, true);
    assert.equal(res2.hasTimedSubtitles, false);
    assert.equal(res2.activeSentenceId, null);
    console.log('PASS: Valid row timestamps remain syncable; untimed rows do not sync');
  }

  // 6. Multilingual cue import keeps one cue, timing and each language field separate.
  {
    const japanese = '\u4eca\u65e5\u306f\u52c9\u5f37\u3057\u307e\u3059\u3002';
    const hiragana = '\u304d\u3087\u3046\u306f\u3079\u3093\u304d\u3087\u3046\u3057\u307e\u3059\u3002';
    const burmese = '\u1012\u102e\u1014\u1031\u1037 \u1002\u102f\u1015\u103a\u1005\u102c';
    const cue = `${japanese}\n${hiragana}\n${burmese}`;
    const srt = parseTranscriptImportFile(`1\n00:00:02,120 --> 00:00:04,040\n${cue}\n`, 'lesson.srt');
    assert.equal(srt.items.length, 1, 'one multiline cue stays one item');
    assert.equal(srt.items[0].text, cue, 'cue line breaks stay intact in parser output');
    assert.equal(srt.items[0].startTime, 2.12);
    assert.equal(srt.items[0].endTime, 4.04);
    assert.equal(srt.items[0].japanese, japanese);
    assert.equal(srt.items[0].hiragana, hiragana);
    assert.equal(srt.items[0].burmese, burmese);

    const timestampedTxt = parseTranscriptImportFile(`00:00:02,120 --> 00:00:04,040\n${cue}\n`, 'pasted.txt');
    assert.equal(timestampedTxt.items.length, 1);
    assert.equal(timestampedTxt.items[0].startTime, 2.12);
    assert.equal(timestampedTxt.items[0].burmese, burmese);

    const vtt = parseTranscriptImportFile(`WEBVTT\n\n00:00:02.120 --> 00:00:04.040\n${cue}\n`, 'lesson.vtt');
    assert.equal(vtt.format, 'vtt');
    assert.equal(vtt.items.length, 1);
    assert.equal(vtt.items[0].hiragana, hiragana);
    assert.equal(vtt.items[0].endTime, 4.04);
    console.log('PASS: SRT, VTT, timestamped TXT and multiline multilingual cues preserve one timed segment');
  }

  // 7. Edit/save serialization round-trips all three fields and does not fabricate missing times.
  {
    const original = [
      { startTime: 2.12, endTime: 4.04, japanese: '\u4eca\u65e5\u306f', hiragana: '\u304d\u3087\u3046\u306f', burmese: '\u1019\u103c\u1014\u103a\u1019\u102c' },
      { startTime: null, endTime: null, japanese: '\u7121\u6642\u523b', hiragana: '', burmese: '' },
    ];
    const edited = serializeTranscriptForEditing(original);
    const parsed = parseTranscriptImportFile(edited, 'manual.txt');
    assert.equal(parsed.items.length, 2);
    assert.equal(parsed.items[0].startTime, 2.12);
    assert.equal(parsed.items[0].endTime, 4.04);
    assert.equal(parsed.items[0].japanese, original[0].japanese);
    assert.equal(parsed.items[0].hiragana, original[0].hiragana);
    assert.equal(parsed.items[0].burmese, original[0].burmese);
    assert.equal(parsed.items[1].timestampsAvailable, false);
    assert.equal(parsed.items[1].startTime, null);
    assert.equal(formatTranscriptTimeRange(2.12, 4.04), '00:00:02,120 → 00:00:04,040');
    console.log('PASS: Transcript edit round-trip and timestamp display preserve stored values');
  }

  // 8. Legacy rows with valid per-segment timing remain syncable despite stale aggregate flags.
  {
    const legacy = [makeSentence('legacy', 12, 14)];
    assert.equal(findActiveSubtitleSentence(legacy, 13, false).activeSentenceId, 'legacy');
    const incomplete = [makeSentence('incomplete', 12, null)];
    assert.equal(findActiveSubtitleSentence(incomplete, 13, false).hasTimedSubtitles, false);
    console.log('PASS: Legacy per-segment timestamps sync; incomplete timestamps are not fabricated');
  }

  // 9. A large transcript remains correct without requiring per-update sort/filter behavior.
  {
    const large = Array.from({ length: 20000 }, (_, index) =>
      makeSentence(`large_${index}`, index * 2, index * 2 + 1)
    );
    assert.equal(findActiveSubtitleSentence(large, 19999, true).activeSentenceId, 'large_9999');
    assert.equal(findActiveSubtitleSentence(large, 20001, true).activeSentenceId, 'large_10000');
    console.log('PASS: 20,000-row transcript synchronization preserves seeking and gap behavior');
  }

  // 2. Standard SRT & VTT cue playback + forward/backward seek
  {
    const srt = `1
00:00:02,000 --> 00:00:05,000
今日は学校へ行きます。

2
00:00:06,500 --> 00:00:10,000
私は日本語を勉強しています。

3
00:00:12,000 --> 00:00:16,000
日本語の勉強は楽しいです。`;

    const cues = parseSubtitleContent(srt);
    const sentences = cues.map((c, idx) => ({
      ...makeSentence(`srt_${idx + 1}`, c.startTime, c.endTime, c.text),
      index: idx,
    }));

    // Before first cue
    assert.equal(findActiveSubtitleSentence(sentences, 0.5, true).activeSentenceId, null);
    // Inside cue 1
    assert.equal(findActiveSubtitleSentence(sentences, 3.2, true).activeSentenceId, 'srt_1');
    // Gap between cue 1 and cue 2 retains cue 1
    assert.equal(findActiveSubtitleSentence(sentences, 5.5, true).activeSentenceId, 'srt_1');
    // Forward seek to cue 3
    assert.equal(findActiveSubtitleSentence(sentences, 13.0, true).activeSentenceId, 'srt_3');
    // Backward seek to cue 2
    assert.equal(findActiveSubtitleSentence(sentences, 7.0, true).activeSentenceId, 'srt_2');
    // Backward seek before start
    assert.equal(findActiveSubtitleSentence(sentences, 1.0, true).activeSentenceId, null);

    const vtt = `WEBVTT

00:00:01.000 --> 00:00:04.000
明日は友達と映画を見に行きます。

00:00:04.500 --> 00:00:08.000
昨日、新しい本を買いました。`;
    const vttCues = parseSubtitleContent(vtt);
    const vttSentences = vttCues.map((c, idx) => ({
      ...makeSentence(`vtt_${idx + 1}`, c.startTime, c.endTime, c.text),
      index: idx,
    }));
    assert.equal(findActiveSubtitleSentence(vttSentences, 2.0, true).activeSentenceId, 'vtt_1');
    assert.equal(findActiveSubtitleSentence(vttSentences, 6.0, true).activeSentenceId, 'vtt_2');

    console.log('PASS: SRT & VTT cue synchronization handles playback and forward/backward seeks');
  }

  // 3. Overlapping timestamps pick most specific / latest-starting cue safely
  {
    const overlapping = [
      makeSentence('outer', 5, 14, 'ずっと話しています'),
      makeSentence('inner', 8, 10, 'はい、そうですね'),
    ];
    assert.equal(findActiveSubtitleSentence(overlapping, 6.0, true).activeSentenceId, 'outer');
    assert.equal(findActiveSubtitleSentence(overlapping, 9.0, true).activeSentenceId, 'inner');
    assert.equal(findActiveSubtitleSentence(overlapping, 11.5, true).activeSentenceId, 'outer');
    console.log('PASS: Overlapping subtitle timestamps resolve deterministically');
  }

  // 4. Container centering math keeps active sentence centered and clamped
  {
    const centered = computeCenteredScrollTop({
      containerScrollTop: 100,
      containerClientHeight: 400,
      containerScrollHeight: 2000,
      containerRectTop: 300,
      elementRectTop: 660, // 360px below container top -> offsetTop = 460
      elementHeight: 80, // center at 460 + 40 = 500 -> target = 500 - 200 = 300
    });
    assert.equal(centered, 300);

    // Clamps cleanly at top and bottom bounds
    const topClamped = computeCenteredScrollTop({
      containerScrollTop: 0,
      containerClientHeight: 400,
      containerScrollHeight: 2000,
      containerRectTop: 300,
      elementRectTop: 310,
      elementHeight: 60,
    });
    assert.equal(topClamped, 0);

    const bottomClamped = computeCenteredScrollTop({
      containerScrollTop: 1500,
      containerClientHeight: 400,
      containerScrollHeight: 2000,
      containerRectTop: 300,
      elementRectTop: 720,
      elementHeight: 80,
    });
    assert.equal(bottomClamped, 1600);

    const dist = getDistanceFromContainerCenter({
      containerClientHeight: 400,
      containerRectTop: 300,
      elementRectTop: 460,
      elementHeight: 80,
    });
    assert.equal(dist, 0);

    console.log('PASS: Container-relative scroll centering math is accurate and bounded');
  }

  // 5. Transcript import supports SRT/VTT (timed) and TXT (untimed, never fabricated)
  {
    const srtRes = parseTranscriptImportFile(
      `1\n00:00:01,000 --> 00:00:04,500\n今日は学校へ行きます。\n`,
      'lesson.srt'
    );
    assert.equal(srtRes.format, 'srt');
    assert.equal(srtRes.items.length, 1);
    assert.equal(srtRes.items[0].timestampsAvailable, true);
    assert.equal(srtRes.items[0].startTime, 1);
    assert.equal(srtRes.items[0].endTime, 4.5);

    const vttRes = parseTranscriptImportFile(
      `WEBVTT\n\n00:00:02.000 --> 00:00:05.000\n日本語を勉強しています。\n`,
      'lesson.vtt'
    );
    assert.equal(vttRes.format, 'vtt');
    assert.equal(vttRes.items.length, 1);
    assert.equal(vttRes.items[0].timestampsAvailable, true);
    assert.equal(vttRes.items[0].startTime, 2);
    assert.equal(vttRes.items[0].endTime, 5);

    const txtRes = parseTranscriptImportFile(
      `今日は学校へ行きます。\n\n明日は友達と映画を見に行きます。\n`,
      'script.txt'
    );
    assert.equal(txtRes.format, 'txt');
    assert.equal(txtRes.items.length, 2);
    assert.equal(txtRes.items[0].timestampsAvailable, false);
    assert.equal(txtRes.items[0].startTime, null);
    assert.equal(txtRes.items[0].endTime, null);
    assert.equal(txtRes.items[1].text, '明日は友達と映画を見に行きます。');
    assert.equal(txtRes.items[1].startTime, null);

    console.log('PASS: SRT, VTT, and untimed TXT transcript imports preserve Japanese text and never fabricate timestamps');
  }

  // 10. Imported Japanese receives local Hiragana without changing cue identity, text, or timing.
  {
    const firstJapanese = '\u4eca\u65e5\u306f\u5b66\u6821\u3078\u884c\u304d\u307e\u3059\u3002';
    const mixedJapanese = '\u30b3\u30fc\u30d2\u30fc\u3092\u98f2\u307f\u307e\u3059\uff01';
    const source = parseTranscriptImportFile(
      `1\n00:00:01,000 --> 00:00:02,500\n${firstJapanese}\n\n2\n00:00:03,000 --> 00:00:04,000\n${mixedJapanese}\n`,
      'two-cues.srt'
    ).items;
    const result = await addMissingTranscriptHiragana(source);
    assert.equal(result.items.length, 2);
    assert.equal(result.items[0].japanese, firstJapanese, 'original Japanese stays exact');
    assert.equal(result.items[0].hiragana, '\u304d\u3087\u3046\u306f\u304c\u3063\u3053\u3046\u3078\u3044\u304d\u307e\u3059\u3002');
    assert.equal(result.items[1].hiragana, '\u3053\u30fc\u3072\u30fc\u3092\u306e\u307f\u307e\u3059\uff01');
    assert.equal(result.items[0].id, source[0].id, 'cue identity stays intact');
    assert.equal(result.items[0].startTime, 1);
    assert.equal(result.items[0].endTime, 2.5);
    assert.equal(result.items[1].startTime, 3);
    assert.equal(result.items[1].endTime, 4);
    assert.equal(result.items[0].burmese, '');
    console.log('PASS: Local Hiragana conversion preserves Japanese, punctuation, cue identity, and timestamps');
  }

  // 11. Existing manual readings survive enrichment, empty text stays empty, and stored fields round-trip.
  {
    const japanese = '\u6df7\u3058\u308a\u6587\u3067\u3059\u3002';
    const manualItem = {
      id: 'manual-cue', startTime: 7, endTime: 8, timestampsAvailable: true,
      text: japanese, japanese, hiragana: '\u624b\u52d5\u8aad\u307f', burmese: '',
    };
    const emptyItem = {
      id: 'empty', startTime: null, endTime: null, timestampsAvailable: false,
      text: '', japanese: '', hiragana: '', burmese: '',
    };
    const preserved = await addMissingTranscriptHiragana([manualItem, emptyItem]);
    assert.equal(preserved.items[0].japanese, japanese);
    assert.equal(preserved.items[0].hiragana, manualItem.hiragana, 'manually edited Hiragana is not overwritten');
    assert.equal(preserved.items[1].hiragana, '', 'empty text gets no placeholder reading');

    const serialized = serializeTranscriptForEditing([{
      startTime: manualItem.startTime,
      endTime: manualItem.endTime,
      japanese: manualItem.japanese,
      hiragana: manualItem.hiragana,
      burmese: manualItem.burmese,
    }]);
    const reloaded = parseTranscriptImportFile(serialized, 'manual.txt').items[0];
    assert.equal(reloaded.japanese, manualItem.japanese);
    assert.equal(reloaded.hiragana, manualItem.hiragana);
    assert.equal(reloaded.startTime, manualItem.startTime);
    assert.equal(reloaded.endTime, manualItem.endTime);
    console.log('PASS: Empty input, manual Hiragana, and saved transcript field round-trip');
  }

  console.log('All Listening Sync automated tests passed.');
}

void run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
