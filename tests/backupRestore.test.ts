import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  ALL_STORE_NAMES,
  BACKUP_DB_NAME,
  BACKUP_DB_VERSION,
  BACKUP_FORMAT_ID,
  BACKUP_VERSION,
  buildFullBackupFromSnapshot,
  computeSafeMergePlan,
  decodeBase64ToUint8Array,
  encodeUint8ArrayToBase64Chunks,
  formatBackupFileName,
  formatSafetyBackupFileName,
  IncrementalSha256,
  inspectAndValidateBackup,
  sha256HexBytes,
  sha256HexString,
  StoreRecordMap,
  verifyRestoredSnapshotIntegrity,
} from '../src/database/backupEngine';
import { createDefaultProgress, DEFAULT_USER_SETTINGS } from '../src/database/seed';

function makeEmptySnapshot(): StoreRecordMap {
  return {
    userSettings: [],
    learningMaterials: [],
    audioFiles: [],
    transcripts: [],
    transcriptSentences: [],
    vocabulary: [],
    practiceSessions: [],
    shadowingSessions: [],
    speakingRecordings: [],
    learningProgress: [],
    conversationHistory: [],
    subtitleProjects: [],
  };
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const ab = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(ab).set(bytes);
  return ab;
}

function makeRichSnapshot(audioBytes: Uint8Array, recordingBytes: Uint8Array): StoreRecordMap {
  const matId = 'mat_test_1';
  const trId = 'tr_test_1';
  const audioId = 'audio_test_1';

  const audioFile =
    typeof File !== 'undefined'
      ? new File([toArrayBuffer(audioBytes)], 'tokyo-lecture.webm', {
          type: 'audio/webm',
          lastModified: 1730000000000,
        })
      : new Blob([toArrayBuffer(audioBytes)], { type: 'audio/webm' });

  const speakingBlob = new Blob([toArrayBuffer(recordingBytes)], { type: 'audio/ogg;codecs=opus' });

  return {
    userSettings: [
      {
        ...DEFAULT_USER_SETTINGS,
        learnerName: 'Min Thu',
        theme: 'dark',
        updatedAt: '2026-12-13T08:00:00.000Z',
      },
    ],
    learningMaterials: [
      {
        id: matId,
        title: '東京モーニング講義',
        sourceType: 'audio-file',
        sourceLabel: 'Audio · tokyo-lecture.webm',
        audioFileId: audioId,
        transcriptId: trId,
        transcriptStatus: 'completed',
        fileName: 'tokyo-lecture.webm',
        fileSizeBytes: audioBytes.byteLength,
        durationSeconds: 45,
        level: 'N4',
        isSample: false,
        lastPlayedPosition: 12.4,
        createdAt: '2026-12-13T07:00:00.000Z',
        lastAccessedAt: '2026-12-13T08:00:00.000Z',
      },
    ],
    audioFiles: [
      {
        id: audioId,
        materialId: matId,
        fileName: 'tokyo-lecture.webm',
        mimeType: 'audio/webm',
        sizeBytes: audioBytes.byteLength,
        durationSeconds: 45,
        blob: audioFile,
        createdAt: '2026-12-13T07:00:00.000Z',
      },
    ],
    transcripts: [
      {
        id: trId,
        materialId: matId,
        language: 'ja',
        timestampsAvailable: true,
        isSample: false,
        createdAt: '2026-12-13T07:05:00.000Z',
        sentences: [
          {
            id: `${trId}_s001`,
            sentenceId: 's001',
            transcriptId: trId,
            index: 0,
            startTime: 0,
            endTime: 5.5,
            timestampsAvailable: true,
            japanese: '今日は駅の前で待ち合わせましょう。',
            hiragana: 'きょうはえきのまえでまちあわせましょう。',
            romaji: 'Kyou wa eki no mae de machiawasemashou.',
            burmese: 'ဒီနေ့ ဘူတာရှေ့မှာ ချိန်းတွေ့ကြရအောင်။',
            confidence: 0.96,
          },
        ],
      },
    ],
    transcriptSentences: [
      {
        id: `${trId}_s001`,
        sentenceId: 's001',
        transcriptId: trId,
        index: 0,
        startTime: 0,
        endTime: 5.5,
        timestampsAvailable: true,
        japanese: '今日は駅の前で待ち合わせましょう。',
        hiragana: 'きょうはえきのまえでまちあわせましょう。',
        romaji: 'Kyou wa eki no mae de machiawasemashou.',
        burmese: 'ဒီနေ့ ဘူတာရှေ့မှာ ချိန်းတွေ့ကြရအောင်။',
        confidence: 0.96,
      },
    ],
    vocabulary: [
      {
        id: 'vocab_1',
        word: '待ち合わせ',
        hiragana: 'まちあわせ',
        kanji: '待ち合わせ',
        romaji: 'machiawase',
        burmeseMeaning: 'ချိန်းတွေ့ခြင်း',
        exampleSentence: '駅の前で待ち合わせします。',
        exampleTranslation: 'ဘူတာရှေ့မှာ ချိန်းတွေ့ပါမယ်။',
        jlptLevel: 'N4',
        tags: ['daily', 'station'],
        sourceMaterialId: matId,
        learned: true,
        reviewCount: 3,
        isSample: false,
        dateAdded: '2026-12-13',
      },
    ],
    practiceSessions: [
      {
        id: 'sess_1',
        type: 'speaking',
        materialId: matId,
        durationSeconds: 30,
        itemsCompleted: 2,
        date: '2026-12-13',
        createdAt: '2026-12-13T07:30:00.000Z',
      },
    ],
    shadowingSessions: [
      {
        id: 'shad_1',
        materialId: matId,
        practiceMode: 'listen-repeat',
        sentencesPracticed: 4,
        durationSeconds: 40,
        lastSentenceIndex: 3,
        createdAt: '2026-12-13T07:45:00.000Z',
      },
    ],
    speakingRecordings: [
      {
        id: 'rec_1',
        sentenceId: `${trId}_s001`,
        materialId: matId,
        targetJapanese: '今日は駅の前で待ち合わせましょう。',
        recognizedTranscript: '今日は駅の前で待ち合わせましょう',
        durationSeconds: 4.2,
        mimeType: 'audio/ogg;codecs=opus',
        blob: speakingBlob,
        mode: 'shadowing',
        createdAt: '2026-12-13T07:50:00.000Z',
      },
    ],
    learningProgress: [
      {
        ...createDefaultProgress(),
        totalListeningSeconds: 420,
        speakingPracticeCount: 5,
        streakDays: 3,
      },
    ],
    conversationHistory: [
      {
        id: 'kaiwa_1',
        mode: 'Convenience Store',
        level: 'Beginner',
        updatedAt: '2026-12-13T07:55:00.000Z',
        messages: [
          {
            id: 'msg_1',
            role: 'assistant',
            japanese: 'いらっしゃいませ。温めますか。',
            hiragana: 'いらっしゃいませ。あたためますか。',
            romaji: 'Irasshaimase. Atatamemasu ka.',
            burmese: 'ကြိုဆိုပါတယ်။ နွှေးပေးရမလားခင်ဗျာ။',
            createdAt: '2026-12-13T07:55:00.000Z',
          },
        ],
      },
    ],
    subtitleProjects: [
      {
        id: 'sub_1',
        title: 'Train Vlog',
        videoSourceType: 'local',
        localVideoName: 'train.mp4',
        preserveKatakana: true,
        phoneticParticles: true,
        createdAt: '2026-12-13T06:00:00.000Z',
        updatedAt: '2026-12-13T06:30:00.000Z',
        unmatchedBurmese: [],
        displaySettings: {
          showJapanese: true,
          showHiragana: true,
          showBurmese: true,
          fontSizePx: 20,
          japaneseColor: '#FFFFFF',
          hiraganaColor: '#93C5FD',
          burmeseColor: '#FDE68A',
          backgroundOpacity: 0.72,
          position: 'bottom',
          lineSpacing: 1.4,
        },
        segments: [
          {
            id: 'seg_1',
            index: 0,
            startTime: 0,
            endTime: 3.2,
            japanese: '東京駅に到着しました。',
            hiragana: 'とうきょうえきにとうちゃくしました。',
            burmese: 'တိုကျိုဘူတာကို ရောက်ရှိပါပြီ။',
            alignmentStatus: 'matched',
          },
        ],
      },
    ],
  };
}

