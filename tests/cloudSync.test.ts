import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import zlib from 'node:zlib';
import express from 'express';
import { createAuthRouters } from '../server/auth/authRoutes.ts';
import { InMemoryAuthRepository } from '../server/auth/authStore.ts';
import { EXPECTED_CLOUD_SCHEMA_TABLES, loadMigrationFiles } from '../server/db/migrations.ts';
import { R2StorageService } from '../server/storage/r2Storage.ts';
import type { R2ClientLike, R2StorageConfig } from '../server/storage/r2Storage.ts';
import { createSyncRouter } from '../server/sync/syncRoutes.ts';
import type { PostgresDatabase } from '../server/db/postgres.ts';
import {
  InMemorySyncRepository,
  PostgresSyncRepository,
  SYNC_STORE_NAMES,
  SyncMediaBlobManager,
} from '../server/sync/syncStore.ts';
import {
  ALL_STORE_NAMES,
  BACKUP_DB_NAME,
  BACKUP_DB_VERSION,
  buildFullBackupFromSnapshot,
  inspectAndValidateBackup,
} from '../src/database/backupEngine.ts';
import type { BackupStoreName, StoreRecordMap } from '../src/database/backupEngine.ts';
import type { RemoteSyncLocalWrite } from '../src/database/db.ts';
import { createDefaultProgress, DEFAULT_USER_SETTINGS } from '../src/database/seed.ts';
import { InMemorySyncMetaStore } from '../src/database/syncMetaDb.ts';
import {
  CloudSyncEngine,
  computeSha256HexFromBytes,
  createFetchSyncTransport,
  isTransientSyncError,
  retryWithExponentialBackoff,
} from '../src/services/syncEngine.ts';
import type { LocalSyncDbBridge, SyncTransport } from '../src/services/syncEngine.ts';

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

class InMemoryLocalDbBridge implements LocalSyncDbBridge {
  private stores: StoreRecordMap;

  constructor(initial?: Partial<StoreRecordMap>) {
    this.stores = {
      ...createEmptyStoreSnapshot(),
      ...(initial ?? {}),
    };
  }

  getStore<K extends BackupStoreName>(storeName: K): StoreRecordMap[K] {
    return this.stores[storeName];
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

  deleteRecord(storeName: BackupStoreName, id: string): void {
    const arr = this.stores[storeName] as Array<{ id: string }>;
    const idx = arr.findIndex((r) => r.id === id);
    if (idx >= 0) arr.splice(idx, 1);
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
      if (w.operation === 'delete') {
        this.deleteRecord(w.storeName, w.recordId);
      } else if (w.record) {
        this.putRecord(
          w.storeName,
          w.record as unknown as StoreRecordMap[typeof w.storeName][number]
        );
      }
    }
  }
}

async function startTestSyncServer(options?: {
  r2Storage?: R2StorageService;
  isProduction?: boolean;
}) {
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ns-sync-test-'));
  const authRepo = new InMemoryAuthRepository();
  const r2Storage =
    options?.r2Storage ??
    new R2StorageService({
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
    isProduction: options?.isProduction ?? false,
    mediaTempDir: tempDir,
  });

  const syncRepo = new InMemorySyncRepository(() => mediaManager.getBackendStatus());
  const runtimeConfig = {
    isProduction: options?.isProduction ?? false,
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
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    tempDir,
    authRepo,
    syncRepo,
    mediaManager,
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

async function registerOrLoginClient(
  baseUrl: string,
  mode: 'register' | 'login',
  creds: { email: string; password: string; displayName?: string; deviceName: string; platform?: string }
): Promise<{ userId: string; accessToken: string }> {
  const endpoint = mode === 'register' ? '/api/auth/register' : '/api/auth/login';
  const res = await fetch(`${baseUrl}${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'NihongoStudio',
    },
    body: JSON.stringify(creds),
  });
  assert.ok(res.ok, `${endpoint} failed with ${res.status}`);
  let data: { user: { id: string }; accessToken: string };
  if (mode === 'register') {
    assert.equal(res.status, 202);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'NihongoStudio' },
      body: JSON.stringify({ email: creds.email, password: creds.password, deviceName: creds.deviceName }),
    });
    assert.equal(login.status, 200, 'Explicit login after registration failed');
    data = (await login.json()) as typeof data;
  } else {
    data = (await res.json()) as typeof data;
  }
  return { userId: data.user.id, accessToken: data.accessToken };
}

function makeAuthenticatedFetch(baseUrl: string, accessToken: string) {
  return (reqPath: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${accessToken}`);
    headers.set('X-Requested-With', 'NihongoStudio');
    return fetch(`${baseUrl}${reqPath}`, { ...init, headers });
  };
}

function buildSample12StoreDataset(): StoreRecordMap {
  const now = '2026-12-01T10:00:00.000Z';
  const audioBytes = new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3, 4, 5, 6, 7, 8]);
  const speakingBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 9, 10, 11, 12]);

  return {
    userSettings: [
      {
        ...DEFAULT_USER_SETTINGS,
        learnerName: 'Laptop Yuki',
        japaneseLevel: 'JLPT N3',
        theme: 'dark',
        defaultPlaybackSpeed: 1.25,
        updatedAt: now,
      },
    ],
    learningMaterials: [
      {
        id: 'mat-1',
        title: 'Kyoto Morning Cafe',
        sourceType: 'audio-file',
        sourceLabel: 'kyoto_cafe.mp3',
        audioFileId: 'audio-1',
        transcriptId: 'tr-1',
        transcriptStatus: 'completed',
        fileName: 'kyoto_cafe.mp3',
        fileSizeBytes: audioBytes.byteLength,
        durationSeconds: 42.5,
        level: 'N3',
        isSample: false,
        lastPlayedPosition: 14.2,
        lastPracticedAt: now,
        createdAt: now,
        lastAccessedAt: now,
      },
    ],
    audioFiles: [
      {
        id: 'audio-1',
        materialId: 'mat-1',
        fileName: 'kyoto_cafe.mp3',
        mimeType: 'audio/mpeg',
        sizeBytes: audioBytes.byteLength,
        durationSeconds: 42.5,
        blob: new Blob([audioBytes], { type: 'audio/mpeg' }),
        createdAt: now,
      },
    ],
    transcripts: [
      {
        id: 'tr-1',
        materialId: 'mat-1',
        language: 'ja',
        timestampsAvailable: true,
        isSample: false,
        createdAt: now,
        sentences: [
          {
            id: 'ts-1',
            sentenceId: 'sent-1',
            transcriptId: 'tr-1',
            index: 0,
            startTime: 0,
            endTime: 4.5,
            timestampsAvailable: true,
            japanese: 'おはようございます。',
            hiragana: 'おはようございます。',
            romaji: 'ohayou gozaimasu.',
            burmese: 'မင်္ဂလာနံနက်ခင်းပါ။',
          },
        ],
      },
    ],
    transcriptSentences: [
      {
        id: 'ts-1',
        sentenceId: 'sent-1',
        transcriptId: 'tr-1',
        index: 0,
        startTime: 0,
        endTime: 4.5,
        timestampsAvailable: true,
        japanese: 'おはようございます。',
        hiragana: 'おはようございます。',
        romaji: 'ohayou gozaimasu.',
        burmese: 'မင်္ဂလာနံနက်ခင်းပါ။',
      },
    ],
    vocabulary: [
      {
        id: 'voc-1',
        word: '同期',
        hiragana: 'どうき',
        kanji: '同期',
        romaji: 'douki',
        burmeseMeaning: 'ထပ်တူညှိခြင်း',
        englishMeaning: 'synchronization',
        exampleSentence: '端末間でデータを同期する。',
        exampleTranslation: 'Sync data across devices.',
        jlptLevel: 'N3',
        tags: ['tech', 'sync'],
        sourceMaterialId: 'mat-1',
        sourceMaterialTitle: 'Kyoto Morning Cafe',
        sourceSentenceId: 'sent-1',
        learned: true,
        reviewCount: 3,
        isSample: false,
        dateAdded: now,
      },
    ],
    practiceSessions: [
      {
        id: 'ps-1',
        type: 'listening',
        materialId: 'mat-1',
        durationSeconds: 180,
        itemsCompleted: 5,
        date: '2026-12-01',
        createdAt: now,
      },
    ],
    shadowingSessions: [
      {
        id: 'ss-1',
        materialId: 'mat-1',
        practiceMode: 'listen-repeat',
        sentencesPracticed: 4,
        durationSeconds: 120,
        lastSentenceIndex: 0,
        createdAt: now,
      },
    ],
    speakingRecordings: [
      {
        id: 'rec-1',
        sentenceId: 'sent-1',
        materialId: 'mat-1',
        targetJapanese: 'おはようございます。',
        recognizedTranscript: 'おはようございます',
        durationSeconds: 2.3,
        blob: new Blob([speakingBytes], { type: 'audio/webm' }),
        mimeType: 'audio/webm',
        mode: 'speaking',
        createdAt: now,
      },
    ],
    learningProgress: [
      {
        ...createDefaultProgress(),
        totalListeningSeconds: 450,
        speakingPracticeCount: 7,
        shadowingPracticeCount: 4,
        vocabularyLearnedCount: 12,
        streakDays: 5,
        todayListeningSeconds: 180,
      },
    ],
    conversationHistory: [
      {
        id: 'conv-1',
        mode: 'Restaurant',
        level: 'Intermediate',
        updatedAt: now,
        messages: [
          {
            id: 'msg-1',
            role: 'assistant',
            japanese: 'いらっしゃいませ。ご注文はお決まりですか。',
            hiragana: 'いらっしゃいませ。ごちゅうもんはおきまりですか。',
            romaji: 'irasshaimase. gochuumon wa okimari desu ka.',
            burmese: 'ကြိုဆိုပါတယ်။ ဘာမှာယူမလဲခင်ဗျာ။',
            createdAt: now,
          },
        ],
      },
    ],
    subtitleProjects: [
      {
        id: 'sub-1',
        title: 'Kyoto Vlog Subtitles',
        videoSourceType: 'none',
        preserveKatakana: true,
        phoneticParticles: true,
        createdAt: now,
        updatedAt: now,
        displaySettings: {
          showJapanese: true,
          showHiragana: true,
          showBurmese: true,
          fontSizePx: 22,
          japaneseColor: '#FFFFFF',
          hiraganaColor: '#FDE68A',
          burmeseColor: '#BFDBFE',
          backgroundOpacity: 0.72,
          position: 'bottom',
          lineSpacing: 1.4,
        },
        unmatchedBurmese: [],
        segments: [
          {
            id: 'seg-1',
            index: 0,
            startTime: 0,
            endTime: 3.2,
            japanese: '今日はいい天気ですね。',
            hiragana: 'きょうはいいてんきですね。',
            burmese: 'ဒီနေ့ ရာသီဥတု ကောင်းတယ်နော်။',
            alignmentStatus: 'matched',
          },
        ],
      },
    ],
  };
}

