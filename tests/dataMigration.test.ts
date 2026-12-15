import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { createAuthRouters } from '../server/auth/authRoutes.ts';
import { InMemoryAuthRepository } from '../server/auth/authStore.ts';
import { R2StorageService } from '../server/storage/r2Storage.ts';
import { createSyncRouter } from '../server/sync/syncRoutes.ts';
import { InMemorySyncRepository, SyncMediaBlobManager } from '../server/sync/syncStore.ts';
import {
  ALL_STORE_NAMES,
  buildFullBackupFromSnapshot,
  computeSafeMergePlan,
  inspectAndValidateBackup,
} from '../src/database/backupEngine.ts';
import type { BackupExportResult, BackupStoreName, StoreRecordMap } from '../src/database/backupEngine.ts';
import type { RemoteSyncLocalWrite } from '../src/database/db.ts';
import { createDefaultProgress, DEFAULT_USER_SETTINGS, SAMPLE_MATERIALS, SAMPLE_TRANSCRIPTS } from '../src/database/seed.ts';
import { InMemorySyncMetaStore } from '../src/database/syncMetaDb.ts';
import {
  assessLocalDataForMigration,
  createAndVerifyMigrationBackup,
  DataMigrationRunner,
  LocalMigrationDbBridge,
  verifyMigrationIntegrity,
} from '../src/services/dataMigration.ts';
import {
  CloudSyncEngine,
  computeSha256HexFromBlob,
  createFetchSyncTransport,
} from '../src/services/syncEngine.ts';
import type { SyncTransport } from '../src/services/syncEngine.ts';

function createEmptyStoreSnapshot(): StoreRecordMap {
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

class InMemoryMigrationDbBridge implements LocalMigrationDbBridge {
  private stores: StoreRecordMap;

  constructor(initial?: Partial<StoreRecordMap>) {
    this.stores = {
      ...createEmptyStoreSnapshot(),
      ...(initial ?? {}),
    };
  }

  putRecord<K extends BackupStoreName>(storeName: K, record: StoreRecordMap[K][number]): void {
    const arr = this.stores[storeName] as Array<{ id: string }>;
    const idx = arr.findIndex((r) => r.id === (record as { id: string }).id);
    if (idx >= 0) {
      arr[idx] = record as { id: string };
    } else {
      arr.push(record as { id: string });
    }
  }

  replaceAll(next: StoreRecordMap): void {
    this.stores = next;
  }

  async readAllStoresSnapshot(): Promise<StoreRecordMap> {
    const out = createEmptyStoreSnapshot();
    for (const storeName of ALL_STORE_NAMES) {
      const list = this.stores[storeName] as unknown[];
      (out[storeName] as unknown[]) = list.map((item) => {
        if (!item || typeof item !== 'object') return item;
        const rec = item as Record<string, unknown>;
        const cloned: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rec)) {
          cloned[k] = v instanceof Blob ? v : structuredClone(v);
        }
        return cloned;
      });
    }
    return out;
  }

  async applyRemoteSyncWrites(writes: RemoteSyncLocalWrite[]): Promise<void> {
    for (const w of writes) {
      const arr = this.stores[w.storeName] as Array<{ id: string }>;
      if (w.operation === 'delete') {
        const idx = arr.findIndex((r) => r.id === w.recordId);
        if (idx >= 0) arr.splice(idx, 1);
      } else if (w.record) {
        this.putRecord(
          w.storeName,
          w.record as unknown as StoreRecordMap[typeof w.storeName][number]
        );
      }
    }
  }

  async exportFullBackup(): Promise<BackupExportResult> {
    const snap = await this.readAllStoresSnapshot();
    return buildFullBackupFromSnapshot(snap);
  }
}