test('IncrementalSha256 matches Node crypto SHA-256 across empty, UTF-8, and multi-block payloads', () => {
  const inputs = [
    '',
    'abc',
    '日本語とမြန်မာဘာသာ — UTF-8 integrity check! 🌸',
    'A'.repeat(100000),
  ];

  for (const input of inputs) {
    const expected = createHash('sha256').update(input, 'utf8').digest('hex');
    assert.equal(sha256HexString(input), expected);
  }

  const binary = new Uint8Array(123456);
  for (let i = 0; i < binary.length; i++) {
    binary[i] = (i * 31 + 7) & 0xff;
  }
  const expectedBin = createHash('sha256').update(binary).digest('hex');
  assert.equal(sha256HexBytes(binary), expectedBin);

  // Streaming multiple chunks matches single-shot digest
  const streamed = new IncrementalSha256();
  streamed.updateBytes(binary.subarray(0, 17));
  streamed.updateBytes(binary.subarray(17, 50000));
  streamed.updateBytes(binary.subarray(50000));
  assert.equal(streamed.digestHex(), expectedBin);
});

test('Chunked Base64 encode/decode round-trips arbitrary sizes cleanly', () => {
  for (const size of [0, 1, 2, 3, 24575, 24576, 24577, 196608 + 513]) {
    const raw = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      raw[i] = (i * 73 + 19) & 0xff;
    }
    const b64 = encodeUint8ArrayToBase64Chunks(raw).join('');
    const decoded = decodeBase64ToUint8Array(b64);
    assert.deepEqual(decoded, raw);
  }
});