test('Migration 003 defines sync_entities and sync_media_objects and IndexedDB v3 schema stays exact', async () => {
  const migrations = await loadMigrationFiles();
  const m3 = migrations.find((m) => m.version === 3);
  assert.ok(m3, 'Expected migration 003_cloud_sync_engine.sql');
  assert.match(m3.sql, /CREATE TABLE IF NOT EXISTS public\.sync_entities/i);
  assert.match(m3.sql, /CREATE TABLE IF NOT EXISTS public\.sync_media_objects/i);
  assert.ok(EXPECTED_CLOUD_SCHEMA_TABLES.includes('sync_entities'));
  assert.ok(EXPECTED_CLOUD_SCHEMA_TABLES.includes('sync_media_objects'));

  // Guarantee existing IndexedDB schema contract is untouched
  assert.equal(BACKUP_DB_NAME, 'nihongo_studio_db');
  assert.equal(BACKUP_DB_VERSION, 3);
  assert.equal(ALL_STORE_NAMES.length, 12);
  assert.deepEqual([...ALL_STORE_NAMES].sort(), [...SYNC_STORE_NAMES].sort());
});

test('Full 12-store bidirectional sync between Laptop and Android reconstructs binary media & preserves backup compatibility', async () => {
  const srv = await startTestSyncServer();
  try {
    const laptopAuth = await registerOrLoginClient(srv.baseUrl, 'register', {
      email: 'yuki@example.com',
      password: 'StudyPassword1!',
      displayName: 'Yuki',
      deviceName: 'MacBook Pro',
      platform: 'desktop',
    });

    const laptopDataset = buildSample12StoreDataset();
    const laptopDb = new InMemoryLocalDbBridge(laptopDataset);
    const laptopMeta = new InMemorySyncMetaStore();
    const laptopEngine = new CloudSyncEngine({
      userId: laptopAuth.userId,
      transport: createFetchSyncTransport(makeAuthenticatedFetch(srv.baseUrl, laptopAuth.accessToken)),
      localDb: laptopDb,
      metaStore: laptopMeta,
      transientBackoffMs: [10, 20],
    });

    // 1. Laptop uploads all 12 stores + binary audio/speaking blobs
    const upRes = await laptopEngine.runBidirectionalSync();
    assert.equal(upRes.ok, true);
    assert.equal(upRes.pushedCount, 12);
    assert.equal(upRes.conflictCount, 0);
    assert.ok(upRes.statusSummary);
    assert.equal(upRes.statusSummary.totalSyncedRecords, 12);
    for (const storeName of ALL_STORE_NAMES) {
      assert.equal(upRes.statusSummary.perStoreCounts[storeName], 1, `Expected 1 synced record in ${storeName}`);
    }

    // 2. Android signs into the same account with fresh untouched default seed
    const androidAuth = await registerOrLoginClient(srv.baseUrl, 'login', {
      email: 'yuki@example.com',
      password: 'StudyPassword1!',
      deviceName: 'Pixel Android',
      platform: 'android',
    });

    const androidDb = new InMemoryLocalDbBridge({
      userSettings: [{ ...DEFAULT_USER_SETTINGS }],
      learningProgress: [createDefaultProgress()],
    });
    const androidMeta = new InMemorySyncMetaStore();
    const androidEngine = new CloudSyncEngine({
      userId: androidAuth.userId,
      transport: createFetchSyncTransport(makeAuthenticatedFetch(srv.baseUrl, androidAuth.accessToken)),
      localDb: androidDb,
      metaStore: androidMeta,
      transientBackoffMs: [10, 20],
    });

    const downRes = await androidEngine.runBidirectionalSync();
    assert.equal(downRes.ok, true);
    assert.equal(downRes.pulledCount, 12);
    assert.equal(downRes.pushedCount, 0);
    assert.equal(downRes.conflictCount, 0);

    const androidSnap = await androidDb.readAllStoresSnapshot();
    assert.equal(androidSnap.userSettings[0]?.learnerName, 'Laptop Yuki');
    assert.equal(androidSnap.userSettings[0]?.defaultPlaybackSpeed, 1.25);
    assert.equal(androidSnap.vocabulary[0]?.word, '同期');
    assert.equal(androidSnap.learningProgress[0]?.streakDays, 5);
    assert.equal(androidSnap.subtitleProjects[0]?.segments.length, 1);

    // Binary Blobs reconstructed byte-for-byte with SHA-256 verification
    const origAudioBytes = new Uint8Array(await laptopDataset.audioFiles[0].blob!.arrayBuffer());
    const androidAudioBytes = new Uint8Array(await androidSnap.audioFiles[0].blob!.arrayBuffer());
    assert.deepEqual(androidAudioBytes, origAudioBytes);

    const origRecBytes = new Uint8Array(await laptopDataset.speakingRecordings[0].blob!.arrayBuffer());
    const androidRecBytes = new Uint8Array(await androidSnap.speakingRecordings[0].blob!.arrayBuffer());
    assert.deepEqual(androidRecBytes, origRecBytes);

    // 3. Full Backup & Restore engine accepts synced Android snapshot cleanly
    const backup = await buildFullBackupFromSnapshot(androidSnap);
    assert.equal(backup.totalRecords, 12);
    assert.equal(backup.totalBinaryFiles, 2);
    const inspection = await inspectAndValidateBackup(
      await backup.blob.text(),
      { fileName: backup.fileName, fileSizeBytes: backup.fileSizeBytes },
      createEmptyStoreSnapshot()
    );
    assert.equal(inspection.valid, true);
    assert.equal(inspection.errors.length, 0);

    // 4. Android adds & modifies offline, then syncs -> Laptop receives changes
    androidDb.putRecord('vocabulary', {
      id: 'voc-android-1',
      word: '練習',
      hiragana: 'れんしゅう',
      kanji: '練習',
      romaji: 'renshuu',
      burmeseMeaning: 'လေ့ကျင့်ခြင်း',
      englishMeaning: 'practice',
      exampleSentence: '毎日日本語を練習します。',
      exampleTranslation: 'Practice Japanese daily.',
      jlptLevel: 'N5',
      tags: ['android-offline'],
      learned: false,
      reviewCount: 1,
      isSample: false,
      dateAdded: '2026-12-02T08:00:00.000Z',
    });
    androidDb.deleteRecord('shadowingSessions', 'ss-1');

    const androidPush = await androidEngine.runBidirectionalSync();
    assert.equal(androidPush.ok, true);
    assert.equal(androidPush.pushedCount, 2);

    const laptopPull = await laptopEngine.runBidirectionalSync();
    assert.equal(laptopPull.ok, true);
    assert.equal(laptopPull.pulledCount, 2);
    const laptopSnapAfter = await laptopDb.readAllStoresSnapshot();
    assert.equal(laptopSnapAfter.vocabulary.length, 2);
    assert.ok(laptopSnapAfter.vocabulary.some((v) => v.word === '練習'));
    assert.equal(laptopSnapAfter.shadowingSessions.length, 0);

    // 5. Idempotent re-sync produces zero redundant writes or conflicts
    const noopLaptop = await laptopEngine.runBidirectionalSync();
    assert.equal(noopLaptop.pulledCount, 0);
    assert.equal(noopLaptop.pushedCount, 0);
    assert.equal(noopLaptop.conflictCount, 0);
  } finally {
    await srv.close();
  }
});