async function startMigrationTestServer() {
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ns-migration-test-'));
  const authRepo = new InMemoryAuthRepository();
  const r2Storage = new R2StorageService({
    configured: false,
    partialConfig: false,
    accountId: null,
    bucketName: null,
    endpoint: null,
    region: 'auto',
    accessKeyId: null,
    secretAccessKey: null,
    configError: null,
  });
  const mediaManager = new SyncMediaBlobManager({
    r2Storage,
    isProduction: false,
    mediaTempDir: tempDir,
  });
  const syncRepo = new InMemorySyncRepository(() => mediaManager.getBackendStatus());
  const runtimeConfig = {
    isProduction: false,
    appUrl: 'http://127.0.0.1',
    allowedOrigins: [],
  };

  const app = express();
  const { authRouter, stopRateLimiters } = createAuthRouters({
    getRepository: () => authRepo,
    runtimeConfig,
  });
  const { syncRouter, stopSyncRateLimiters } = createSyncRouter({
    getAuthRepository: () => authRepo,
    getSyncRepository: () => syncRepo,
    mediaManager,
    runtimeConfig,
  });
  app.use('/api/auth', authRouter);
  app.use('/api/sync', syncRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  return {
    baseUrl,
    syncRepo,
    close: async () => {
      stopRateLimiters();
      stopSyncRateLimiters();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    },
  };
}

async function registerUserSession(baseUrl: string, email: string, displayName: string) {
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'NihongoStudio',
    },
    body: JSON.stringify({
      email,
      displayName,
      password: 'Password123!',
      deviceName: 'Migration Test Device',
      rememberMe: true,
    }),
  });
  assert.equal(res.status, 202);
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'NihongoStudio' },
    body: JSON.stringify({ email, password: 'Password123!', deviceName: 'Migration Test Device', rememberMe: true }),
  });
  assert.equal(login.status, 200);
  const data = (await login.json()) as { accessToken: string; user: { id: string } };
  return {
    userId: data.user.id,
    transport: createFetchSyncTransport(async (reqPath, init = {}) => {
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${data.accessToken}`);
      headers.set('X-Requested-With', 'NihongoStudio');
      return fetch(`${baseUrl}${reqPath}`, { ...init, headers });
    }),
  };
}

function makeBlobBytes(size: number, seedByte: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(size));
  for (let i = 0; i < size; i++) {
    out[i] = (i * 31 + seedByte) % 251;
  }
  return out;
}

function buildPopulatedAll12Stores(audioByteSize = 12 * 1024): StoreRecordMap {
  const audioBlob = new Blob([makeBlobBytes(audioByteSize, 17)], { type: 'audio/mpeg' });
  const recBlob = new Blob([makeBlobBytes(8 * 1024, 43)], { type: 'audio/webm' });

  const settings = {
    ...structuredClone(DEFAULT_USER_SETTINGS),
    learnerName: 'Aung Aung',
    japaneseLevel: 'JLPT N3' as const,
    updatedAt: '2026-12-12T10:00:00.000Z',
  };

  const progress = {
    ...createDefaultProgress(),
    totalListeningSeconds: 4200,
    speakingPracticeCount: 18,
    shadowingPracticeCount: 9,
    vocabularyLearnedCount: 4,
    streakDays: 7,
  };

  const mat = {
    id: 'mat_custom_01',
    title: 'JLPT N3 Listening Practice',
    sourceType: 'audio-file' as const,
    sourceLabel: 'Imported Audio',
    audioFileId: 'aud_custom_01',
    transcriptId: 'tr_custom_01',
    transcriptStatus: 'completed' as const,
    durationSeconds: 95,
    level: 'N3' as const,
    isSample: false,
    lastPlayedPosition: 42.5,
    createdAt: '2026-12-10T08:00:00.000Z',
    lastAccessedAt: '2026-12-12T08:00:00.000Z',
  };

  const audioFile = {
    id: 'aud_custom_01',
    materialId: 'mat_custom_01',
    fileName: 'n3_practice.mp3',
    mimeType: 'audio/mpeg',
    sizeBytes: audioBlob.size,
    durationSeconds: 95,
    blob: audioBlob,
    createdAt: '2026-12-10T08:00:00.000Z',
  };

  const sentence1 = {
    id: 'sent_custom_01',
    sentenceId: 's001',
    transcriptId: 'tr_custom_01',
    index: 0,
    startTime: 0,
    endTime: 12,
    timestampsAvailable: true,
    japanese: '図書館で日本語の本を借りました。',
    hiragana: 'としょかんでにほんごのほんをかりました。',
    romaji: 'Toshokan de nihongo no hon o karimashita.',
    burmese: 'စာကြည့်တိုက်မှာ ဂျပန်စာအုပ် ငှားခဲ့ပါတယ်။',
    english: 'I borrowed a Japanese book at the library.',
    confidence: 0.99,
  };

  const transcript = {
    id: 'tr_custom_01',
    materialId: 'mat_custom_01',
    language: 'ja' as const,
    timestampsAvailable: true,
    isSample: false,
    sentences: [sentence1],
    createdAt: '2026-12-10T08:01:00.000Z',
  };

  const vocab = {
    id: 'voc_custom_01',
    word: '図書館',
    hiragana: 'としょかん',
    kanji: '図書館',
    romaji: 'toshokan',
    burmeseMeaning: 'စာကြည့်တိုက်',
    englishMeaning: 'library',
    exampleSentence: sentence1.japanese,
    exampleTranslation: sentence1.burmese,
    jlptLevel: 'N4' as const,
    tags: ['places', 'n4-core'],
    sourceMaterialId: 'mat_custom_01',
    sourceMaterialTitle: mat.title,
    sourceSentenceId: sentence1.id,
    learned: true,
    reviewCount: 4,
    nextReviewDate: '2026-12-20T00:00:00.000Z',
    isSample: false,
    dateAdded: '2026-12-10T09:00:00.000Z',
  };

  const practiceSession = {
    id: 'ps_01',
    type: 'shadowing' as const,
    materialId: 'mat_custom_01',
    durationSeconds: 300,
    itemsCompleted: 10,
    notes: 'Focused on pitch accent',
    date: '2026-12-12',
    createdAt: '2026-12-12T09:00:00.000Z',
  };

  const shadowingSession = {
    id: 'ss_01',
    materialId: 'mat_custom_01',
    practiceMode: 'record-compare' as const,
    sentencesPracticed: 8,
    durationSeconds: 240,
    lastSentenceIndex: 0,
    createdAt: '2026-12-12T09:10:00.000Z',
  };

  const recording = {
    id: 'rec_01',
    sentenceId: 'sent_custom_01',
    materialId: 'mat_custom_01',
    targetJapanese: sentence1.japanese,
    recognizedTranscript: sentence1.japanese,
    durationSeconds: 4.5,
    mimeType: 'audio/webm',
    blob: recBlob,
    mode: 'shadowing' as const,
    createdAt: '2026-12-12T09:12:00.000Z',
  };

  const conversation = {
    id: 'kaiwa_01',
    mode: 'Restaurant' as const,
    level: 'Intermediate' as const,
    messages: [
      {
        id: 'msg_1',
        role: 'assistant' as const,
        japanese: 'いらっしゃいませ。何名様ですか。',
        hiragana: 'いらっしゃいませ。なんめいさまですか。',
        romaji: 'Irasshaimase. Nanmeisama desu ka.',
        burmese: 'ကြိုဆိုပါတယ်။ ဘယ်နှစ်ယောက်လဲခင်ဗျာ။',
        createdAt: '2026-12-12T09:15:00.000Z',
      },
    ],
    updatedAt: '2026-12-12T09:16:00.000Z',
  };

  const subtitleProject = {
    id: 'sub_01',
    title: 'Cafe Scene Trilingual Subs',
    videoSourceType: 'none' as const,
    segments: [
      {
        id: 'seg_1',
        index: 0,
        startTime: 0,
        endTime: 5,
        japanese: 'コーヒーをください。',
        hiragana: 'こーひーをください。',
        burmese: 'ကော်ဖီပေးပါ။',
        alignmentStatus: 'matched' as const,
      },
    ],
    unmatchedBurmese: [],
    displaySettings: {
      showJapanese: true,
      showHiragana: true,
      showBurmese: true,
      fontSizePx: 22,
      japaneseColor: '#FFFFFF',
      hiraganaColor: '#38BDF8',
      burmeseColor: '#FDE047',
      backgroundOpacity: 0.75,
      position: 'bottom' as const,
      lineSpacing: 1.35,
    },
    preserveKatakana: true,
    phoneticParticles: true,
    createdAt: '2026-12-12T09:20:00.000Z',
    updatedAt: '2026-12-12T09:25:00.000Z',
  };

  return {
    userSettings: [settings],
    learningMaterials: [structuredClone(SAMPLE_MATERIALS[0]), mat],
    audioFiles: [audioFile],
    transcripts: [structuredClone(SAMPLE_TRANSCRIPTS[0]), transcript],
    transcriptSentences: [
      ...structuredClone(SAMPLE_TRANSCRIPTS[0].sentences),
      sentence1,
    ],
    vocabulary: [vocab],
    practiceSessions: [practiceSession],
    shadowingSessions: [shadowingSession],
    speakingRecordings: [recording],
    learningProgress: [progress],
    conversationHistory: [conversation],
    subtitleProjects: [subtitleProject],
  };
}

test('Prompt 8 (1) Empty/default local database read-only assessment, backup gate & clean migration', async () => {
  const srv = await startMigrationTestServer();
  try {
    const { userId, transport } = await registerUserSession(
      srv.baseUrl,
      'empty_mig@example.com',
      'Empty Mig'
    );
    const localDb = new InMemoryMigrationDbBridge({
      userSettings: [structuredClone(DEFAULT_USER_SETTINGS)],
      learningProgress: [createDefaultProgress()],
      learningMaterials: structuredClone(SAMPLE_MATERIALS),
      transcripts: structuredClone(SAMPLE_TRANSCRIPTS),
      transcriptSentences: [
        ...structuredClone(SAMPLE_TRANSCRIPTS[0].sentences),
        ...structuredClone(SAMPLE_TRANSCRIPTS[1].sentences),
      ],
    });
    const metaStore = new InMemorySyncMetaStore();

    // Read-only assessment before migration
    const beforeSnap = await localDb.readAllStoresSnapshot();
    const assessment = await assessLocalDataForMigration({
      userId,
      localDb,
      metaStore,
      transport,
    });
    const afterSnap = await localDb.readAllStoresSnapshot();

    assert.equal(assessment.dbName, 'nihongo_studio_db');
    assert.equal(assessment.dbVersion, 3);
    assert.equal(assessment.perStore.length, 12);
    assert.equal(assessment.conflictTotal, 0);
    assert.equal(assessment.missingReferences.length, 0);
    assert.equal(beforeSnap.learningMaterials.length, afterSnap.learningMaterials.length);

    const runner = new DataMigrationRunner({ userId, localDb, metaStore, transport });

    // Backup gate must block start without verified backup
    await assert.rejects(
      () => runner.runMigration(),
      /Backup verification is required/i
    );

    const { receipt } = await createAndVerifyMigrationBackup({
      userId,
      localDb,
      metaStore,
    });
    assert.equal(receipt.verified, true);

    const outcome = await runner.runMigration({ verifiedBackup: receipt });
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.failedCount, 0);

    const report = await verifyMigrationIntegrity({ userId, localDb, transport });
    assert.equal(report.verified, true);
    assert.equal(report.missingInCloudCount, 0);
    assert.equal(report.hashMismatchCount, 0);
  } finally {
    await srv.close();
  }
});

test('Prompt 8 (2) Populated all 12 stores with nested objects, relationships & binary blobs migrate intact', async () => {
  const srv = await startMigrationTestServer();
  try {
    const { userId, transport } = await registerUserSession(
      srv.baseUrl,
      'full12@example.com',
      'Full 12'
    );
    const populated = buildPopulatedAll12Stores(32 * 1024);
    const localDb = new InMemoryMigrationDbBridge(populated);
    const metaStore = new InMemorySyncMetaStore();

    const assessment = await assessLocalDataForMigration({
      userId,
      localDb,
      metaStore,
      transport,
    });
    assert.equal(assessment.totalBinaryFiles, 2);
    assert.equal(assessment.missingReferences.length, 0);
    assert.equal(assessment.duplicateIssues.length, 0);
    assert.equal(assessment.perStore.length, 12);

    const { receipt } = await createAndVerifyMigrationBackup({ userId, localDb, metaStore });
    const runner = new DataMigrationRunner({ userId, localDb, metaStore, transport });
    const result = await runner.runMigration({ verifiedBackup: receipt });
    assert.equal(result.status, 'completed');
    assert.equal(result.mediaUploadedCount, 2);

    const verify = await verifyMigrationIntegrity({ userId, localDb, transport });
    assert.equal(verify.verified, true);
    assert.equal(verify.mediaVerifiedCount, 2);
    assert.equal(verify.mediaExpectedCount, 2);
    assert.equal(verify.brokenRelationships.length, 0);

    // Secondary fresh device pulls migrated records cleanly including nested objects & Blobs
    const device2Db = new InMemoryMigrationDbBridge();
    const device2Meta = new InMemorySyncMetaStore();
    const device2Sync = new CloudSyncEngine({
      userId,
      transport,
      localDb: device2Db,
      metaStore: device2Meta,
    });
    await device2Sync.runBidirectionalSync();
    const d2Snap = await device2Db.readAllStoresSnapshot();
    assert.equal(d2Snap.vocabulary.length, 1);
    assert.deepEqual(d2Snap.vocabulary[0].tags, ['places', 'n4-core']);
    assert.equal(d2Snap.subtitleProjects[0].segments[0].burmese, 'ကော်ဖီပေးပါ။');
    assert.equal(d2Snap.audioFiles[0].blob.size, 32 * 1024);
    assert.equal(d2Snap.speakingRecordings[0].blob.size, 8 * 1024);
  } finally {
    await srv.close();
  }
});

test('Prompt 8 (3 & 5) Cloud records preserved safely + duplicate migration is idempotent', async () => {
  const srv = await startMigrationTestServer();
  try {
    const { userId, transport } = await registerUserSession(
      srv.baseUrl,
      'preserve_cloud@example.com',
      'Cloud Keeper'
    );

    // Laptop device already synced a vocabulary word and settings to the cloud
    const cloudDb = new InMemoryMigrationDbBridge({
      userSettings: [
        {
          ...structuredClone(DEFAULT_USER_SETTINGS),
          learnerName: 'Laptop Cloud Name',
          updatedAt: '2026-12-11T10:00:00.000Z',
        },
      ],
      learningProgress: [createDefaultProgress()],
      vocabulary: [
        {
          id: 'voc_cloud_only',
          word: '電車',
          hiragana: 'でんしゃ',
          kanji: '電車',
          romaji: 'densha',
          burmeseMeaning: 'ရထား',
          exampleSentence: '電車に乗ります。',
          exampleTranslation: 'I take the train.',
          jlptLevel: 'N5',
          tags: ['travel'],
          learned: true,
          reviewCount: 3,
          isSample: false,
          dateAdded: '2026-12-11T11:00:00.000Z',
        },
      ],
    });
    const cloudEngine = new CloudSyncEngine({
      userId,
      transport,
      localDb: cloudDb,
      metaStore: new InMemorySyncMetaStore(),
    });
    await cloudEngine.runBidirectionalSync();

    // Existing Android browser has untouched default seed settings + a local-only word
    const androidDb = new InMemoryMigrationDbBridge({
      userSettings: [structuredClone(DEFAULT_USER_SETTINGS)],
      learningProgress: [createDefaultProgress()],
      vocabulary: [
        {
          id: 'voc_android_only',
          word: '桜',
          hiragana: 'さくら',
          kanji: '桜',
          romaji: 'sakura',
          burmeseMeaning: 'ချယ်ရီပန်း',
          exampleSentence: '桜がきれいです。',
          exampleTranslation: 'Cherry blossoms are pretty.',
          jlptLevel: 'N4',
          tags: ['nature'],
          learned: false,
          reviewCount: 1,
          isSample: false,
          dateAdded: '2026-12-12T12:00:00.000Z',
        },
      ],
    });
    const androidMeta = new InMemorySyncMetaStore();

    const assessment = await assessLocalDataForMigration({
      userId,
      localDb: androidDb,
      metaStore: androidMeta,
      transport,
    });
    assert.equal(assessment.cloudOnlyTotal, 1); // voc_cloud_only
    assert.equal(assessment.localOnlyTotal, 1); // voc_android_only
    assert.equal(assessment.conflictTotal, 0); // untouched default seed must not conflict

    const { receipt } = await createAndVerifyMigrationBackup({
      userId,
      localDb: androidDb,
      metaStore: androidMeta,
    });
    const runner = new DataMigrationRunner({
      userId,
      localDb: androidDb,
      metaStore: androidMeta,
      transport,
    });
    const firstRun = await runner.runMigration({ verifiedBackup: receipt });
    assert.equal(firstRun.status, 'completed');
    assert.equal(firstRun.pulledCloudOnlyCount, 1);
    assert.equal(firstRun.migratedCount, 1);

    const snapAfter = await androidDb.readAllStoresSnapshot();
    assert.equal(snapAfter.userSettings[0].learnerName, 'Laptop Cloud Name');
    assert.equal(snapAfter.vocabulary.length, 2);

    // Run duplicate migration request -> must skip / deduplicate everything with 0 duplicates
    const secondRun = await runner.runMigration({ verifiedBackup: receipt });
    assert.equal(secondRun.status, 'completed');
    assert.equal(secondRun.migratedCount, 0);
    assert.equal(secondRun.pulledCloudOnlyCount, 0);

    const verify = await verifyMigrationIntegrity({ userId, localDb: androidDb, transport });
    assert.equal(verify.verified, true);
    assert.equal(verify.totalLocalRecords, verify.totalCloudRecords);
  } finally {
    await srv.close();
  }
});

test('Prompt 8 (4 & 9) Pause, browser restart recovery, and checkpoint resume without duplication', async () => {
  const srv = await startMigrationTestServer();
  try {
    const { userId, transport } = await registerUserSession(
      srv.baseUrl,
      'pause_resume@example.com',
      'Pause Runner'
    );
    const data = buildPopulatedAll12Stores(16 * 1024);
    const localDb = new InMemoryMigrationDbBridge(data);
    const metaStore = new InMemorySyncMetaStore();

    const { receipt } = await createAndVerifyMigrationBackup({ userId, localDb, metaStore });
    const runner1 = new DataMigrationRunner({ userId, localDb, metaStore, transport });

    // Pause immediately after first media upload checkpoint
    let pauseNow = false;
    const pausedState = await runner1.runMigration({
      verifiedBackup: receipt,
      shouldPause: () => pauseNow,
      onProgress: (st) => {
        if (st.mediaUploadedCount >= 1) {
          pauseNow = true;
        }
      },
    });
    assert.equal(pausedState.status, 'paused');
    assert.ok(pausedState.mediaUploadedCount >= 1);

    // Simulate closing and reopening browser (new DataMigrationRunner instance against persisted metaStore)
    const runner2 = new DataMigrationRunner({ userId, localDb, metaStore, transport });
    const restoredCheckpoint = await runner2.loadState();
    assert.equal(restoredCheckpoint.status, 'paused');

    const resumedState = await runner2.runMigration({ resumeExisting: true });
    assert.equal(resumedState.status, 'completed');
    assert.equal(resumedState.failedCount, 0);

    const verify = await verifyMigrationIntegrity({ userId, localDb, transport });
    assert.equal(verify.verified, true);
    assert.equal(verify.totalLocalRecords, verify.totalCloudRecords);
  } finally {
    await srv.close();
  }
});

test('Prompt 8 (6) Interrupted migration mid-batch recovers cleanly from checkpoint', async () => {
  const srv = await startMigrationTestServer();
  try {
    const { userId, transport } = await registerUserSession(
      srv.baseUrl,
      'interrupt@example.com',
      'Interrupt Test'
    );
    const data = buildPopulatedAll12Stores(10 * 1024);
    const localDb = new InMemoryMigrationDbBridge(data);
    const metaStore = new InMemorySyncMetaStore();
    const { receipt } = await createAndVerifyMigrationBackup({ userId, localDb, metaStore });

    // Wrap transport to simulate sudden hard failure during first push
    let failPushOnce = true;
    const flakyTransport: SyncTransport = {
      fetchJson: async (reqPath, init) => {
        if (reqPath === '/api/sync/push' && failPushOnce) {
          failPushOnce = false;
          const err = new Error('Simulated abrupt network disconnect') as Error & { status?: number };
          err.status = 400; // non-retriable inside runner for deterministic interrupt
          throw err;
        }
        return transport.fetchJson(reqPath, init);
      },
      uploadBinary: transport.uploadBinary,
      downloadBinary: transport.downloadBinary,
    };

    const runner1 = new DataMigrationRunner({
      userId,
      localDb,
      metaStore,
      transport: flakyTransport,
      transientBackoffMs: [10],
    });
    const failedRun = await runner1.runMigration({ verifiedBackup: receipt });
    assert.equal(failedRun.status, 'failed');
    assert.ok(failedRun.failedItems.length > 0);
    // Media already uploaded in Phase C should be deduplicated on resume!

    const runner2 = new DataMigrationRunner({ userId, localDb, metaStore, transport });
    const recovered = await runner2.retryFailedItems();
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.failedItems.length, 0);

    const verify = await verifyMigrationIntegrity({ userId, localDb, transport });
    assert.equal(verify.verified, true);
  } finally {
    await srv.close();
  }
});

test('Prompt 8 (7) Large binary files (> 512 KB multi-chunk SHA-256) migrate accurately', async () => {
  const srv = await startMigrationTestServer();
  try {
    const { userId, transport } = await registerUserSession(
      srv.baseUrl,
      'largebin@example.com',
      'Large Media'
    );
    const bigSize = 640 * 1024; // 640 KB (> 256 KB streaming chunk boundary)
    const bigBytes = makeBlobBytes(bigSize, 99);
    const bigBlob = new Blob([bigBytes], { type: 'audio/mpeg' });
    const expectedSha = await computeSha256HexFromBlob(bigBlob);

    const data = createEmptyStoreSnapshot();
    data.learningMaterials.push({
      id: 'mat_big',
      title: 'Long Audio Lecture',
      sourceType: 'audio-file',
      sourceLabel: 'Imported',
      audioFileId: 'aud_big',
      durationSeconds: 600,
      level: 'N2',
      isSample: false,
      lastPlayedPosition: 0,
      createdAt: '2026-12-12T10:00:00.000Z',
      lastAccessedAt: '2026-12-12T10:00:00.000Z',
    });
    data.audioFiles.push({
      id: 'aud_big',
      materialId: 'mat_big',
      fileName: 'lecture_long.mp3',
      mimeType: 'audio/mpeg',
      sizeBytes: bigSize,
      durationSeconds: 600,
      blob: bigBlob,
      createdAt: '2026-12-12T10:00:00.000Z',
    });

    const localDb = new InMemoryMigrationDbBridge(data);
    const metaStore = new InMemorySyncMetaStore();
    const { receipt } = await createAndVerifyMigrationBackup({ userId, localDb, metaStore });

    const runner = new DataMigrationRunner({ userId, localDb, metaStore, transport });
    const res = await runner.runMigration({ verifiedBackup: receipt });
    assert.equal(res.status, 'completed');
    assert.equal(res.mediaBytesTotal, bigSize);

    const verify = await verifyMigrationIntegrity({ userId, localDb, transport });
    assert.equal(verify.verified, true);
    assert.equal(verify.mediaVerifiedCount, 1);

    // Download directly from server and confirm exact SHA-256 and byte length
    const dl = await transport.downloadBinary({ sha256: expectedSha, expectedSha256: expectedSha });
    assert.equal(dl.buffer.byteLength, bigSize);
    assert.equal(dl.sha256Checksum, expectedSha);
  } finally {
    await srv.close();
  }
});

test('Prompt 8 (8) Failed media upload stops parent-child mismatch & recovers via retryFailedItems()', async () => {
  const srv = await startMigrationTestServer();
  try {
    const { userId, transport } = await registerUserSession(
      srv.baseUrl,
      'media_retry@example.com',
      'Media Retry'
    );
    const data = buildPopulatedAll12Stores(16 * 1024);
    const localDb = new InMemoryMigrationDbBridge(data);
    const metaStore = new InMemorySyncMetaStore();
    const { receipt } = await createAndVerifyMigrationBackup({ userId, localDb, metaStore });

    let failAudioUpload = true;
    const flakyMediaTransport: SyncTransport = {
      fetchJson: transport.fetchJson,
      downloadBinary: transport.downloadBinary,
      uploadBinary: async (p) => {
        if (p.category === 'audio-files' && failAudioUpload) {
          failAudioUpload = false;
          const err = new Error('R2 temporary gateway timeout') as Error & { status?: number };
          err.status = 400; // non-retriable in runner test to fail fast
          throw err;
        }
        return transport.uploadBinary(p);
      },
    };

    const runner1 = new DataMigrationRunner({
      userId,
      localDb,
      metaStore,
      transport: flakyMediaTransport,
      transientBackoffMs: [10],
    });
    const failedOutcome = await runner1.runMigration({ verifiedBackup: receipt });
    assert.equal(failedOutcome.status, 'failed');
    assert.equal(failedOutcome.failedItems.length, 1);
    assert.equal(failedOutcome.failedItems[0].recordId, 'aud_custom_01');
    assert.equal(failedOutcome.failedItems[0].stage, 'media');

    // Retry failed items using healthy transport -> recovers ONLY aud_custom_01
    const runner2 = new DataMigrationRunner({ userId, localDb, metaStore, transport });
    const recovered = await runner2.retryFailedItems();
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.failedItems.length, 0);

    const verify = await verifyMigrationIntegrity({ userId, localDb, transport });
    assert.equal(verify.verified, true);
    assert.equal(verify.mediaVerifiedCount, 2);
  } finally {
    await srv.close();
  }
});

test('Prompt 8 (10) Conflicting records require user confirmation and never overwrite cloud silently', async () => {
  const srv = await startMigrationTestServer();
  try {
    const { userId, transport } = await registerUserSession(
      srv.baseUrl,
      'conflict_mig@example.com',
      'Conflict Guard'
    );

    // Seed Cloud with existing customized vocabulary + settings
    const cloudSeedDb = new InMemoryMigrationDbBridge({
      userSettings: [
        {
          ...structuredClone(DEFAULT_USER_SETTINGS),
          learnerName: 'Cloud Name Original',
          updatedAt: '2026-12-10T10:00:00.000Z',
        },
      ],
      vocabulary: [
        {
          id: 'voc_shared_id',
          word: '時間',
          hiragana: 'じかん',
          kanji: '時間',
          romaji: 'jikan',
          burmeseMeaning: 'အချိန် (Cloud Note)',
          exampleSentence: '時間がありません。',
          exampleTranslation: 'There is no time.',
          jlptLevel: 'N5',
          tags: ['cloud'],
          learned: true,
          reviewCount: 5,
          isSample: false,
          dateAdded: '2026-12-10T10:00:00.000Z',
        },
      ],
    });
    const cloudSync = new CloudSyncEngine({
      userId,
      transport,
      localDb: cloudSeedDb,
      metaStore: new InMemorySyncMetaStore(),
    });
    await cloudSync.runBidirectionalSync();

    // Existing Local device has differing edits on the exact same IDs
    const localDb = new InMemoryMigrationDbBridge({
      userSettings: [
        {
          ...structuredClone(DEFAULT_USER_SETTINGS),
          learnerName: 'Local Edited Name',
          updatedAt: '2026-12-12T10:00:00.000Z',
        },
      ],
      vocabulary: [
        {
          id: 'voc_shared_id',
          word: '時間',
          hiragana: 'じかん',
          kanji: '時間',
          romaji: 'jikan',
          burmeseMeaning: 'အချိန် (Local Note)',
          exampleSentence: '時間があります。',
          exampleTranslation: 'I have time.',
          jlptLevel: 'N5',
          tags: ['local'],
          learned: false,
          reviewCount: 2,
          isSample: false,
          dateAdded: '2026-12-12T10:00:00.000Z',
        },
      ],
    });
    const metaStore = new InMemorySyncMetaStore();
    const localSnapBefore = await localDb.readAllStoresSnapshot();
    const cloudSnapBefore = await cloudSeedDb.readAllStoresSnapshot();
    await metaStore.upsertConflicts(userId, [
      {
        id: 'userSettings::default',
        userId,
        storeName: 'userSettings',
        recordId: 'default',
        conflictType: 'edit-vs-edit',
        baseVersion: null,
        remoteVersion: 1,
        remoteSeq: 1,
        localOperation: 'upsert',
        localPayload: localSnapBefore.userSettings[0] as unknown as Record<string, unknown>,
        localPayloadHash: 'local-hash-settings',
        remotePayload: cloudSnapBefore.userSettings[0] as unknown as Record<string, unknown>,
        remotePayloadHash: 'remote-hash-settings',
        remoteDeletedAt: null,
        remoteUpdatedAt: '2026-12-10T10:00:00.000Z',
        remoteDeviceId: 'dev_cloud',
        detectedAt: '2026-12-12T10:01:00.000Z',
        summaryLabel: 'User Preferences',
        localPreview: 'Local Edited Name',
        remotePreview: 'Cloud Name Original',
      },
      {
        id: 'vocabulary::voc_shared_id',
        userId,
        storeName: 'vocabulary',
        recordId: 'voc_shared_id',
        conflictType: 'edit-vs-edit',
        baseVersion: null,
        remoteVersion: 1,
        remoteSeq: 2,
        localOperation: 'upsert',
        localPayload: localSnapBefore.vocabulary[0] as unknown as Record<string, unknown>,
        localPayloadHash: 'local-hash-vocab',
        remotePayload: cloudSnapBefore.vocabulary[0] as unknown as Record<string, unknown>,
        remotePayloadHash: 'remote-hash-vocab',
        remoteDeletedAt: null,
        remoteUpdatedAt: '2026-12-10T10:00:00.000Z',
        remoteDeviceId: 'dev_cloud',
        detectedAt: '2026-12-12T10:01:00.000Z',
        summaryLabel: 'Vocabulary',
        localPreview: 'Local Note',
        remotePreview: 'Cloud Note',
      },
    ]);

    const assessment = await assessLocalDataForMigration({
      userId,
      localDb,
      metaStore,
      transport,
    });
    assert.equal(assessment.conflictTotal, 2);

    const { receipt } = await createAndVerifyMigrationBackup({ userId, localDb, metaStore });
    const runner = new DataMigrationRunner({ userId, localDb, metaStore, transport });

    // Running migration without user conflict decisions must stop in awaiting-conflicts and NEVER overwrite cloud
    const awaiting = await runner.runMigration({ verifiedBackup: receipt });
    assert.equal(awaiting.status, 'awaiting-conflicts');

    const cloudCheckBefore = await transport.fetchJson<{
      entities: Array<{ storeName: string; recordId: string; payload: Record<string, unknown> }>;
    }>('/api/sync/migration/inspect', { method: 'GET' });
    const cloudVocabBefore = cloudCheckBefore.entities.find((e) => e.recordId === 'voc_shared_id');
    assert.equal(cloudVocabBefore?.payload?.burmeseMeaning, 'အချိန် (Cloud Note)');

    // User approves: keep cloud settings, keep-both vocabulary
    await runner.setConflictDecision('userSettings::default', 'keep-cloud');
    await runner.setConflictDecision('vocabulary::voc_shared_id', 'keep-both');

    const completed = await runner.runMigration({ resumeExisting: true });
    assert.equal(completed.status, 'completed');
    assert.equal((await metaStore.listConflicts(userId)).length, 0);

    const finalLocal = await localDb.readAllStoresSnapshot();
    assert.equal(finalLocal.userSettings[0].learnerName, 'Cloud Name Original');
    assert.equal(finalLocal.vocabulary.length, 2); // Both cloud & local copy preserved!

    const verify = await verifyMigrationIntegrity({ userId, localDb, transport });
    assert.equal(verify.verified, true);
    assert.equal(verify.totalCloudRecords, 3);
  } finally {
    await srv.close();
  }
});

test('Prompt 8 (11 & 12) Backup/Restore compatibility + Cross-user isolation & verification', async () => {
  const srv = await startMigrationTestServer();
  try {
    const userA = await registerUserSession(srv.baseUrl, 'ownerA@example.com', 'Owner A');
    const userB = await registerUserSession(srv.baseUrl, 'ownerB@example.com', 'Owner B');

    const populated = buildPopulatedAll12Stores(16 * 1024);
    const dbA = new InMemoryMigrationDbBridge(populated);
    const metaA = new InMemorySyncMetaStore();

    // 1. Export full backup, inspect, safe-merge restore into empty DB, then migrate
    const exportRes = await dbA.exportFullBackup();
    const rawJson = await exportRes.blob.text();
    const restoredDb = new InMemoryMigrationDbBridge();
    const inspection = await inspectAndValidateBackup(
      rawJson,
      { fileName: exportRes.fileName, fileSizeBytes: exportRes.fileSizeBytes },
      await restoredDb.readAllStoresSnapshot()
    );
    assert.equal(inspection.valid, true);
    assert.ok(inspection.reconstructedStores);

    const mergePlan = computeSafeMergePlan(
      inspection.reconstructedStores,
      await restoredDb.readAllStoresSnapshot()
    );
    restoredDb.replaceAll(mergePlan.toInsert);

    const { receipt } = await createAndVerifyMigrationBackup({
      userId: userA.userId,
      localDb: restoredDb,
      metaStore: metaA,
    });
    const runnerA = new DataMigrationRunner({
      userId: userA.userId,
      localDb: restoredDb,
      metaStore: metaA,
      transport: userA.transport,
    });
    const resA = await runnerA.runMigration({ verifiedBackup: receipt });
    assert.equal(resA.status, 'completed');

    // Verify User A ownership & full parity
    const verifyA = await verifyMigrationIntegrity({
      userId: userA.userId,
      localDb: restoredDb,
      transport: userA.transport,
    });
    assert.equal(verifyA.verified, true);
    assert.equal(verifyA.ownerVerified, true);

    // 2. Verify User B cannot see any of User A's migrated records or media
    const verifyB = await verifyMigrationIntegrity({
      userId: userB.userId,
      localDb: new InMemoryMigrationDbBridge(),
      transport: userB.transport,
    });
    assert.equal(verifyB.totalCloudRecords, 0);
    assert.equal(verifyB.mediaVerifiedCount, 0);
    assert.equal(verifyB.ownerVerified, true);
  } finally {
    await srv.close();
  }
});