test('Empty database backup creates valid 12-store envelope and passes validation', async () => {
  const empty = makeEmptySnapshot();
  const result = await buildFullBackupFromSnapshot(empty, {
    exportedAt: '2026-12-13T09:00:00.000Z',
  });

  assert.equal(result.fileName, 'nihongo-studio-full-backup-2026-12-13.json');
  assert.equal(result.totalRecords, 0);
  assert.equal(result.totalBinaryFiles, 0);
  assert.equal(result.totalBinaryBytes, 0);

  const text = await result.blob.text();
  const parsed = JSON.parse(text);
  assert.equal(parsed.format, BACKUP_FORMAT_ID);
  assert.equal(parsed.backupVersion, BACKUP_VERSION);
  assert.equal(parsed.dbName, BACKUP_DB_NAME);
  assert.equal(parsed.dbVersion, BACKUP_DB_VERSION);
  assert.equal(Object.keys(parsed.stores).length, 12);

  const inspection = await inspectAndValidateBackup(
    text,
    { fileName: result.fileName, fileSizeBytes: result.fileSizeBytes },
    empty
  );
  assert.equal(inspection.valid, true);
  assert.equal(inspection.errors.length, 0);
  assert.equal(inspection.metadata?.totalRecords, 0);
  for (const storeName of ALL_STORE_NAMES) {
    assert.equal(inspection.reconstructedStores?.[storeName].length, 0);
  }
});

