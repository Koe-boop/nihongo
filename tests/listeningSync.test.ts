import assert from 'node:assert/strict';
import { TranscriptSentence } from '../src/types';
import { parseSubtitleContent, parseTranscriptImportFile } from '../src/utils/subtitleParser';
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

function run() {
  // 1. Unavailable timestamps must not produce active sync
  {
    const sentences = [makeSentence('s1', 0, 5), makeSentence('s2', 5, 10)];
    const res = findActiveSubtitleSentence(sentences, 3, false);
    assert.equal(res.hasTimedSubtitles, false);
    assert.equal(res.activeSentenceId, null);

    const untimed = [makeSentence('u1', null, null), makeSentence('u2', null, null)];
    const res2 = findActiveSubtitleSentence(untimed, 3, true);
    assert.equal(res2.hasTimedSubtitles, false);
    assert.equal(res2.activeSentenceId, null);
    console.log('PASS: Unavailable timestamps safely disable sync');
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

  console.log('All Listening Sync automated tests passed.');
}

run();
