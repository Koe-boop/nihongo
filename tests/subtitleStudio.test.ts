import assert from 'node:assert/strict';
import { convertJapaneseToHiragana } from '../src/services/japaneseMorphology';
import {
  assignUnmatchedBurmeseCue,
  createSubtitleSegment,
  decodeSubtitleBytes,
  exportSubtitleFormat,
  getExportFileName,
  insertUnmatchedBurmeseAsSegment,
  mergeAdjacentSubtitleSegments,
  mergeSubtitles,
  parseSubtitleDocument,
  reorderSubtitleSegment,
  SAMPLE_BURMESE_SRT,
  SAMPLE_JAPANESE_SRT,
  shiftAllSegmentTimestamps,
  splitSubtitleSegment,
} from '../src/utils/subtitleStudioEngine';

async function runTests() {
  let passed = 0;
  const test = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  };

  await test('UTF-8 & UTF-8 BOM decoding preserves Japanese and Burmese Unicode', () => {
    const sample = '今日は学校へ行きます。\nဒီနေ့ ကျောင်းကို သွားမယ်။';
    const rawUtf8 = new TextEncoder().encode(sample);
    const bomBytes = new Uint8Array(3 + rawUtf8.length);
    bomBytes.set([0xef, 0xbb, 0xbf], 0);
    bomBytes.set(rawUtf8, 3);

    const decoded = decodeSubtitleBytes(bomBytes);
    assert.equal(decoded.encodingInfo.hasBom, true);
    assert.equal(decoded.encodingInfo.encoding, 'UTF-8 (BOM)');
    assert.equal(decoded.text, sample);
  });

  await test('SRT & VTT parsing strips VTT headers, NOTE blocks, and ruby <rt> tags cleanly', () => {
    const jpParsed = parseSubtitleDocument(SAMPLE_JAPANESE_SRT, 'sample.srt');
    assert.equal(jpParsed.format, 'srt');
    assert.equal(jpParsed.cues.length, 4);
    assert.equal(jpParsed.cues[0].text, '今日は学校へ行きます。');

    const vttInput = `WEBVTT
Kind: captions

NOTE comment block should be skipped

00:00:01.000 --> 00:00:03.500 align:start
<ruby>今日<rt>きょう</rt></ruby>は<b>学校</b>へ
行きます。

00:00:04.000 --> 00:00:06.250
ဒီနေ့ ကျောင်းကို သွားမယ်။
`;
    const vttParsed = parseSubtitleDocument(vttInput, 'lesson.vtt');
    assert.equal(vttParsed.format, 'vtt');
    assert.equal(vttParsed.cues.length, 2);
    assert.equal(vttParsed.cues[0].text, '今日は学校へ行きます。');
    assert.equal(vttParsed.cues[1].text, 'ဒီနေ့ ကျောင်းကို သွားမယ်။');
  });

  await test('Offline Kuromoji word-level Hiragana conversion passes all 5 accuracy tests and Katakana/particle rules', async () => {
    const benchmarkCases: Array<[string, string]> = [
      ['今日は学校へ行きます。', 'きょうはがっこうへいきます。'],
      ['私は日本語を勉強しています。', 'わたしはにほんごをべんきょうしています。'],
      ['明日は友達と映画を見に行きます。', 'あしたはともだちとえいがをみにいきます。'],
      ['昨日、新しい本を買いました。', 'きのう、あたらしいほんをかいました。'],
      ['日本語の勉強は楽しいです。', 'にほんごのべんきょうはたのしいです。'],
    ];

    for (const [input, expected] of benchmarkCases) {
      const result = await convertJapaneseToHiragana(input);
      assert.equal(result.hiragana, expected);
      assert.ok(result.tokens.length >= 4);
    }

    const ex1Phonetic = await convertJapaneseToHiragana('今日は学校へ行きます。', {
      phoneticParticles: true,
    });
    assert.equal(ex1Phonetic.hiragana, 'きょうわがっこうえいきます。');

    const ex2Preserve = await convertJapaneseToHiragana('コーヒーを飲みます。', {
      preserveKatakana: true,
    });
    assert.equal(ex2Preserve.hiragana, 'コーヒーをのみます。');

    const ex2AllHira = await convertJapaneseToHiragana('コーヒーを飲みます。', {
      preserveKatakana: false,
    });
    assert.equal(ex2AllHira.hiragana, 'こーひーをのみます。');

    const ex3 = await convertJapaneseToHiragana('東京駅で日本語能力試験を受けます。');
    assert.equal(ex3.hiragana, 'とうきょうえきでにほんごのうりょくしけんをうけます。');
  });

  await test('Browser UMD kuromoji.js handles both raw .dat.gz and browser-auto-decompressed dictionary buffers', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const zlib = await import('node:zlib');

    const bundleCode = fs.readFileSync(
      path.resolve(process.cwd(), 'public/vendor/kuromoji.js'),
      'utf8'
    );

    const runWithPreGunzipped = (alreadyDecompressed: boolean) =>
      new Promise<string>((resolve, reject) => {
        class MockXHR {
          url = '';
          status = 200;
          statusText = 'OK';
          responseType = '';
          response: ArrayBuffer | null = null;
          onload: (() => void) | null = null;
          onerror: ((err: unknown) => void) | null = null;

          open(_method: string, url: string) {
            this.url = url;
          }

          send() {
            const fileName = path.basename(this.url);
            const fullPath = path.resolve(process.cwd(), 'public/kuromoji-dict', fileName);
            const raw = fs.readFileSync(fullPath);
            const payload = alreadyDecompressed ? zlib.gunzipSync(raw) : raw;
            this.response = payload.buffer.slice(
              payload.byteOffset,
              payload.byteOffset + payload.byteLength
            );
            setImmediate(() => this.onload?.());
          }
        }

        const sandbox: Record<string, unknown> = {
          window: {},
          XMLHttpRequest: MockXHR,
          Uint8Array,
          Int32Array,
          Uint32Array,
          Int16Array,
          ArrayBuffer,
          Error,
          console,
          setTimeout,
          clearTimeout,
        };
        sandbox.window = sandbox;
        vm.runInNewContext(bundleCode, sandbox);

        const kuromojiGlobal = sandbox.kuromoji as {
          builder: (opts: { dicPath: string }) => {
            build: (
              cb: (
                err: Error | null,
                tokenizer: { tokenize: (txt: string) => Array<{ surface_form: string; reading?: string }> }
              ) => void
            ) => void;
          };
        };

        kuromojiGlobal.builder({ dicPath: '/kuromoji-dict' }).build((err, tokenizer) => {
          if (err || !tokenizer) {
            reject(err ?? new Error('Failed to build browser tokenizer'));
            return;
          }
          const tokens = tokenizer.tokenize('今日は学校へ行きます。');
          resolve(tokens.map((t) => t.reading || t.surface_form).join(''));
        });
      });

    const fromRawGz = await runWithPreGunzipped(false);
    const fromBrowserAutoGunzipped = await runWithPreGunzipped(true);
    assert.equal(fromRawGz, 'キョウハガッコウヘイキマス。');
    assert.equal(fromBrowserAutoGunzipped, 'キョウハガッコウヘイキマス。');
  });

  await test('Smart Subtitle Merger merges overlapping multi-cue Burmese spans and preserves unmatched cues', () => {
    const jp = parseSubtitleDocument(SAMPLE_JAPANESE_SRT, 'jp.srt').cues;
    const mm = parseSubtitleDocument(SAMPLE_BURMESE_SRT, 'mm.srt').cues;

    const merged = mergeSubtitles(jp, mm, { toleranceSeconds: 0.45 });
    assert.equal(merged.segments.length, 4);
    assert.equal(merged.stats.matchedCount, 4);
    // Cue #2 (4.5s - 8.1s) combines two Burmese cues cleanly
    assert.equal(merged.segments[1].burmese, 'မနက်စာ စားပြီး ကော်ဖီ သောက်ခဲ့တယ်။');
    // Unmatched Burmese Cue #6 (17.2s - 19.8s) is NOT silently discarded
    assert.equal(merged.unmatchedBurmese.length, 1);
    assert.equal(merged.unmatchedBurmese[0].text, 'အားလုံးပဲ အတူတူ ကြိုးစားကြရအောင်။');

    // Manual alignment: insert unmatched Burmese as new timeline segment
    const inserted = insertUnmatchedBurmeseAsSegment(
      merged.segments,
      merged.unmatchedBurmese,
      merged.unmatchedBurmese[0].id
    );
    assert.equal(inserted.segments.length, 5);
    assert.equal(inserted.unmatchedBurmese.length, 0);
    assert.equal(inserted.segments[4].burmese, 'အားလုံးပဲ အတူတူ ကြိုးစားကြရအောင်။');

    // Manual alignment: attach unmatched cue to existing segment
    const attached = assignUnmatchedBurmeseCue(
      merged.segments,
      merged.unmatchedBurmese,
      merged.unmatchedBurmese[0].id,
      merged.segments[3].id,
      'append'
    );
    assert.equal(attached.unmatchedBurmese.length, 0);
    assert.ok(attached.segments[3].burmese.includes('အားလုံးပဲ အတူတူ ကြိုးစားကြရအောင်။'));
  });

  await test('Smart Subtitle Merger supports Japanese-only and Burmese-only imports', () => {
    const jp = parseSubtitleDocument(SAMPLE_JAPANESE_SRT, 'jp.srt').cues;
    const mm = parseSubtitleDocument(SAMPLE_BURMESE_SRT, 'mm.srt').cues;

    const jpOnly = mergeSubtitles(jp, []);
    assert.equal(jpOnly.segments.length, 4);
    assert.equal(jpOnly.stats.unmatchedJapaneseCount, 4);

    const mmOnly = mergeSubtitles([], mm);
    assert.equal(mmOnly.segments.length, 6);
    assert.equal(mmOnly.stats.unmatchedBurmeseCount, 6);
  });

  await test('Timeline editor helpers split, merge, reorder, add, and shift timestamps accurately', () => {
    const seg1 = {
      ...createSubtitleSegment(),
      startTime: 1,
      endTime: 5,
      japanese: '今日は学校へ行きます。明日は休みです。',
      hiragana: 'きょうはがっこうへいきます。あしたはやすみです。',
      burmese: 'ဒီနေ့ ကျောင်းကို သွားမယ်။ မနက်ဖြန် နားရက်ပါ။',
    };
    const split = splitSubtitleSegment([seg1], seg1.id);
    assert.equal(split.length, 2);
    assert.equal(split[0].endTime, 3);
    assert.equal(split[1].startTime, 3);
    assert.equal(split[0].japanese, '今日は学校へ行きます。');
    assert.equal(split[1].japanese, '明日は休みです。');

    const reordered = reorderSubtitleSegment(split, split[1].id, 'up');
    assert.equal(reordered[0].japanese, '明日は休みです。');

    const mergedBack = mergeAdjacentSubtitleSegments(split, split[0].id);
    assert.equal(mergedBack.length, 1);
    assert.equal(mergedBack[0].startTime, 1);
    assert.equal(mergedBack[0].endTime, 5);

    const shifted = shiftAllSegmentTimestamps(mergedBack, 1.5);
    assert.equal(shifted[0].startTime, 2.5);
    assert.equal(shifted[0].endTime, 6.5);
  });

  await test('All 7 SRT and VTT exports produce valid timestamps and UTF-8 Japanese/Hiragana/Burmese layers', async () => {
    const hira = await convertJapaneseToHiragana('今日は学校へ行きます。');
    const segments = [
      {
        ...createSubtitleSegment(),
        startTime: 1,
        endTime: 4.2,
        japanese: '今日は学校へ行きます。',
        hiragana: hira.hiragana,
        burmese: 'ဒီနေ့ ကျောင်းကို သွားမယ်။',
      },
    ];

    const jpSrt = exportSubtitleFormat(segments, 'japanese.srt');
    assert.equal(getExportFileName('japanese.srt'), 'Japanese.srt');
    assert.ok(jpSrt.includes('00:00:01,000 --> 00:00:04,200'));
    assert.ok(jpSrt.includes('今日は学校へ行きます。'));

    const hiraSrt = exportSubtitleFormat(segments, 'hiragana.srt');
    assert.equal(getExportFileName('hiragana.srt'), 'Hiragana.srt');
    assert.ok(hiraSrt.includes('きょうはがっこうへいきます。'));

    const mmSrt = exportSubtitleFormat(segments, 'burmese.srt');
    assert.equal(getExportFileName('burmese.srt'), 'Burmese.srt');
    assert.ok(mmSrt.includes('ဒီနေ့ ကျောင်းကို သွားမယ်။'));

    const biSrt = exportSubtitleFormat(segments, 'bilingual.srt');
    assert.equal(getExportFileName('bilingual.srt'), 'Bilingual.srt');
    assert.ok(biSrt.includes('今日は学校へ行きます。\nဒီနေ့ ကျောင်းကို သွားမယ်။'));

    const triSrt = exportSubtitleFormat(segments, 'trilingual.srt');
    assert.equal(getExportFileName('trilingual.srt'), 'Trilingual.srt');
    assert.ok(
      triSrt.includes(
        '今日は学校へ行きます。\nきょうはがっこうへいきます。\nဒီနေ့ ကျောင်းကို သွားမယ်။'
      )
    );

    const biVtt = exportSubtitleFormat(segments, 'japanese-burmese.vtt');
    assert.equal(getExportFileName('japanese-burmese.vtt'), 'Japanese-Burmese.vtt');
    assert.ok(biVtt.startsWith('WEBVTT\n\n'));
    assert.ok(biVtt.includes('00:00:01.000 --> 00:00:04.200'));

    const triVtt = exportSubtitleFormat(segments, 'japanese-hiragana-burmese.vtt');
    assert.equal(
      getExportFileName('japanese-hiragana-burmese.vtt'),
      'Japanese-Hiragana-Burmese.vtt'
    );
    assert.ok(
      triVtt.includes(
        'WEBVTT\n\n00:00:01.000 --> 00:00:04.200\n今日は学校へ行きます。\nきょうはがっこうへいきます。\nဒီနေ့ ကျောင်းကို သွားမယ်။'
      )
    );
  });

  console.log(`\nAll ${passed} Subtitle Studio automated tests passed.`);
}

runTests().catch((err) => {
  console.error('Subtitle Studio test suite failed:', err);
  process.exit(1);
});