test('Full backup preserves all 12 stores, nested data, audioFiles, and speakingRecordings Blobs', async () => {
  const audioBytes = new Uint8Array(4096);
  for (let i = 0; i < audioBytes.length; i++) audioBytes[i] = (i * 17) & 0xff;

  const recBytes = new Uint8Array(2048);
  for (let i = 0; i < recBytes.length; i++) recBytes[i] = (255 - i) & 0xff;

  const snapshot = makeRichSnapshot(audioBytes, recBytes);
  const progressEvents: number[] = [];

  const exported = await buildFullBackupFromSnapshot(snapshot, {
    exportedAt: '2026-12-13T10:15:00.000Z',
    onProgress: (evt) => progressEvents.push(evt.percent),
  });

  assert.equal(exported.totalRecords, 12);
  assert.equal(exported.totalBinaryFiles, 2);
  assert.equal(exported.totalBinaryBytes, 4096 + 2048);
  assert.ok(progressEvents.includes(100));

  const rawText = await exported.blob.text();
  const inspection = await inspectAndValidateBackup(
    rawText,
    { fileName: exported.fileName, fileSizeBytes: exported.fileSizeBytes },
    makeEmptySnapshot()
  );

  assert.equal(inspection.valid, true, inspection.errors.join('; '));
  assert.equal(inspection.metadata?.totalBinaryFiles, 2);
  assert.equal(inspection.metadata?.totalBinaryBytes, 6144);

  const restored = inspection.reconstructedStores!;
  assert.equal(restored.userSettings[0].learnerName, 'Min Thu');
  assert.equal(restored.vocabulary[0].burmeseMeaning, 'ချိန်းတွေ့ခြင်း');
  assert.equal(restored.subtitleProjects[0].segments[0].japanese, '東京駅に到着しました。');

  const restoredAudio = restored.audioFiles[0];
  assert.ok(restoredAudio.blob instanceof Blob);
  assert.equal(restoredAudio.blob.size, audioBytes.byteLength);
  assert.equal(restoredAudio.blob.type, 'audio/webm');
  assert.deepEqual(new Uint8Array(await restoredAudio.blob.arrayBuffer()), audioBytes);

  const restoredRec = restored.speakingRecordings[0];
  assert.ok(restoredRec.blob instanceof Blob);
  assert.equal(restoredRec.blob.size, recBytes.byteLength);
  assert.equal(restoredRec.blob.type, 'audio/ogg;codecs=opus');
  assert.deepEqual(new Uint8Array(await restoredRec.blob.arrayBuffer()), recBytes);
});

test('Large multi-chunk binary payload (>1 MB) encodes and reconstructs accurately', async () => {
  // 1.25 MB spans multiple 192 KB BLOB_READ_CHUNK_BYTES slices and multiple 24 KB Base64 slices
  const largeAudio = new Uint8Array(1280 * 1024 + 137);
  for (let i = 0; i < largeAudio.length; i++) {
    largeAudio[i] = (i * 13 + (i >> 8)) & 0xff;
  }
  const smallRec = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const snapshot = makeRichSnapshot(largeAudio, smallRec);

  const exported = await buildFullBackupFromSnapshot(snapshot);
  const rawText = await exported.blob.text();

  const inspection = await inspectAndValidateBackup(
    rawText,
    { fileName: exported.fileName, fileSizeBytes: exported.fileSizeBytes },
    makeEmptySnapshot()
  );

  assert.equal(inspection.valid, true, inspection.errors.join('; '));
  const reconstructedBlob = inspection.reconstructedStores!.audioFiles[0].blob;
  assert.equal(reconstructedBlob.size, largeAudio.byteLength);
  const reconstructedBytes = new Uint8Array(await reconstructedBlob.arrayBuffer());
  assert.equal(sha256HexBytes(reconstructedBytes), sha256HexBytes(largeAudio));
});