test('Incremental sync pagination, gzip compression, and duplicate/media deduplication', async () => {
  const srv = await startTestSyncServer();
  try {
    const auth = await registerOrLoginClient(srv.baseUrl, 'register', {
      email: 'pager@example.com',
      password: 'StudyPassword1!',
      deviceName: 'Desktop',
    });
    const authedFetch = makeAuthenticatedFetch(srv.baseUrl, auth.accessToken);
    const db = new InMemoryLocalDbBridge();
    const meta = new InMemorySyncMetaStore();

    for (let i = 1; i <= 5; i++) {
      db.putRecord('vocabulary', {
        id: `voc-${i}`,
        word: `単語_${i}_${'あ'.repeat(400)}`,
        hiragana: `たんご${i}`,
        kanji: `単語${i}`,
        romaji: `tango${i}`,
        burmeseMeaning: `Meaning ${i}`,
        exampleSentence: '例文です。'.repeat(20),
        exampleTranslation: 'Example sentence.',
        jlptLevel: 'N4',
        tags: ['batch'],
        learned: false,
        reviewCount: 0,
        isSample: false,
        dateAdded: '2026-12-01T00:00:00.000Z',
      });
    }

    const engine = new CloudSyncEngine({
      userId: auth.userId,
      transport: createFetchSyncTransport(authedFetch),
      localDb: db,
      metaStore: meta,
    });
    const pushRes = await engine.runBidirectionalSync();
    assert.equal(pushRes.pushedCount, 5);

    // Paginated pull (limit=2 -> hasMore true) + gzip compression verification
    const page1Raw = await fetch(`${srv.baseUrl}/api/sync/pull?sinceSeq=0&limit=2`, {
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'Accept-Encoding': 'gzip',
      },
    });
    assert.equal(page1Raw.status, 200);
    const page1Json = (await page1Raw.json()) as {
      changes: Array<{ serverSeq: number }>;
      hasMore: boolean;
      latestSeq: number;
    };
    assert.equal(page1Json.changes.length, 2);
    assert.equal(page1Json.hasMore, true);
    assert.equal(page1Json.latestSeq, 5);

    const page2Raw = await fetch(`${srv.baseUrl}/api/sync/pull?sinceSeq=2&limit=10`, {
      headers: { Authorization: `Bearer ${auth.accessToken}` },
    });
    const page2Json = (await page2Raw.json()) as {
      changes: Array<{ serverSeq: number }>;
      hasMore: boolean;
    };
    assert.equal(page2Json.changes.length, 3);
    assert.equal(page2Json.hasMore, false);

    // Verify raw gzip wire encoding on >2KB response using http.request
    const gzipWire = await new Promise<{ contentEncoding: string | undefined; parsedCount: number }>(
      (resolve, reject) => {
        const req = http.request(
          `${srv.baseUrl}/api/sync/pull?sinceSeq=0&limit=10`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${auth.accessToken}`,
              'Accept-Encoding': 'gzip',
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(Buffer.from(c)));
            res.on('end', () => {
              const raw = Buffer.concat(chunks);
              const inflated = zlib.gunzipSync(raw).toString('utf8');
              const parsed = JSON.parse(inflated) as { changes: unknown[] };
              resolve({
                contentEncoding: res.headers['content-encoding'],
                parsedCount: parsed.changes.length,
              });
            });
          }
        );
        req.on('error', reject);
        req.end();
      }
    );
    assert.equal(gzipWire.contentEncoding, 'gzip');
    assert.equal(gzipWire.parsedCount, 5);

    // Re-pushing exact same payloadHash must deduplicate idempotently without bumping serverSeq
    const firstChange = (await (
      await authedFetch('/api/sync/pull?sinceSeq=0&limit=1')
    ).json()) as { changes: Array<{ storeName: string; recordId: string; payload: Record<string, unknown>; payloadHash: string }> };
    const ch = firstChange.changes[0];
    const rePush = await (
      await authedFetch('/api/sync/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operations: [
            {
              storeName: ch.storeName,
              recordId: ch.recordId,
              operation: 'upsert',
              expectedBaseVersion: 999,
              payload: ch.payload,
              payloadHash: ch.payloadHash,
            },
          ],
        }),
      })
    ).json() as { accepted: Array<{ deduplicated?: boolean; serverSeq: number }>; latestSeq: number };
    assert.equal(rePush.accepted[0]?.deduplicated, true);
    assert.equal(rePush.latestSeq, 5);

    // Media upload deduplication by SHA-256
    const bytes = new Uint8Array([10, 20, 30, 40, 50]);
    const sha = computeSha256HexFromBytes(bytes);
    const up1 = await authedFetch('/api/sync/media/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/webm',
        'x-media-category': 'speaking-recordings',
        'x-record-id': 'rec-dup-1',
        'x-file-name': 'sample.webm',
        'x-mime-type': 'audio/webm',
        'x-content-sha256': sha,
      },
      body: bytes,
    });
    assert.equal(up1.status, 201);
    const up2 = await authedFetch('/api/sync/media/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/webm',
        'x-media-category': 'speaking-recordings',
        'x-record-id': 'rec-dup-2',
        'x-file-name': 'sample.webm',
        'x-mime-type': 'audio/webm',
        'x-content-sha256': sha,
      },
      body: bytes,
    });
    assert.equal(up2.status, 200);
    const up2Json = (await up2.json()) as { deduplicated: boolean };
    assert.equal(up2Json.deduplicated, true);
  } finally {
    await srv.close();
  }
});

test('Concurrent conflict detection (edit-vs-edit, remote-deleted, delete-vs-edit) & Keep Local / Keep Remote / Keep Both resolutions', async () => {
  const srv = await startTestSyncServer();
  try {
    const auth = await registerOrLoginClient(srv.baseUrl, 'register', {
      email: 'conflict@example.com',
      password: 'StudyPassword1!',
      deviceName: 'Laptop',
    });
    const transport = createFetchSyncTransport(makeAuthenticatedFetch(srv.baseUrl, auth.accessToken));

    const laptopDb = new InMemoryLocalDbBridge();
    const laptopMeta = new InMemorySyncMetaStore();
    const laptop = new CloudSyncEngine({
      userId: auth.userId,
      transport,
      localDb: laptopDb,
      metaStore: laptopMeta,
    });

    const androidDb = new InMemoryLocalDbBridge();
    const androidMeta = new InMemorySyncMetaStore();
    const android = new CloudSyncEngine({
      userId: auth.userId,
      transport,
      localDb: androidDb,
      metaStore: androidMeta,
    });

    // Seed 3 vocabulary items on Laptop and pull onto Android so both start in sync at v1
    for (const id of ['v-edit', 'v-remdel', 'v-delved']) {
      laptopDb.putRecord('vocabulary', {
        id,
        word: `Base-${id}`,
        hiragana: 'きほん',
        kanji: '',
        romaji: 'kihon',
        burmeseMeaning: 'Base meaning',
        exampleSentence: '例',
        exampleTranslation: 'Ex',
        jlptLevel: 'N4',
        tags: [],
        learned: false,
        reviewCount: 0,
        isSample: false,
        dateAdded: '2026-12-01T00:00:00.000Z',
      });
    }
    await laptop.runBidirectionalSync();
    await android.runBidirectionalSync();

    // Diverge offline on Android BEFORE Laptop syncs its changes
    androidDb.putRecord('vocabulary', {
      ...(await androidDb.readAllStoresSnapshot()).vocabulary.find((v) => v.id === 'v-edit')!,
      burmeseMeaning: 'Android Edited Meaning',
    });
    androidDb.putRecord('vocabulary', {
      ...(await androidDb.readAllStoresSnapshot()).vocabulary.find((v) => v.id === 'v-remdel')!,
      burmeseMeaning: 'Android Edited Before Remote Delete',
    });
    androidDb.deleteRecord('vocabulary', 'v-delved');

    // Laptop syncs conflicting changes first (v2 on server)
    laptopDb.putRecord('vocabulary', {
      ...(await laptopDb.readAllStoresSnapshot()).vocabulary.find((v) => v.id === 'v-edit')!,
      burmeseMeaning: 'Laptop Edited Meaning',
    });
    laptopDb.deleteRecord('vocabulary', 'v-remdel');
    laptopDb.putRecord('vocabulary', {
      ...(await laptopDb.readAllStoresSnapshot()).vocabulary.find((v) => v.id === 'v-delved')!,
      burmeseMeaning: 'Laptop Edited While Android Deleted',
    });
    await laptop.runBidirectionalSync();

    // Android comes back online and syncs -> MUST detect 3 conflicts without silent overwrite!
    const androidSyncRes = await android.runBidirectionalSync();
    assert.equal(androidSyncRes.conflictCount, 3);
    const conflicts = await androidMeta.listConflicts(auth.userId);
    const byId = new Map(conflicts.map((c) => [c.recordId, c]));
    assert.equal(byId.get('v-edit')?.conflictType, 'edit-vs-edit');
    assert.equal(byId.get('v-remdel')?.conflictType, 'remote-deleted');
    assert.equal(byId.get('v-delved')?.conflictType, 'delete-vs-edit');

    // Verify local edits were NOT silently overwritten on Android
    const preResolveSnap = await androidDb.readAllStoresSnapshot();
    assert.equal(
      preResolveSnap.vocabulary.find((v) => v.id === 'v-edit')?.burmeseMeaning,
      'Android Edited Meaning'
    );
    assert.equal(
      preResolveSnap.vocabulary.find((v) => v.id === 'v-remdel')?.burmeseMeaning,
      'Android Edited Before Remote Delete'
    );
    assert.equal(preResolveSnap.vocabulary.find((v) => v.id === 'v-delved'), undefined);

    // Resolve v-edit with 'keep-both'
    await android.resolveConflict(byId.get('v-edit')!, 'keep-both');
    // Resolve v-remdel with 'keep-local'
    await android.resolveConflict(byId.get('v-remdel')!, 'keep-local');
    // Resolve v-delved with 'keep-remote'
    const finalAndroid = await android.resolveConflict(byId.get('v-delved')!, 'keep-remote');
    assert.equal(finalAndroid.conflictCount, 0);

    // Sync Laptop to converge
    await laptop.runBidirectionalSync();
    const laptopFinal = await laptopDb.readAllStoresSnapshot();
    const androidFinal = await androidDb.readAllStoresSnapshot();

    assert.equal(laptopFinal.vocabulary.length, androidFinal.vocabulary.length);
    assert.equal(
      laptopFinal.vocabulary.find((v) => v.id === 'v-edit')?.burmeseMeaning,
      'Laptop Edited Meaning'
    );
    assert.ok(
      laptopFinal.vocabulary.some(
        (v) => v.id.startsWith('v-edit_copy_') && v.burmeseMeaning === 'Android Edited Meaning'
      ),
      'Expected keep-both duplicate record on both devices'
    );
    assert.equal(
      laptopFinal.vocabulary.find((v) => v.id === 'v-remdel')?.burmeseMeaning,
      'Android Edited Before Remote Delete'
    );
    assert.equal(
      androidFinal.vocabulary.find((v) => v.id === 'v-delved')?.burmeseMeaning,
      'Laptop Edited While Android Deleted'
    );
  } finally {
    await srv.close();
  }
});

test('Failed network sync retries with exponential backoff, and rejects non-transient validation/checksum errors', async () => {
  let attempts = 0;
  const recovered = await retryWithExponentialBackoff(
    async () => {
      attempts += 1;
      if (attempts < 3) {
        const err = new Error('503 Service Unavailable') as Error & { status?: number };
        err.status = 503;
        throw err;
      }
      return 'ok';
    },
    { delaysMs: [5, 10, 15] }
  );
  assert.equal(recovered, 'ok');
  assert.equal(attempts, 3);

  let nonTransientCalls = 0;
  await assert.rejects(
    () =>
      retryWithExponentialBackoff(
        async () => {
          nonTransientCalls += 1;
          const err = new Error('Bad request') as Error & { status?: number };
          err.status = 400;
          throw err;
        },
        { delaysMs: [5, 10] }
      ),
    /Bad request/
  );
  assert.equal(nonTransientCalls, 1);

  // Full CloudSyncEngine recovery test after transient 503 on /api/sync/push
  const srv = await startTestSyncServer();
  try {
    const auth = await registerOrLoginClient(srv.baseUrl, 'register', {
      email: 'retry@example.com',
      password: 'StudyPassword1!',
      deviceName: 'RetryPhone',
    });
    const baseTransport = createFetchSyncTransport(makeAuthenticatedFetch(srv.baseUrl, auth.accessToken));
    let failPushCount = 0;
    const flakyTransport: SyncTransport = {
      async fetchJson(p, init) {
        if (p === '/api/sync/push' && failPushCount === 0) {
          failPushCount += 1;
          const err = new Error('Transient gateway timeout') as Error & { status?: number };
          err.status = 503;
          throw err;
        }
        return baseTransport.fetchJson(p, init);
      },
      uploadBinary: baseTransport.uploadBinary,
      downloadBinary: baseTransport.downloadBinary,
    };

    const db = new InMemoryLocalDbBridge({
      vocabulary: [
        {
          id: 'voc-retry',
          word: '再試行',
          hiragana: 'さいしこう',
          kanji: '再試行',
          romaji: 'saishikou',
          burmeseMeaning: 'Retry',
          exampleSentence: '再試行する',
          exampleTranslation: 'Retry',
          jlptLevel: 'N3',
          tags: [],
          learned: false,
          reviewCount: 0,
          isSample: false,
          dateAdded: '2026-12-01T00:00:00.000Z',
        },
      ],
    });
    const engine = new CloudSyncEngine({
      userId: auth.userId,
      transport: flakyTransport,
      localDb: db,
      metaStore: new InMemorySyncMetaStore(),
      transientBackoffMs: [5, 10],
    });
    const res = await engine.runBidirectionalSync();
    assert.equal(res.ok, true);
    assert.equal(res.pushedCount, 1);
    assert.equal(failPushCount, 1);
  } finally {
    await srv.close();
  }
});

test('Cloudflare R2 storage adapter verifies binary media round-trip, checksum integrity, and strict user isolation', async () => {
  const objectStore = new Map<string, { body: Buffer; contentType: string; sha256: string }>();
  const mockR2Client: R2ClientLike = {
    send: (async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = cmd.constructor?.name;
      const key = String(cmd.input.Key || '');
      if (name === 'PutObjectCommand') {
        const body = Buffer.from(cmd.input.Body as Uint8Array);
        const meta = (cmd.input.Metadata || {}) as Record<string, string>;
        objectStore.set(key, {
          body,
          contentType: String(cmd.input.ContentType || 'audio/mpeg'),
          sha256: meta.sha256 || '',
        });
        return { ETag: '"mock-etag-r2"' };
      }
      if (name === 'GetObjectCommand') {
        const item = objectStore.get(key);
        if (!item) {
          const err = new Error('NoSuchKey') as Error & { name: string };
          err.name = 'NoSuchKey';
          throw err;
        }
        return {
          Body: Readable.from([item.body]),
          ContentLength: item.body.byteLength,
          ContentType: item.contentType,
          ETag: '"mock-etag-r2"',
          Metadata: { sha256: item.sha256 },
        };
      }
      if (name === 'DeleteObjectCommand') {
        objectStore.delete(key);
        return {};
      }
      return {};
    }) as R2ClientLike['send'],
  };

  const r2Config: R2StorageConfig = {
    configured: true,
    partialConfig: false,
    accountId: 'testaccount123',
    bucketName: 'nihongo-studio-private',
    endpoint: 'https://testaccount123.r2.cloudflarestorage.com',
    region: 'auto',
    accessKeyId: 'test_access_key',
    secretAccessKey: 'test_secret_key',
    configError: null,
  };
  const r2Service = new R2StorageService(r2Config, mockR2Client);
  const srv = await startTestSyncServer({ r2Storage: r2Service, isProduction: true });

  try {
    // 1. Unauthenticated access rejected with 401
    const unauth = await fetch(`${srv.baseUrl}/api/sync/status`);
    assert.equal(unauth.status, 401);

    const userA = await registerOrLoginClient(srv.baseUrl, 'register', {
      email: 'alice@example.com',
      password: 'StudyPassword1!',
      deviceName: 'Alice Laptop',
    });
    const userB = await registerOrLoginClient(srv.baseUrl, 'register', {
      email: 'bob@example.com',
      password: 'StudyPassword1!',
      deviceName: 'Bob Phone',
    });

    const fetchA = makeAuthenticatedFetch(srv.baseUrl, userA.accessToken);
    const fetchB = makeAuthenticatedFetch(srv.baseUrl, userB.accessToken);

    // 2. Corrupted upload checksum rejected with 400
    const audioPayload = Buffer.alloc(128 * 1024, 0x5a); // 128 KB binary media
    const badUpload = await fetchA('/api/sync/media/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/mpeg',
        'x-media-category': 'audio-files',
        'x-record-id': 'audio-r2-1',
        'x-file-name': 'lesson.mp3',
        'x-mime-type': 'audio/mpeg',
        'x-content-sha256': '0'.repeat(64),
      },
      body: audioPayload,
    });
    assert.equal(badUpload.status, 400);

    // 3. Valid upload stores directly in Cloudflare R2 (mocked)
    const shaA = crypto.createHash('sha256').update(audioPayload).digest('hex');
    const goodUpload = await fetchA('/api/sync/media/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/mpeg',
        'x-media-category': 'audio-files',
        'x-record-id': 'audio-r2-1',
        'x-file-name': 'lesson.mp3',
        'x-mime-type': 'audio/mpeg',
        'x-content-sha256': shaA,
      },
      body: audioPayload,
    });
    assert.equal(goodUpload.status, 201);
    const uploadJson = (await goodUpload.json()) as {
      media: { r2ObjectKey: string; storageProvider: string; r2Bucket: string };
    };
    assert.equal(uploadJson.media.storageProvider, 'cloudflare-r2');
    assert.equal(uploadJson.media.r2Bucket, 'nihongo-studio-private');
    assert.equal(objectStore.size, 1);

    // 4. User A downloads own binary verified against R2
    const dlA = await fetchA(
      `/api/sync/media/download?objectKey=${encodeURIComponent(uploadJson.media.r2ObjectKey)}`
    );
    assert.equal(dlA.status, 200);
    const dlBuf = Buffer.from(await dlA.arrayBuffer());
    assert.deepEqual(dlBuf, audioPayload);

    // 5. Strict user isolation: User B cannot see or download User A's synced records or R2 binary
    const bobStatus = (await (await fetchB('/api/sync/status')).json()) as {
      totalSyncedRecords: number;
      mediaBackend: string;
    };
    assert.equal(bobStatus.totalSyncedRecords, 0);
    assert.equal(bobStatus.mediaBackend, 'cloudflare-r2');

    const bobPull = (await (await fetchB('/api/sync/pull?sinceSeq=0')).json()) as {
      changes: unknown[];
    };
    assert.equal(bobPull.changes.length, 0);

    const dlB = await fetchB(
      `/api/sync/media/download?objectKey=${encodeURIComponent(uploadJson.media.r2ObjectKey)}`
    );
    assert.equal(dlB.status, 404);

    // 6. Tampering stored R2 bytes triggers server-side SHA-256 verification failure
    const storedEntry = objectStore.get(uploadJson.media.r2ObjectKey)!;
    storedEntry.body[0] ^= 0xff;
    const tamperedDl = await fetchA(
      `/api/sync/media/download?objectKey=${encodeURIComponent(uploadJson.media.r2ObjectKey)}`
    );
    assert.equal(tamperedDl.status, 500);
  } finally {
    await srv.close();
  }
});

test('media upload recovery: metadata success returns the registered object', async () => {
  const srv = await startTestSyncServer();
  try {
    const auth = await registerOrLoginClient(srv.baseUrl, 'register', {
      email: 'media-recovery-success@example.com',
      password: 'StudyPassword1!',
      deviceName: 'Recovery test',
    });
    const fetchAuth = makeAuthenticatedFetch(srv.baseUrl, auth.accessToken);
    const bytes = new Uint8Array([21, 22, 23, 24]);
    const sha = computeSha256HexFromBytes(bytes);
    const response = await fetchAuth('/api/sync/media/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/webm',
        'x-media-category': 'speaking-recordings',
        'x-record-id': 'recovery-success',
        'x-file-name': 'sample.webm',
        'x-mime-type': 'audio/webm',
        'x-content-sha256': sha,
      },
      body: bytes,
    });
    const result = (await response.json()) as { media?: { sha256Checksum: string } };
    assert.equal(response.status, 201);
    assert.equal(result.media?.sha256Checksum, sha);
    assert.equal(srv.syncRepo.mediaReconciliation.length, 0);
  } finally {
    await srv.close();
  }
});

test('media upload recovery: failed metadata registration is pending only after durable reconciliation', async () => {
  const srv = await startTestSyncServer();
  try {
    const auth = await registerOrLoginClient(srv.baseUrl, 'register', {
      email: 'media-recovery-pending@example.com',
      password: 'StudyPassword1!',
      deviceName: 'Recovery test',
    });
    const registerMedia = srv.syncRepo.registerMediaObject.bind(srv.syncRepo);
    srv.syncRepo.registerMediaObject = async () => { throw new Error('synthetic metadata failure'); };
    srv.mediaManager.deleteUploadedMediaObject = async () => { throw new Error('synthetic cleanup failure'); };
    const fetchAuth = makeAuthenticatedFetch(srv.baseUrl, auth.accessToken);
    const bytes = new Uint8Array([31, 32, 33]);
    const sha = computeSha256HexFromBytes(bytes);
    const response = await fetchAuth('/api/sync/media/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/webm',
        'x-media-category': 'speaking-recordings',
        'x-record-id': 'recovery-pending',
        'x-file-name': 'sample.webm',
        'x-mime-type': 'audio/webm',
        'x-content-sha256': sha,
      },
      body: bytes,
    });
    const result = (await response.json()) as { code?: string };
    assert.equal(response.status, 500);
    assert.equal(result.code, 'MEDIA_RECONCILIATION_PENDING');
    assert.equal(srv.syncRepo.mediaReconciliation.length, 1);
    assert.equal(srv.syncRepo.mediaReconciliation[0].sha256Checksum, sha);
    assert.equal(srv.syncRepo.mediaReconciliation[0].category, 'speaking-recordings');
    assert.equal(isTransientSyncError({ status: 500, code: 'MEDIA_RECONCILIATION_PENDING' }), false);
    srv.syncRepo.registerMediaObject = registerMedia;
  } finally {
    await srv.close();
  }
});

test('media upload recovery: failed reconciliation returns actionable terminal error without automatic re-upload retry', async () => {
  const srv = await startTestSyncServer();
  try {
    const auth = await registerOrLoginClient(srv.baseUrl, 'register', {
      email: 'media-recovery-failure@example.com',
      password: 'StudyPassword1!',
      deviceName: 'Recovery test',
    });
    let uploadCalls = 0;
    const upload = srv.mediaManager.uploadMediaBuffer.bind(srv.mediaManager);
    srv.mediaManager.uploadMediaBuffer = async (input) => {
      uploadCalls += 1;
      return upload(input);
    };
    srv.syncRepo.registerMediaObject = async () => { throw new Error('synthetic metadata failure'); };
    srv.syncRepo.findMediaByKeyOrSha256 = async () => { throw new Error('synthetic ambiguous database outcome'); };
    srv.syncRepo.recordMediaReconciliation = async () => { throw new Error('synthetic reconciliation failure'); };

    const transport = createFetchSyncTransport(
      makeAuthenticatedFetch(srv.baseUrl, auth.accessToken),
    );
    const bytes = new Uint8Array([41, 42, 43, 44]);
    const sha = computeSha256HexFromBytes(bytes);
    const uploadAttempt = () => transport.uploadBinary({
      category: 'speaking-recordings',
      recordId: 'recovery-failure',
      fileName: 'sample.webm',
      mimeType: 'audio/webm',
      sha256Checksum: sha,
      blob: new Blob([bytes], { type: 'audio/webm' }),
    });
    await assert.rejects(
      () => retryWithExponentialBackoff(uploadAttempt, { delaysMs: [1, 1] }),
      (error: Error & { status?: number; code?: string; recovery?: { objectKey: string; sha256Checksum: string; category: string } }) => {
        assert.equal(error.status, 500);
        assert.equal(error.code, 'MEDIA_RECOVERY_PERSISTENCE_FAILED');
        assert.equal(error.recovery?.sha256Checksum, sha);
        assert.equal(error.recovery?.category, 'speaking-recordings');
        assert.ok(error.recovery?.objectKey.startsWith(`users/${auth.userId}/speaking-recordings/recovery-failure/`));
        return true;
      },
    );
    assert.equal(uploadCalls, 1, 'terminal recovery persistence failure must not trigger an automatic duplicate upload');
    assert.equal(srv.syncRepo.mediaReconciliation.length, 0);
    assert.equal(isTransientSyncError({ status: 500, code: 'MEDIA_RECOVERY_PERSISTENCE_FAILED' }), false);
  } finally {
    await srv.close();
  }
});

test('PostgreSQL media registration returns the canonical persisted object key', async () => {
  const storedRow = {
    id: 'med_existing',
    user_id: 'user_synthetic',
    sha256_checksum: 'a'.repeat(64),
    category: 'speaking-recordings' as const,
    file_name: 'canonical.webm',
    mime_type: 'audio/webm',
    size_bytes: 4,
    storage_provider: 'cloudflare-r2' as const,
    r2_bucket: 'test-bucket',
    r2_object_key: 'users/user_synthetic/speaking-recordings/record/canonical.webm',
    etag: 'canonical-etag',
    upload_status: 'uploaded' as const,
    created_at: new Date(0),
  };
  let capturedSql = '';
  const fakeDb = {
    query: async (sql: string) => {
      capturedSql = sql;
      return { rows: [storedRow], rowCount: 1 };
    },
  } as unknown as PostgresDatabase;
  const repo = new PostgresSyncRepository(fakeDb, () => ({ mediaBackend: 'cloudflare-r2', r2Configured: true }));
  const result = await repo.registerMediaObject({
    userId: 'user_synthetic',
    sha256Checksum: 'a'.repeat(64),
    category: 'speaking-recordings',
    fileName: 'new-attempt.webm',
    mimeType: 'audio/webm',
    sizeBytes: 4,
    storageProvider: 'cloudflare-r2',
    r2Bucket: 'test-bucket',
    r2ObjectKey: 'users/user_synthetic/speaking-recordings/record/new-attempt.webm',
    etag: 'new-etag',
  });
  assert.match(capturedSql, /RETURNING[\s\S]*r2_object_key/i);
  assert.equal(result.id, 'med_existing');
  assert.equal(result.r2ObjectKey, storedRow.r2_object_key);
  assert.equal(result.etag, 'canonical-etag');
});

test('concurrent same-media uploads retain one canonical object and clean up the loser', async () => {
  const srv = await startTestSyncServer();
  try {
    const auth = await registerOrLoginClient(srv.baseUrl, 'register', {
      email: 'concurrent-media@example.com',
      password: 'StudyPassword1!',
      deviceName: 'Concurrent upload test',
    });
    const fetchAuth = makeAuthenticatedFetch(srv.baseUrl, auth.accessToken);
    const originalFind = srv.syncRepo.findMediaBySha256.bind(srv.syncRepo);
    let initialChecks = 0;
    let releaseAllChecks!: () => void;
    const allChecks = new Promise<void>((resolve) => { releaseAllChecks = resolve; });
    srv.syncRepo.findMediaBySha256 = async (...args) => {
      if (initialChecks < 4) {
        initialChecks += 1;
        if (initialChecks === 4) releaseAllChecks();
        await allChecks;
        return null;
      }
      return originalFind(...args);
    };

    const uploadedKeys: string[] = [];
    const deletedKeys: string[] = [];
    const originalUpload = srv.mediaManager.uploadMediaBuffer.bind(srv.mediaManager);
    const originalDelete = srv.mediaManager.deleteUploadedMediaObject.bind(srv.mediaManager);
    srv.mediaManager.uploadMediaBuffer = async (input) => {
      const result = await originalUpload(input);
      uploadedKeys.push(result.r2ObjectKey);
      return result;
    };
    srv.mediaManager.deleteUploadedMediaObject = async (provider, key) => {
      deletedKeys.push(key);
      return originalDelete(provider, key);
    };

    const bytes = new Uint8Array([121, 122, 123, 124]);
    const sha = computeSha256HexFromBytes(bytes);
    const makeRequest = () => fetchAuth('/api/sync/media/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/webm',
        'x-media-category': 'speaking-recordings',
        'x-record-id': 'concurrent-record',
        'x-file-name': 'concurrent.webm',
        'x-mime-type': 'audio/webm',
        'x-content-sha256': sha,
      },
      body: bytes,
    });
    const responses = await Promise.all([makeRequest(), makeRequest(), makeRequest(), makeRequest()]);
    const bodies = await Promise.all(responses.map((res) => res.json())) as Array<{
      deduplicated: boolean;
      media: { r2ObjectKey: string; sha256Checksum: string };
    }>;
    assert.deepEqual(responses.map((res) => res.status).sort(), [200, 200, 200, 201]);
    assert.equal(uploadedKeys.length, 4);
    assert.equal(deletedKeys.length, 3);
    assert.ok(uploadedKeys.includes(bodies[0].media.r2ObjectKey));
    assert.ok(bodies.every((body) => body.media.r2ObjectKey === bodies[0].media.r2ObjectKey));
    assert.ok(bodies.every((body) => body.media.sha256Checksum === sha));
    assert.ok(deletedKeys.every((key) => key !== bodies[0].media.r2ObjectKey));
    assert.equal(bodies.filter((body) => body.deduplicated).length, 3);

    const canonical = await srv.syncRepo.findMediaBySha256(auth.userId, sha, 'speaking-recordings');
    assert.equal(canonical?.r2ObjectKey, bodies[0].media.r2ObjectKey);
    assert.equal(srv.syncRepo.mediaReconciliation.length, 0);
  } finally {
    await srv.close();
  }
});

test('duplicate cleanup failure is durably reconciled without touching the canonical object, and retry remains safe', async () => {
  const srv = await startTestSyncServer();
  try {
    const auth = await registerOrLoginClient(srv.baseUrl, 'register', {
      email: 'cleanup-reconcile@example.com',
      password: 'StudyPassword1!',
      deviceName: 'Cleanup test',
    });
    const fetchAuth = makeAuthenticatedFetch(srv.baseUrl, auth.accessToken);
    const originalFind = srv.syncRepo.findMediaBySha256.bind(srv.syncRepo);
    let checks = 0;
    let releaseChecks!: () => void;
    const barrier = new Promise<void>((resolve) => { releaseChecks = resolve; });
    srv.syncRepo.findMediaBySha256 = async (...args) => {
      if (checks < 2) {
        checks += 1;
        if (checks === 2) releaseChecks();
        await barrier;
        return null;
      }
      return originalFind(...args);
    };

    const uploaded: Array<{
      r2ObjectKey: string;
      storageProvider: 'cloudflare-r2' | 'local-preview';
      r2Bucket: string | null;
      sha256Checksum: string;
      etag: string | null;
      sizeBytes: number;
      mimeType: string;
    }> = [];
    const deleted: string[] = [];
    const originalUpload = srv.mediaManager.uploadMediaBuffer.bind(srv.mediaManager);
    srv.mediaManager.uploadMediaBuffer = async (input) => {
      const result = await originalUpload(input);
      uploaded.push(result);
      return result;
    };
    srv.mediaManager.deleteUploadedMediaObject = async (_provider, key) => {
      deleted.push(key);
      throw new Error('synthetic R2 cleanup failure');
    };

    const bytes = new Uint8Array([141, 142, 143, 144]);
    const sha = computeSha256HexFromBytes(bytes);
    const makeRequest = () => fetchAuth('/api/sync/media/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/webm',
        'x-media-category': 'speaking-recordings',
        'x-record-id': 'cleanup-race',
        'x-file-name': 'cleanup-race.webm',
        'x-mime-type': 'audio/webm',
        'x-content-sha256': sha,
      },
      body: bytes,
    });
    const responses = await Promise.all([makeRequest(), makeRequest()]);
    const bodies = await Promise.all(responses.map((res) => res.json())) as Array<{
      deduplicated: boolean;
      media: { r2ObjectKey: string; sha256Checksum: string };
    }>;
    assert.deepEqual(responses.map((res) => res.status).sort(), [200, 201]);
    const canonicalKey = bodies[0].media.r2ObjectKey;
    const orphanKey = uploaded.find((item) => item.r2ObjectKey !== canonicalKey)?.r2ObjectKey;
    assert.ok(orphanKey);
    assert.deepEqual(deleted, [orphanKey]);
    assert.equal(srv.syncRepo.mediaReconciliation.length, 1);
    assert.equal(srv.syncRepo.mediaReconciliation[0].objectKey, orphanKey);
    assert.equal(srv.syncRepo.mediaReconciliation[0].userId, auth.userId);
    assert.equal(srv.syncRepo.mediaReconciliation[0].sha256Checksum, sha);

    const toMetadata = (item: (typeof uploaded)[number], id: string) => ({
      id, userId: auth.userId, sha256Checksum: item.sha256Checksum,
      category: 'speaking-recordings' as const, fileName: 'cleanup-race.webm',
      mimeType: item.mimeType, sizeBytes: item.sizeBytes,
      storageProvider: item.storageProvider, r2Bucket: item.r2Bucket,
      r2ObjectKey: item.r2ObjectKey, etag: item.etag,
      uploadStatus: 'uploaded' as const, createdAt: new Date(0).toISOString(),
    });
    const canonicalUpload = uploaded.find((item) => item.r2ObjectKey === canonicalKey)!;
    const orphanUpload = uploaded.find((item) => item.r2ObjectKey === orphanKey)!;
    const canonicalBytes = await srv.mediaManager.downloadMediaBuffer(toMetadata(canonicalUpload, 'canonical'));
    const orphanBytes = await srv.mediaManager.downloadMediaBuffer(toMetadata(orphanUpload, 'orphan'));
    assert.deepEqual([...canonicalBytes.buffer], [...bytes]);
    assert.deepEqual([...orphanBytes.buffer], [...bytes], 'failed cleanup leaves only the exact loser available for reconciliation');

    const retry = await makeRequest();
    const retryBody = await retry.json() as { deduplicated: boolean; media: { r2ObjectKey: string } };
    assert.equal(retry.status, 200);
    assert.equal(retryBody.deduplicated, true);
    assert.equal(retryBody.media.r2ObjectKey, canonicalKey);
    assert.equal(uploaded.length, 2, 'retry must not create a third object');
    assert.equal(deleted.length, 1, 'retry must not delete the referenced canonical object');
    const canonicalStillReadable = await srv.mediaManager.downloadMediaBuffer(toMetadata(canonicalUpload, 'canonical-after-retry'));
    assert.deepEqual([...canonicalStillReadable.buffer], [...bytes]);
  } finally {
    await srv.close();
  }
});

test('reconciliation failure is explicit; user and checksum scopes keep unrelated objects independent', async () => {
  const srv = await startTestSyncServer();
  try {
    const alice = await registerOrLoginClient(srv.baseUrl, 'register', {
      email: 'cleanup-failure-alice@example.com', password: 'StudyPassword1!', deviceName: 'A',
    });
    const bob = await registerOrLoginClient(srv.baseUrl, 'register', {
      email: 'cleanup-failure-bob@example.com', password: 'StudyPassword1!', deviceName: 'B',
    });
    const fetchAlice = makeAuthenticatedFetch(srv.baseUrl, alice.accessToken);
    const fetchBob = makeAuthenticatedFetch(srv.baseUrl, bob.accessToken);
    const originalFind = srv.syncRepo.findMediaBySha256.bind(srv.syncRepo);
    let checks = 0;
    let releaseChecks!: () => void;
    const barrier = new Promise<void>((resolve) => { releaseChecks = resolve; });
    srv.syncRepo.findMediaBySha256 = async (...args) => {
      if (checks < 2) {
        checks += 1;
        if (checks === 2) releaseChecks();
        await barrier;
        return null;
      }
      return originalFind(...args);
    };
    const uploads: Array<{ userId: string; r2ObjectKey: string; sha256Checksum: string; buffer: Buffer }> = [];
    const originalUpload = srv.mediaManager.uploadMediaBuffer.bind(srv.mediaManager);
    srv.mediaManager.uploadMediaBuffer = async (input) => {
      const result = await originalUpload(input);
      uploads.push({ userId: input.userId, r2ObjectKey: result.r2ObjectKey, sha256Checksum: result.sha256Checksum, buffer: Buffer.from(input.buffer) });
      return result;
    };
    let cleanupCalls = 0;
    srv.mediaManager.deleteUploadedMediaObject = async () => {
      cleanupCalls += 1;
      throw new Error('synthetic cleanup failure');
    };
    const originalReconcile = srv.syncRepo.recordMediaReconciliation.bind(srv.syncRepo);
    srv.syncRepo.recordMediaReconciliation = async () => { throw new Error('synthetic reconciliation failure'); };

    const sameBytes = new Uint8Array([151, 152, 153]);
    const sameSha = computeSha256HexFromBytes(sameBytes);
    const makeAliceRequest = () => fetchAlice('/api/sync/media/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/webm', 'x-media-category': 'speaking-recordings',
        'x-record-id': 'cleanup-uncertain', 'x-file-name': 'same.webm',
        'x-mime-type': 'audio/webm', 'x-content-sha256': sameSha,
      },
      body: sameBytes,
    });
    const raced = await Promise.all([makeAliceRequest(), makeAliceRequest()]);
    const racedBodies = await Promise.all(raced.map((res) => res.json())) as Array<{
      deduplicated?: boolean;
      media?: { r2ObjectKey: string };
      code?: string;
      recovery?: { objectKey: string; sha256Checksum: string };
    }>;
    assert.deepEqual(raced.map((res) => res.status).sort(), [201, 500]);
    const failureIndex = raced.findIndex((res) => res.status === 500);
    assert.equal(racedBodies[failureIndex].code, 'MEDIA_RECOVERY_PERSISTENCE_FAILED');
    const failureObjectKey = racedBodies[failureIndex].recovery?.objectKey;
    assert.ok(failureObjectKey);
    assert.equal(racedBodies[failureIndex].recovery?.sha256Checksum, sameSha);
    const canonicalKey = racedBodies.find((body) => body.media)?.media?.r2ObjectKey;
    assert.ok(canonicalKey);
    assert.notEqual(failureObjectKey, canonicalKey);
    assert.equal(cleanupCalls, 1);
    assert.equal(srv.syncRepo.mediaReconciliation.length, 0);

    // A retry after uncertain cleanup finds the canonical metadata first and
    // must not attempt deletion or create another object.
    srv.syncRepo.recordMediaReconciliation = originalReconcile;
    const retry = await makeAliceRequest();
    assert.equal(retry.status, 200);
    assert.equal(cleanupCalls, 1);
    assert.equal(uploads.length, 2);

    const aliceKey = canonicalKey!;
    const bobUpload = await fetchBob('/api/sync/media/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/webm', 'x-media-category': 'speaking-recordings',
        'x-record-id': 'same-bytes-bob', 'x-file-name': 'same.webm',
        'x-mime-type': 'audio/webm', 'x-content-sha256': sameSha,
      },
      body: sameBytes,
    });
    assert.equal(bobUpload.status, 201, 'same checksum under another account is an independent object');
    const bobBody = await bobUpload.json() as { media: { r2ObjectKey: string; userId: string } };
    assert.notEqual(bobBody.media.r2ObjectKey, aliceKey);
    assert.equal(bobBody.media.userId, bob.userId);

    const otherBytes = new Uint8Array([161, 162, 163]);
    const otherSha = computeSha256HexFromBytes(otherBytes);
    const aliceOther = await fetchAlice('/api/sync/media/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/webm', 'x-media-category': 'speaking-recordings',
        'x-record-id': 'different-checksum', 'x-file-name': 'other.webm',
        'x-mime-type': 'audio/webm', 'x-content-sha256': otherSha,
      },
      body: otherBytes,
    });
    assert.equal(aliceOther.status, 201, 'different checksums remain independent');
    const aliceOtherBody = await aliceOther.json() as { media: { r2ObjectKey: string; sha256Checksum: string } };
    assert.notEqual(aliceOtherBody.media.r2ObjectKey, aliceKey);
    assert.equal(aliceOtherBody.media.sha256Checksum, otherSha);

    const bobCannotReadAlice = await fetchBob(`/api/sync/media/download?objectKey=${encodeURIComponent(aliceKey)}`);
    assert.equal(bobCannotReadAlice.status, 404);
    const aliceCanonical = await srv.syncRepo.findMediaBySha256(alice.userId, sameSha, 'speaking-recordings');
    assert.equal(aliceCanonical?.r2ObjectKey, aliceKey);
    assert.equal(uploads.filter((item) => item.userId === alice.userId && item.sha256Checksum === sameSha).length, 2);
    assert.equal(uploads.filter((item) => item.userId === bob.userId && item.sha256Checksum === sameSha).length, 1);
    assert.equal(uploads.filter((item) => item.sha256Checksum === otherSha).length, 1);
  } finally {
    await srv.close();
  }
});