test('Corrupted and invalid backups are rejected with explicit diagnostics', async () => {
  const snapshot = makeRichSnapshot(new Uint8Array([10, 20, 30]), new Uint8Array([40, 50]));
  const exported = await buildFullBackupFromSnapshot(snapshot);
  const validText = await exported.blob.text();
  const validObj = JSON.parse(validText);

  // 1. Corrupted JSON syntax
  const badJson = await inspectAndValidateBackup(
    '{not-json',
    { fileName: 'broken.json', fileSizeBytes: 9 },
    makeEmptySnapshot()
  );
  assert.equal(badJson.valid, false);
  assert.match(badJson.errors[0], /Invalid JSON syntax/);

  // 2. Legacy metadata-only backup rejection
  const legacyRes = await inspectAndValidateBackup(
    JSON.stringify({ app: 'Nihongo Studio', exportedAt: '2026-12-13T00:00:00.000Z', settings: {} }),
    { fileName: 'legacy.json', fileSizeBytes: 100 },
    makeEmptySnapshot()
  );
  assert.equal(legacyRes.valid, false);
  assert.match(legacyRes.errors[0], /legacy metadata-only export/i);

  // 3. Tampered store record fails SHA-256 verification
  const tamperedStore = structuredClone(validObj);
  tamperedStore.stores.vocabulary[0].burmeseMeaning = 'TAMPERED';
  const tamperedRes = await inspectAndValidateBackup(
    JSON.stringify(tamperedStore),
    { fileName: 'tampered.json', fileSizeBytes: 1000 },
    makeEmptySnapshot()
  );
  assert.equal(tamperedRes.valid, false);
  assert.ok(tamperedRes.errors.some((e) => e.includes('SHA-256 checksum mismatch in store "vocabulary"')));

  // 4. Tampered binary base64 fails store checksum before/during binary decode
  const tamperedBin = structuredClone(validObj);
  const origB64 = tamperedBin.stores.audioFiles[0].blob.base64 as string;
  tamperedBin.stores.audioFiles[0].blob.base64 =
    (origB64[0] === 'A' ? 'B' : 'A') + origB64.slice(1);
  const tamperedBinRes = await inspectAndValidateBackup(
    JSON.stringify(tamperedBin),
    { fileName: 'tampered-bin.json', fileSizeBytes: 1000 },
    makeEmptySnapshot()
  );
  assert.equal(tamperedBinRes.valid, false);
  assert.ok(tamperedBinRes.errors.some((e) => e.includes('SHA-256 checksum mismatch')));

  // 5. Incompatible higher DB version rejected
  const futureDb = structuredClone(validObj);
  futureDb.dbVersion = BACKUP_DB_VERSION + 1;
  const futureRes = await inspectAndValidateBackup(
    JSON.stringify(futureDb),
    { fileName: 'future.json', fileSizeBytes: 1000 },
    makeEmptySnapshot()
  );
  assert.equal(futureRes.valid, false);
  assert.ok(futureRes.errors.some((e) => e.includes('Incompatible database version')));

  // 6. Missing object store rejected
  const missingStore = structuredClone(validObj);
  delete missingStore.stores.subtitleProjects;
  const missingRes = await inspectAndValidateBackup(
    JSON.stringify(missingStore),
    { fileName: 'missing-store.json', fileSizeBytes: 1000 },
    makeEmptySnapshot()
  );
  assert.equal(missingRes.valid, false);
  assert.ok(missingRes.errors.some((e) => e.includes('Store "subtitleProjects" is missing')));
});

test('Safe Merge preserves existing records and skips duplicate IDs & transcripts.materialId conflicts', () => {
  const existing = makeRichSnapshot(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5]));
  const incoming = makeRichSnapshot(new Uint8Array([9, 9, 9]), new Uint8Array([8, 8]));

  // Add a colliding transcript with a NEW primary key `id` but EXISTING `materialId` = 'mat_test_1'
  incoming.transcripts[0] = {
    ...incoming.transcripts[0],
    id: 'tr_different_id_same_material',
  };
  incoming.transcriptSentences[0] = {
    ...incoming.transcriptSentences[0],
    id: 'sent_for_conflicting_transcript',
    transcriptId: 'tr_different_id_same_material',
  };

  // Add a genuinely new vocabulary entry and a new material+transcript pair
  incoming.vocabulary.push({
    ...incoming.vocabulary[0],
    id: 'vocab_new_2',
    word: '新幹線',
  });
  incoming.learningMaterials.push({
    ...incoming.learningMaterials[0],
    id: 'mat_new_2',
    title: 'Shinkansen Announcement',
    audioFileId: undefined,
    transcriptId: 'tr_new_2',
  });
  incoming.transcripts.push({
    ...incoming.transcripts[0],
    id: 'tr_new_2',
    materialId: 'mat_new_2',
  });
  incoming.transcriptSentences.push({
    ...incoming.transcriptSentences[0],
    id: 'sent_new_2',
    transcriptId: 'tr_new_2',
  });

  const plan = computeSafeMergePlan(incoming, existing);

  // Conflicting records skipped
  assert.equal(plan.skippedByStore.vocabulary, 1);
  assert.equal(plan.insertedByStore.vocabulary, 1);
  assert.equal(plan.toInsert.vocabulary[0].id, 'vocab_new_2');

  // Transcript with conflicting materialId ('mat_test_1') AND its child sentence skipped!
  assert.equal(plan.skippedByStore.transcripts, 1);
  assert.equal(plan.insertedByStore.transcripts, 1);
  assert.equal(plan.toInsert.transcripts[0].id, 'tr_new_2');

  assert.equal(plan.skippedByStore.transcriptSentences, 1);
  assert.equal(plan.insertedByStore.transcriptSentences, 1);
  assert.equal(plan.toInsert.transcriptSentences[0].id, 'sent_new_2');

  // Existing userSettings ('default') preserved
  assert.equal(plan.skippedByStore.userSettings, 1);
  assert.equal(plan.insertedByStore.userSettings, 0);
});

test('Post-restore verification and safety backup naming verify 12 stores and detect discrepancies', async () => {
  const snapshot = makeRichSnapshot(new Uint8Array([1, 2, 3, 4]), new Uint8Array([5, 6, 7]));
  const safetyName = formatSafetyBackupFileName(new Date(2026, 11, 13, 9, 30, 5));
  assert.equal(safetyName, 'nihongo-studio-pre-restore-safety-2026-12-13_09-30-05.json');
  assert.equal(
    formatBackupFileName(new Date(2026, 11, 13)),
    'nihongo-studio-full-backup-2026-12-13.json'
  );

  const expectedCounts = {} as Record<(typeof ALL_STORE_NAMES)[number], number>;
  const insertedByStore = {} as Record<(typeof ALL_STORE_NAMES)[number], number>;
  const skippedByStore = {} as Record<(typeof ALL_STORE_NAMES)[number], number>;
  for (const s of ALL_STORE_NAMES) {
    expectedCounts[s] = snapshot[s].length;
    insertedByStore[s] = snapshot[s].length;
    skippedByStore[s] = 0;
  }

  const okReport = verifyRestoredSnapshotIntegrity({
    actualSnapshot: snapshot,
    expectedCounts,
    insertedByStore,
    skippedByStore,
    mode: 'full-replace',
    safetyBackupFileName: safetyName,
  });

  assert.equal(okReport.verified, true);
  assert.equal(okReport.blobChecks.audioFilesValid, 1);
  assert.equal(okReport.blobChecks.speakingRecordingsValid, 1);
  assert.equal(okReport.blobChecks.totalVerifiedBytes, 7);
  assert.equal(okReport.safetyBackupFileName, safetyName);

  // Detect missing record after simulated partial write failure
  const brokenActual = makeRichSnapshot(new Uint8Array([1, 2, 3, 4]), new Uint8Array([5, 6, 7]));
  brokenActual.vocabulary = [];
  const failReport = verifyRestoredSnapshotIntegrity({
    actualSnapshot: brokenActual,
    expectedCounts,
    insertedByStore,
    skippedByStore,
    mode: 'full-replace',
    safetyBackupFileName: safetyName,
  });
  assert.equal(failReport.verified, false);
  assert.ok(failReport.errors.some((e) => e.includes('Store "vocabulary" count mismatch')));
});
