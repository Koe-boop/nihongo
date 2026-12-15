import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { createAuthRouters } from "../server/auth/authRoutes.ts";
import { InMemoryAuthRepository } from "../server/auth/authStore.ts";
import { R2StorageService } from "../server/storage/r2Storage.ts";
import { createSyncRouter } from "../server/sync/syncRoutes.ts";
import {
  InMemorySyncRepository,
  SyncMediaBlobManager,
} from "../server/sync/syncStore.ts";
import {
  ALL_STORE_NAMES,
  buildFullBackupFromSnapshot,
  computeSafeMergePlan,
  inspectAndValidateBackup,
} from "../src/database/backupEngine.ts";
import type {
  BackupStoreName,
  StoreRecordMap,
} from "../src/database/backupEngine.ts";
import type { RemoteSyncLocalWrite } from "../src/database/db.ts";
import {
  createDefaultProgress,
  DEFAULT_USER_SETTINGS,
} from "../src/database/seed.ts";
import { InMemorySyncMetaStore } from "../src/database/syncMetaDb.ts";
import {
  CloudSyncEngine,
  buildCanonicalPayloadForHash,
  computeRecordPayloadHash,
  computeSha256HexFromBlob,
  computeSha256HexFromBytes,
  createFetchSyncTransport,
} from "../src/services/syncEngine.ts";
import type {
  LocalSyncDbBridge,
  SyncTransport,
} from "../src/services/syncEngine.ts";
import { runSyncIntegrityDiagnostic } from "../src/services/syncIntegrity.ts";
import type { ServerSyncIntegritySummary, SyncConflictRecord } from "../src/types/index.ts";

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

  putRecord<K extends BackupStoreName>(
    storeName: K,
    record: StoreRecordMap[K][number],
  ): void {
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

  replaceAll(next: StoreRecordMap): void {
    this.stores = next;
  }

  async readAllStoresSnapshot(): Promise<StoreRecordMap> {
    const out = createEmptyStoreSnapshot();
    for (const storeName of ALL_STORE_NAMES) {
      const list = this.stores[storeName] as unknown[];
      (out[storeName] as unknown[]) = list.map((item) => {
        if (!item || typeof item !== "object") return item;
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
      if (w.operation === "delete") {
        this.deleteRecord(w.storeName, w.recordId);
      } else if (w.record) {
        this.putRecord(
          w.storeName,
          w.record as unknown as StoreRecordMap[typeof w.storeName][number],
        );
      }
    }
  }

  async applyRemoteSyncWritesConditionally(
    writes: RemoteSyncLocalWrite[],
    expectedHashes: Map<string, string | null>,
    incomingHashes: Map<string, string>,
    isUnchanged: (
      storeName: BackupStoreName,
      currentRecord: Record<string, unknown> | undefined,
      expectedHash: string | null,
      incomingHash: string,
    ) => boolean,
  ): Promise<Map<string, Record<string, unknown> | undefined>> {
    const writesByKey = new Map(
      writes.map((write) => [`${write.storeName}::${write.recordId}`, write]),
    );
    const keys = new Set([...expectedHashes.keys(), ...writesByKey.keys()]);
    const skipped = new Map<string, Record<string, unknown> | undefined>();

    for (const key of keys) {
      const write = writesByKey.get(key);
      const separator = key.indexOf("::");
      const storeName = (write?.storeName ??
        key.slice(0, separator)) as BackupStoreName;
      const recordId = write?.recordId ?? key.slice(separator + 2);
      const currentRecord = this.stores[storeName].find(
        (record) => record.id === recordId,
      ) as unknown as Record<string, unknown> | undefined;

      if (
        expectedHashes.has(key) &&
        !isUnchanged(
          storeName,
          currentRecord,
          expectedHashes.get(key) ?? null,
          incomingHashes.get(key) ?? "",
        )
      ) {
        skipped.set(key, currentRecord);
        continue;
      }

      if (!write) continue;
      if (write.operation === "delete") {
        this.deleteRecord(write.storeName, write.recordId);
      } else if (write.record) {
        if (write.storeName === "transcripts") {
          const incoming = write.record;
          const owner = this.stores.transcripts.find(
            (record) =>
              record.materialId === incoming.materialId &&
              record.id !== incoming.id,
          );
          if (owner) {
            skipped.set(
              key,
              owner as unknown as Record<string, unknown>,
            );
            continue;
          }
        }
        this.putRecord(
          write.storeName,
          write.record as unknown as StoreRecordMap[typeof write.storeName][number],
        );
      }
    }
    return skipped;
  }

}

async function startHardeningServer() {
  const tempDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "ns-hardening-"),
  );
  const authRepo = new InMemoryAuthRepository();
  const r2Storage = new R2StorageService({
    configured: false,
    partialConfig: false,
    accountId: null,
    bucketName: null,
    endpoint: null,
    region: "auto",
    accessKeyId: null,
    secretAccessKey: null,
    configError: null,
  });
  const mediaManager = new SyncMediaBlobManager({
    r2Storage,
    isProduction: false,
    mediaTempDir: tempDir,
  });
  const syncRepo = new InMemorySyncRepository(() =>
    mediaManager.getBackendStatus(),
  );
  const runtimeConfig = {
    isProduction: false,
    appUrl: "http://127.0.0.1",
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

  app.use("/api/auth", authRouter);
  app.use("/api/sync", syncRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    syncRepo,
    mediaManager,
    close: async () => {
      stopRateLimiters();
      stopSyncRateLimiters();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    },
  };
}

async function registerUser(
  baseUrl: string,
  email: string,
  deviceName = "Laptop",
): Promise<{ userId: string; accessToken: string }> {
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "NihongoStudio",
    },
    body: JSON.stringify({
      email,
      password: "StudyPassword1!",
      displayName: email.split("@")[0],
      deviceName,
    }),
  });
  assert.equal(res.status, 202, `Register failed: ${res.status}`);
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "NihongoStudio" },
    body: JSON.stringify({ email, password: "StudyPassword1!", deviceName }),
  });
  assert.equal(login.status, 200, "Explicit login after registration failed");
  const body = (await login.json()) as {
    user: { id: string };
    accessToken: string;
  };
  return { userId: body.user.id, accessToken: body.accessToken };
}

function makeAuthedFetch(baseUrl: string, token: string) {
  return (reqPath: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    headers.set("X-Requested-With", "NihongoStudio");
    return fetch(`${baseUrl}${reqPath}`, { ...init, headers });
  };
}

function makeVocab(id: string, word: string, meaning: string) {
  return {
    id,
    word,
    hiragana: "たんご",
    kanji: word,
    romaji: "tango",
    burmeseMeaning: meaning,
    englishMeaning: meaning,
    exampleSentence: `${word}の例文です。`,
    exampleTranslation: `Example for ${word}`,
    jlptLevel: "N4" as const,
    tags: ["hardening"],
    learned: false,
    reviewCount: 0,
    isSample: false,
    dateAdded: "2026-12-01T00:00:00.000Z",
  };
}

test("Streaming chunked Blob SHA-256 matches full-buffer SHA-256 across >512 KB binary payloads", async () => {
  const largeBytes = new Uint8Array(640 * 1024); // > 2 x 256 KB chunks
  for (let i = 0; i < largeBytes.length; i++) {
    largeBytes[i] = (i * 31) & 0xff;
  }
  const directHash = computeSha256HexFromBytes(largeBytes);
  const blobHash = await computeSha256HexFromBlob(
    new Blob([largeBytes], { type: "audio/mpeg" }),
  );
  assert.equal(blobHash, directHash);
});

test("Offline changes survive simulated browser refresh/restart and interrupted multi-page pulls resume from saved cursor", async () => {
  const srv = await startHardeningServer();
  try {
    const auth = await registerUser(srv.baseUrl, "offline-restart@example.com");
    const baseTransport = createFetchSyncTransport(
      makeAuthedFetch(srv.baseUrl, auth.accessToken),
    );

    // Seed 135 records (>100 SYNC_PULL_PAGE_LIMIT) from Device A into Cloud
    const deviceADb = new InMemoryLocalDbBridge();
    for (let i = 1; i <= 135; i++) {
      deviceADb.putRecord(
        "vocabulary",
        makeVocab(`v-${String(i).padStart(3, "0")}`, `語${i}`, `M${i}`),
      );
    }
    const deviceA = new CloudSyncEngine({
      userId: auth.userId,
      transport: baseTransport,
      localDb: deviceADb,
      metaStore: new InMemorySyncMetaStore(),
      transientBackoffMs: [5, 10],
    });
    const upRes = await deviceA.runBidirectionalSync();
    assert.equal(upRes.pushedCount, 135);

    // Device B experiences interrupted pull on page 2 AFTER page 1 (100 records) commits
    const deviceBDb = new InMemoryLocalDbBridge();
    const deviceBMeta = new InMemorySyncMetaStore();
    let pullCalls = 0;
    const flakyPullTransport: SyncTransport = {
      async fetchJson(p, init) {
        if (p.startsWith("/api/sync/pull")) {
          pullCalls += 1;
          if (pullCalls === 2) {
            const err = new Error(
              "Simulated Android network drop on page 2",
            ) as Error & {
              status?: number;
            };
            err.status = 404; // Non-retryable inside cycle so outer caller observes mid-pull failure
            throw err;
          }
        }
        return baseTransport.fetchJson(p, init);
      },
      uploadBinary: baseTransport.uploadBinary,
      downloadBinary: baseTransport.downloadBinary,
    };

    const deviceBFlaky = new CloudSyncEngine({
      userId: auth.userId,
      transport: flakyPullTransport,
      localDb: deviceBDb,
      metaStore: deviceBMeta,
      transientBackoffMs: [5],
    });
    await assert.rejects(() => deviceBFlaky.runBidirectionalSync(), /page 2/);

    // Verify page 1 records AND checkpoint seq 100 are already persisted safely
    const midSnap = await deviceBDb.readAllStoresSnapshot();
    assert.equal(midSnap.vocabulary.length, 100);
    const midCheckpoint = await deviceBMeta.getCheckpoint(auth.userId);
    assert.equal(midCheckpoint?.lastSyncedSeq, 100);

    // Device B also edits a local item while offline & survives a "browser restart" (new engine instance over same stores)
    deviceBDb.putRecord(
      "vocabulary",
      makeVocab("v-offline-new", "オフライン", "Offline saved"),
    );
    const deviceBRestarted = new CloudSyncEngine({
      userId: auth.userId,
      transport: baseTransport,
      localDb: deviceBDb,
      metaStore: deviceBMeta,
      transientBackoffMs: [5],
    });
    const pendingBeforeReconnect =
      await deviceBRestarted.countPendingLocalChanges();
    assert.equal(pendingBeforeReconnect, 1);

    // Track pull cursor used on recovery so we confirm page 1 is NOT re-downloaded
    let firstPullSinceSeq = -1;
    const spyTransport: SyncTransport = {
      async fetchJson(p, init) {
        if (p.startsWith("/api/sync/pull") && firstPullSinceSeq === -1) {
          const url = new URL(`http://local${p}`);
          firstPullSinceSeq = Number(url.searchParams.get("sinceSeq"));
        }
        return baseTransport.fetchJson(p, init);
      },
      uploadBinary: baseTransport.uploadBinary,
      downloadBinary: baseTransport.downloadBinary,
    };
    const recoveredEngine = new CloudSyncEngine({
      userId: auth.userId,
      transport: spyTransport,
      localDb: deviceBDb,
      metaStore: deviceBMeta,
      transientBackoffMs: [5],
    });
    const recoverRes = await recoveredEngine.runBidirectionalSync();
    assert.equal(recoverRes.ok, true);
    assert.equal(
      firstPullSinceSeq,
      100,
      "Must resume pull from saved page-1 checkpoint seq=100",
    );
    assert.equal(
      recoverRes.pulledCount,
      35,
      "Should only pull remaining 35 records",
    );
    assert.equal(
      recoverRes.pushedCount,
      1,
      "Should push offline local record created before restart",
    );

    const finalSnap = await deviceBDb.readAllStoresSnapshot();
    assert.equal(finalSnap.vocabulary.length, 136);
  } finally {
    await srv.close();
  }
});

test("Local edits made during an in-flight pull are preserved and become conflicts", async () => {
  const srv = await startHardeningServer();
  try {
    const auth = await registerUser(srv.baseUrl, "pull-race@example.com");
    const baseTransport = createFetchSyncTransport(
      makeAuthedFetch(srv.baseUrl, auth.accessToken),
    );

    const deviceADb = new InMemoryLocalDbBridge({
      vocabulary: [makeVocab("voc-pull-race", "約束", "Initial value")],
    });
    const deviceAMeta = new InMemorySyncMetaStore();
    const deviceA = new CloudSyncEngine({
      userId: auth.userId,
      transport: baseTransport,
      localDb: deviceADb,
      metaStore: deviceAMeta,
      transientBackoffMs: [5],
    });
    await deviceA.runBidirectionalSync();

    const deviceBDb = new InMemoryLocalDbBridge();
    const deviceBMeta = new InMemorySyncMetaStore();
    const deviceBInitial = new CloudSyncEngine({
      userId: auth.userId,
      transport: baseTransport,
      localDb: deviceBDb,
      metaStore: deviceBMeta,
      transientBackoffMs: [5],
    });
    await deviceBInitial.runBidirectionalSync();

    deviceADb.putRecord(
      "vocabulary",
      makeVocab("voc-pull-race", "約束", "Remote edit"),
    );
    await deviceA.runBidirectionalSync();

    let injectedLocalEdit = false;
    const editDuringPullTransport: SyncTransport = {
      async fetchJson<T>(path: string, init?: RequestInit) {
        const result = await baseTransport.fetchJson<T>(path, init);
        if (path.startsWith("/api/sync/pull") && !injectedLocalEdit) {
          injectedLocalEdit = true;
          deviceBDb.putRecord(
            "vocabulary",
            makeVocab("voc-pull-race", "約束", "Local edit during pull"),
          );
        }
        return result;
      },
      uploadBinary: baseTransport.uploadBinary,
      downloadBinary: baseTransport.downloadBinary,
    };
    const deviceBRacing = new CloudSyncEngine({
      userId: auth.userId,
      transport: editDuringPullTransport,
      localDb: deviceBDb,
      metaStore: deviceBMeta,
      transientBackoffMs: [5],
    });

    const outcome = await deviceBRacing.runBidirectionalSync();
    const finalSnapshot = await deviceBDb.readAllStoresSnapshot();
    const conflicts = await deviceBMeta.listConflicts(auth.userId);

    assert.equal(injectedLocalEdit, true);
    assert.equal(
      finalSnapshot.vocabulary[0]?.burmeseMeaning,
      "Local edit during pull",
    );
    assert.equal(outcome.conflictCount, 1);
    assert.equal(conflicts[0]?.conflictType, "edit-vs-edit");
    assert.equal(conflicts[0]?.remotePayload?.burmeseMeaning, "Remote edit");
  } finally {
    await srv.close();
  }
});

test("Remote transcript materialId collisions preserve local data and retain the remote conflict payload", async () => {
  const srv = await startHardeningServer();
  try {
    const auth = await registerUser(srv.baseUrl, "transcript-material-collision@example.com");
    const transport = createFetchSyncTransport(
      makeAuthedFetch(srv.baseUrl, auth.accessToken),
    );
    const remoteTranscript = {
      id: "tr-remote",
      materialId: "mat-shared",
      sentences: [{ id: "ts-remote", transcriptId: "tr-remote", index: 0, japanese: "remote" }],
    };
    const deviceA = new CloudSyncEngine({
      userId: auth.userId,
      transport,
      localDb: new InMemoryLocalDbBridge({ transcripts: [remoteTranscript] as never }),
      metaStore: new InMemorySyncMetaStore(),
      transientBackoffMs: [5],
    });
    await deviceA.runBidirectionalSync();

    const localTranscript = {
      id: "tr-local",
      materialId: "mat-shared",
      sentences: [{ id: "ts-local", transcriptId: "tr-local", index: 0, japanese: "local" }],
    };
    const unrelatedTranscript = {
      id: "tr-unrelated",
      materialId: "mat-other",
      sentences: [],
    };
    const deviceBDb = new InMemoryLocalDbBridge({
      transcripts: [localTranscript, unrelatedTranscript] as never,
    });
    const deviceBMeta = new InMemorySyncMetaStore();
    const deviceB = new CloudSyncEngine({
      userId: auth.userId,
      transport,
      localDb: deviceBDb,
      metaStore: deviceBMeta,
      transientBackoffMs: [5],
    });

    const outcome = await deviceB.runBidirectionalSync();
    const snapshot = await deviceBDb.readAllStoresSnapshot();
    const conflicts = await deviceBMeta.listConflicts(auth.userId);
    const collision = conflicts.find((conflict) => conflict.recordId === "tr-remote");

    assert.equal(outcome.conflictCount, 1);
    assert.deepEqual(snapshot.transcripts, [localTranscript, unrelatedTranscript]);
    assert.equal(collision?.conflictType, "edit-vs-edit");
    assert.equal((collision?.remotePayload as { id?: string } | null)?.id, "tr-remote");
    assert.equal((collision?.localPayload as { id?: string } | null)?.id, "tr-local");

    const repeated = await deviceB.runBidirectionalSync();
    assert.equal(repeated.conflictCount, 1);
    assert.equal((await deviceBDb.readAllStoresSnapshot()).transcripts.length, 2);
    assert.equal((await deviceBMeta.listConflicts(auth.userId)).length, 1);
  } finally {
    await srv.close();
  }
});

test("Transcript Keep Remote retains both conflict payloads; Keep Local preserves the local row", async () => {
  const localTranscript = { id: "tr-local-resolution", materialId: "mat-resolution", sentences: [{ id: "ts-local-resolution", transcriptId: "tr-local-resolution", index: 0, japanese: "local" }] };
  const remoteTranscript = { id: "tr-remote-resolution", materialId: "mat-resolution", sentences: [{ id: "ts-remote-resolution", transcriptId: "tr-remote-resolution", index: 0, japanese: "remote" }] };
  const localDb = new InMemoryLocalDbBridge({ transcripts: [localTranscript] as never });
  const metaStore = new InMemorySyncMetaStore();
  const conflict: SyncConflictRecord = {
    id: "transcripts::tr-remote-resolution",
    userId: "resolution-user",
    storeName: "transcripts",
    recordId: "tr-remote-resolution",
    conflictType: "edit-vs-edit",
    baseVersion: null,
    remoteVersion: 1,
    remoteSeq: 1,
    localOperation: "upsert",
    localPayload: localTranscript,
    localPayloadHash: "local-hash",
    remotePayload: remoteTranscript,
    remotePayloadHash: "remote-hash",
    remoteDeletedAt: null,
    remoteUpdatedAt: new Date().toISOString(),
    remoteDeviceId: "remote-device",
    detectedAt: new Date().toISOString(),
    summaryLabel: "Transcript conflict",
    localPreview: "local",
    remotePreview: "remote",
  };
  await metaStore.upsertConflicts("resolution-user", [conflict]);
  const engine = new CloudSyncEngine({
    userId: "resolution-user",
    transport: {
      async fetchJson<T>() { throw new Error("Network should not be used"); },
      async uploadBinary() { throw new Error("Network should not be used"); },
      async downloadBinary() { throw new Error("Network should not be used"); },
    },
    localDb,
    metaStore,
  });

  const remoteResult = await engine.resolveConflict(conflict, "keep-remote", { deferNetworkSync: true });
  assert.equal(remoteResult.ok, false);
  assert.match(remoteResult.errorMessage ?? "", /Both transcripts are preserved/);
  assert.deepEqual((await localDb.readAllStoresSnapshot()).transcripts, [localTranscript]);
  const retained = await metaStore.listConflicts("resolution-user");
  assert.equal(retained.length, 1);
  assert.equal((retained[0]?.localPayload as { id: string }).id, "tr-local-resolution");
  assert.equal((retained[0]?.remotePayload as { id: string }).id, "tr-remote-resolution");

  const repeatedRemote = await engine.resolveConflict(conflict, "keep-remote", { deferNetworkSync: true });
  assert.equal(repeatedRemote.ok, false);
  assert.equal((await metaStore.listConflicts("resolution-user")).length, 1);

  await engine.resolveConflict(conflict, "keep-local", { deferNetworkSync: true });
  assert.deepEqual((await localDb.readAllStoresSnapshot()).transcripts, [localTranscript]);
  assert.equal((await metaStore.listConflicts("resolution-user")).length, 0);
});

test("Atomic pull applies a remote update when the local record is unchanged", async () => {
  const srv = await startHardeningServer();
  try {
    const auth = await registerUser(srv.baseUrl, "pull-unchanged@example.com");
    const transport = createFetchSyncTransport(
      makeAuthedFetch(srv.baseUrl, auth.accessToken),
    );
    const deviceADb = new InMemoryLocalDbBridge({
      vocabulary: [makeVocab("voc-pull-unchanged", "約束", "Version one")],
    });
    const deviceA = new CloudSyncEngine({
      userId: auth.userId,
      transport,
      localDb: deviceADb,
      metaStore: new InMemorySyncMetaStore(),
      transientBackoffMs: [5],
    });
    await deviceA.runBidirectionalSync();

    const deviceBDb = new InMemoryLocalDbBridge();
    const deviceBMeta = new InMemorySyncMetaStore();
    const deviceB = new CloudSyncEngine({
      userId: auth.userId,
      transport,
      localDb: deviceBDb,
      metaStore: deviceBMeta,
      transientBackoffMs: [5],
    });
    await deviceB.runBidirectionalSync();

    deviceADb.putRecord(
      "vocabulary",
      makeVocab("voc-pull-unchanged", "約束", "Remote version two"),
    );
    await deviceA.runBidirectionalSync();

    const outcome = await deviceB.runBidirectionalSync();
    const snapshot = await deviceBDb.readAllStoresSnapshot();
    const tracked = await deviceBMeta.listRecordStates(auth.userId);

    assert.equal(snapshot.vocabulary[0]?.burmeseMeaning, "Remote version two");
    assert.equal(outcome.conflictCount, 0);
    assert.equal(tracked[0]?.serverVersion, 2);
    assert.equal(
      tracked[0]?.payloadHash,
      computeRecordPayloadHash(
        "vocabulary",
        snapshot.vocabulary[0] as unknown as Record<string, unknown>,
      ),
    );
  } finally {
    await srv.close();
  }
});

test("Tombstone-only pulls advance state without deleting local recreations that race the pull", async () => {
  const srv = await startHardeningServer();
  try {
    const auth = await registerUser(srv.baseUrl, "pull-tombstone@example.com");
    const transport = createFetchSyncTransport(
      makeAuthedFetch(srv.baseUrl, auth.accessToken),
    );
    const record = makeVocab("voc-pull-tombstone", "削除", "Tombstone source");
    const deviceADb = new InMemoryLocalDbBridge({ vocabulary: [record] });
    const deviceA = new CloudSyncEngine({
      userId: auth.userId,
      transport,
      localDb: deviceADb,
      metaStore: new InMemorySyncMetaStore(),
      transientBackoffMs: [5],
    });
    await deviceA.runBidirectionalSync();
    const beforeDelete = await transport.fetchJson<{ latestSeq: number }>(
      "/api/sync/status",
    );

    const deviceBMeta = new InMemorySyncMetaStore();
    const checkpoint = {
      userId: auth.userId,
      lastSyncedSeq: beforeDelete.latestSeq,
      lastSyncedAt: null,
      lastError: null,
      retryCount: 0,
      nextRetryAt: null,
      autoIntervalMinutes: 5 as const,
      updatedAt: new Date().toISOString(),
    };
    await deviceBMeta.saveCheckpoint(checkpoint);
    const deviceB = new CloudSyncEngine({
      userId: auth.userId,
      transport,
      localDb: new InMemoryLocalDbBridge(),
      metaStore: deviceBMeta,
      transientBackoffMs: [5],
    });

    deviceADb.deleteRecord("vocabulary", record.id);
    await deviceA.runBidirectionalSync();
    await deviceB.runBidirectionalSync();

    const tombstoneState = (
      await deviceBMeta.listRecordStates(auth.userId)
    ).find(
      (state) =>
        state.storeName === "vocabulary" && state.recordId === record.id,
    );
    assert.ok(tombstoneState?.deletedAt);

    const racingDb = new InMemoryLocalDbBridge();
    const racingMeta = new InMemorySyncMetaStore();
    await racingMeta.saveCheckpoint(checkpoint);
    let injectedRecreation = false;
    const recreationDuringPullTransport: SyncTransport = {
      async fetchJson<T>(path: string, init?: RequestInit) {
        const result = await transport.fetchJson<T>(path, init);
        if (path.startsWith("/api/sync/pull") && !injectedRecreation) {
          injectedRecreation = true;
          racingDb.putRecord(
            "vocabulary",
            makeVocab(record.id, "削除", "Local recreation"),
          );
        }
        return result;
      },
      uploadBinary: transport.uploadBinary,
      downloadBinary: transport.downloadBinary,
    };
    const racingDevice = new CloudSyncEngine({
      userId: auth.userId,
      transport: recreationDuringPullTransport,
      localDb: racingDb,
      metaStore: racingMeta,
      transientBackoffMs: [5],
    });

    const outcome = await racingDevice.runBidirectionalSync();
    const racingSnapshot = await racingDb.readAllStoresSnapshot();
    const raceConflict = (await racingMeta.listConflicts(auth.userId)).find(
      (conflict) => conflict.recordId === record.id,
    );
    assert.equal(injectedRecreation, true);
    assert.equal(
      racingSnapshot.vocabulary[0]?.burmeseMeaning,
      "Local recreation",
    );
    assert.equal(outcome.conflictCount, 1);
    assert.equal(raceConflict?.conflictType, "remote-deleted");
  } finally {
    await srv.close();
  }
});

test("Atomic pull applies a remote update when the local record is unchanged", async () => {
  const srv = await startHardeningServer();
  try {
    const auth = await registerUser(srv.baseUrl, "pull-unchanged@example.com");
    const transport = createFetchSyncTransport(
      makeAuthedFetch(srv.baseUrl, auth.accessToken),
    );
    const deviceADb = new InMemoryLocalDbBridge({
      vocabulary: [makeVocab("voc-pull-unchanged", "約束", "Version one")],
    });
    const deviceA = new CloudSyncEngine({
      userId: auth.userId,
      transport,
      localDb: deviceADb,
      metaStore: new InMemorySyncMetaStore(),
      transientBackoffMs: [5],
    });
    await deviceA.runBidirectionalSync();

    const deviceBDb = new InMemoryLocalDbBridge();
    const deviceBMeta = new InMemorySyncMetaStore();
    const deviceB = new CloudSyncEngine({
      userId: auth.userId,
      transport,
      localDb: deviceBDb,
      metaStore: deviceBMeta,
      transientBackoffMs: [5],
    });
    await deviceB.runBidirectionalSync();

    deviceADb.putRecord(
      "vocabulary",
      makeVocab("voc-pull-unchanged", "約束", "Remote version two"),
    );
    await deviceA.runBidirectionalSync();

    const outcome = await deviceB.runBidirectionalSync();
    const snapshot = await deviceBDb.readAllStoresSnapshot();
    const tracked = await deviceBMeta.listRecordStates(auth.userId);

    assert.equal(snapshot.vocabulary[0]?.burmeseMeaning, "Remote version two");
    assert.equal(outcome.conflictCount, 0);
    assert.equal(tracked[0]?.serverVersion, 2);
    assert.equal(
      tracked[0]?.payloadHash,
      computeRecordPayloadHash(
        "vocabulary",
        snapshot.vocabulary[0] as unknown as Record<string, unknown>,
      ),
    );
  } finally {
    await srv.close();
  }
});

test("Tombstone-only pulls advance state without deleting local recreations that race the pull", async () => {
  const srv = await startHardeningServer();
  try {
    const auth = await registerUser(srv.baseUrl, "pull-tombstone@example.com");
    const transport = createFetchSyncTransport(
      makeAuthedFetch(srv.baseUrl, auth.accessToken),
    );
    const record = makeVocab("voc-pull-tombstone", "削除", "Tombstone source");
    const deviceADb = new InMemoryLocalDbBridge({ vocabulary: [record] });
    const deviceA = new CloudSyncEngine({
      userId: auth.userId,
      transport,
      localDb: deviceADb,
      metaStore: new InMemorySyncMetaStore(),
      transientBackoffMs: [5],
    });
    await deviceA.runBidirectionalSync();
    const beforeDelete = await transport.fetchJson<{ latestSeq: number }>(
      "/api/sync/status",
    );

    const deviceBMeta = new InMemorySyncMetaStore();
    const checkpoint = {
      userId: auth.userId,
      lastSyncedSeq: beforeDelete.latestSeq,
      lastSyncedAt: null,
      lastError: null,
      retryCount: 0,
      nextRetryAt: null,
      autoIntervalMinutes: 5 as const,
      updatedAt: new Date().toISOString(),
    };
    await deviceBMeta.saveCheckpoint(checkpoint);
    const deviceBDb = new InMemoryLocalDbBridge();
    const deviceB = new CloudSyncEngine({
      userId: auth.userId,
      transport,
      localDb: deviceBDb,
      metaStore: deviceBMeta,
      transientBackoffMs: [5],
    });

    deviceADb.deleteRecord("vocabulary", record.id);
    await deviceA.runBidirectionalSync();
    const tombstoneOutcome = await deviceB.runBidirectionalSync();
    const tombstoneState = (
      await deviceBMeta.listRecordStates(auth.userId)
    ).find(
      (state) =>
        state.storeName === "vocabulary" && state.recordId === record.id,
    );
    assert.equal(tombstoneOutcome.appliedLocalWrites, 0);
    assert.ok(tombstoneState?.deletedAt);
    assert.equal(
      (await deviceBDb.readAllStoresSnapshot()).vocabulary.length,
      0,
    );

    const racingDb = new InMemoryLocalDbBridge();
    const racingMeta = new InMemorySyncMetaStore();
    await racingMeta.saveCheckpoint(checkpoint);
    let injectedRecreation = false;
    const recreationDuringPullTransport: SyncTransport = {
      async fetchJson<T>(path: string, init?: RequestInit) {
        const result = await transport.fetchJson<T>(path, init);
        if (path.startsWith("/api/sync/pull") && !injectedRecreation) {
          injectedRecreation = true;
          racingDb.putRecord(
            "vocabulary",
            makeVocab(record.id, "削除", "Local recreation"),
          );
        }
        return result;
      },
      uploadBinary: transport.uploadBinary,
      downloadBinary: transport.downloadBinary,
    };
    const racingDevice = new CloudSyncEngine({
      userId: auth.userId,
      transport: recreationDuringPullTransport,
      localDb: racingDb,
      metaStore: racingMeta,
      transientBackoffMs: [5],
    });

    const outcome = await racingDevice.runBidirectionalSync();
    const racingSnapshot = await racingDb.readAllStoresSnapshot();
    const racingStates = await racingMeta.listRecordStates(auth.userId);
    const raceConflict = (await racingMeta.listConflicts(auth.userId)).find(
      (conflict) => conflict.recordId === record.id,
    );
    assert.equal(injectedRecreation, true);
    assert.equal(
      racingSnapshot.vocabulary[0]?.burmeseMeaning,
      "Local recreation",
    );
    assert.equal(outcome.conflictCount, 1);
    assert.equal(racingStates.length, 0);
    assert.equal(raceConflict?.conflictType, "remote-deleted");
  } finally {
    await srv.close();
  }
});

test("Partial multi-batch upload failure, topological ordering, and interrupted push response deduplication recover cleanly", async () => {
  const srv = await startHardeningServer();
  try {
    const auth = await registerUser(srv.baseUrl, "batch-hardening@example.com");
    const baseTransport = createFetchSyncTransport(
      makeAuthedFetch(srv.baseUrl, auth.accessToken),
    );

    // Create 155 items across parent/child stores: learningMaterials + transcripts + transcriptSentences + 150 vocabulary (>2 batches of 75)
    const db = new InMemoryLocalDbBridge();
    const meta = new InMemorySyncMetaStore();
    db.putRecord("learningMaterials", {
      id: "mat-batch-1",
      title: "Topological Parent Material",
      sourceType: "sample",
      sourceLabel: "sample",
      durationSeconds: 30,
      level: "N4",
      isSample: false,
      lastPlayedPosition: 0,
      createdAt: "2026-12-01T00:00:00.000Z",
      lastAccessedAt: "2026-12-01T00:00:00.000Z",
    });
    db.putRecord("transcripts", {
      id: "tr-batch-1",
      materialId: "mat-batch-1",
      language: "ja",
      timestampsAvailable: true,
      isSample: false,
      createdAt: "2026-12-01T00:00:00.000Z",
      sentences: [],
    });
    db.putRecord("transcriptSentences", {
      id: "ts-batch-1",
      sentenceId: "sent-1",
      transcriptId: "tr-batch-1",
      index: 0,
      startTime: 0,
      endTime: 2.5,
      japanese: "テスト",
      hiragana: "てすと",
      romaji: "tesuto",
      burmese: "စမ်းသပ်",
      timestampsAvailable: true,
    });
    for (let i = 1; i <= 155; i++) {
      db.putRecord(
        "vocabulary",
        makeVocab(`vb-${String(i).padStart(3, "0")}`, `語彙${i}`, `M${i}`),
      );
    }

    // Intercept batch 1: verify parent order arrives first; fail batch 2; fail response on batch 3 once AFTER server committed
    let pushCalls = 0;
    const batch1Stores: string[] = [];
    const flakyBatchTransport: SyncTransport = {
      async fetchJson(p, init) {
        if (p === "/api/sync/push") {
          pushCalls += 1;
          const parsedBody = JSON.parse(String(init?.body || "{}")) as {
            operations: Array<{ storeName: string }>;
          };
          if (pushCalls === 1) {
            batch1Stores.push(
              ...parsedBody.operations.slice(0, 3).map((o) => o.storeName),
            );
          }
          if (pushCalls === 2) {
            const err = new Error("Simulated batch 2 disconnect") as Error & {
              status?: number;
            };
            err.status = 404;
            throw err;
          }
        }
        return baseTransport.fetchJson(p, init);
      },
      uploadBinary: baseTransport.uploadBinary,
      downloadBinary: baseTransport.downloadBinary,
    };

    const engineFlaky = new CloudSyncEngine({
      userId: auth.userId,
      transport: flakyBatchTransport,
      localDb: db,
      metaStore: meta,
      transientBackoffMs: [5],
    });
    await assert.rejects(() => engineFlaky.runBidirectionalSync(), /batch 2/);

    // Topological order check: learningMaterials -> transcripts -> transcriptSentences pushed first in batch 1
    assert.deepEqual(batch1Stores, [
      "learningMaterials",
      "transcripts",
      "transcriptSentences",
    ]);
    const pendingAfterBatch2Fail = await engineFlaky.countPendingLocalChanges();
    assert.equal(
      pendingAfterBatch2Fail,
      158 - 75,
      "Batch 1 (75 items) must already be committed & not re-queued",
    );

    // Now simulate an interrupted response AFTER server commits the next batch (dropped response before client records ack)
    let droppedAckOnce = false;
    const droppedAckTransport: SyncTransport = {
      async fetchJson<T>(p: string, init?: RequestInit): Promise<T> {
        const res = await baseTransport.fetchJson<T>(p, init);
        if (p === "/api/sync/push" && !droppedAckOnce) {
          droppedAckOnce = true;
          const err = new Error(
            "Connection reset after server commit",
          ) as Error & { status?: number };
          err.status = 404;
          throw err;
        }
        return res;
      },
      uploadBinary: baseTransport.uploadBinary,
      downloadBinary: baseTransport.downloadBinary,
    };
    const engineDroppedAck = new CloudSyncEngine({
      userId: auth.userId,
      transport: droppedAckTransport,
      localDb: db,
      metaStore: meta,
      transientBackoffMs: [5],
    });
    await assert.rejects(
      () => engineDroppedAck.runBidirectionalSync(),
      /Connection reset/,
    );

    // Recovery sync: Phase 1 pulls committed Batch 2 (75) -> reconciles byte-identical local records cleanly, then Phase 2 pushes remaining 8 items
    const engineClean = new CloudSyncEngine({
      userId: auth.userId,
      transport: baseTransport,
      localDb: db,
      metaStore: meta,
      transientBackoffMs: [5],
    });
    const finalRes = await engineClean.runBidirectionalSync();
    assert.equal(finalRes.ok, true);
    assert.equal(
      finalRes.pulledCount,
      75,
      "Phase 1 reconciles committed-but-unacked batch 2 cleanly",
    );
    assert.equal(
      finalRes.pushedCount,
      158 - 150,
      "Remaining batch 3 items pushed cleanly",
    );
    assert.equal(finalRes.conflictCount, 0);
    assert.equal(finalRes.pendingChangesCount, 0);
    assert.equal(finalRes.statusSummary?.totalSyncedRecords, 158);

    // Direct push retry of an already-committed operation must also deduplicate idempotently on server
    const directRetry = await baseTransport.fetchJson<{
      accepted: Array<{ deduplicated?: boolean }>;
      latestSeq: number;
    }>("/api/sync/push", {
      method: "POST",
      body: JSON.stringify({
        operations: [
          {
            storeName: "learningMaterials",
            recordId: "mat-batch-1",
            operation: "upsert",
            expectedBaseVersion: null,
            payload: (await db.readAllStoresSnapshot()).learningMaterials[0],
            payloadHash: (await srv.syncRepo.pullChanges(auth.userId, 0, 1))
              .changes[0]!.payloadHash,
          },
        ],
      }),
    });
    assert.equal(directRetry.accepted[0]?.deduplicated, true);
    assert.equal(directRetry.latestSeq, 158);
  } finally {
    await srv.close();
  }
});

test("Offline conflict resolution (keep-local, keep-remote, keep-both) & learningProgress today-counter merge converge on reconnect", async () => {
  const srv = await startHardeningServer();
  try {
    const auth = await registerUser(
      srv.baseUrl,
      "offline-conflict@example.com",
    );
    const transport = createFetchSyncTransport(
      makeAuthedFetch(srv.baseUrl, auth.accessToken),
    );

    const laptopDb = new InMemoryLocalDbBridge({
      learningProgress: [
        {
          ...createDefaultProgress(),
          totalListeningSeconds: 100,
          speakingPracticeCount: 2,
          todayDate: "2026-12-10",
          todayListeningSeconds: 50,
          todaySpeakingCount: 1,
          lastActiveDate: "2026-12-10",
        },
      ],
      vocabulary: [makeVocab("voc-c1", "約束", "Promise")],
    });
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

    await laptop.runBidirectionalSync();
    await android.runBidirectionalSync();

    // Both devices modify offline
    androidDb.putRecord("vocabulary", {
      ...makeVocab("voc-c1", "約束", "Android Promise Note"),
    });
    androidDb.putRecord("learningProgress", {
      ...createDefaultProgress(),
      totalListeningSeconds: 240,
      speakingPracticeCount: 3,
      streakDays: 6,
      todayDate: "2026-12-10",
      todayListeningSeconds: 140,
      todaySpeakingCount: 2,
      lastActiveDate: "2026-12-10",
    });

    laptopDb.putRecord("vocabulary", {
      ...makeVocab("voc-c1", "約束", "Laptop Promise Note"),
    });
    laptopDb.putRecord("learningProgress", {
      ...createDefaultProgress(),
      totalListeningSeconds: 180,
      speakingPracticeCount: 9,
      streakDays: 5,
      todayDate: "2026-12-10",
      todayListeningSeconds: 90,
      todaySpeakingCount: 7,
      lastActiveDate: "2026-12-10",
    });

    await laptop.runBidirectionalSync();
    const conflictPull = await android.runBidirectionalSync();
    assert.equal(conflictPull.conflictCount, 2);

    // Resolve both conflicts while simulated OFFLINE (deferNetworkSync: true)
    const conflicts = await androidMeta.listConflicts(auth.userId);
    const progConflict = conflicts.find(
      (c) => c.storeName === "learningProgress",
    )!;
    const vocabConflict = conflicts.find((c) => c.storeName === "vocabulary")!;

    const progRes = await android.resolveConflict(progConflict, "keep-both", {
      deferNetworkSync: true,
    });
    assert.equal(progRes.ok, true);
    assert.equal(progRes.conflictCount, 1);

    const vocabRes = await android.resolveConflict(
      vocabConflict,
      "keep-local",
      {
        deferNetworkSync: true,
      },
    );
    assert.equal(vocabRes.ok, true);
    assert.equal(vocabRes.conflictCount, 0);
    assert.equal(
      vocabRes.pendingChangesCount,
      2,
      "Resolved local decisions queued offline",
    );

    // Check merged learningProgress before reconnect preserves highest totals AND today counters
    const androidSnapMid = await androidDb.readAllStoresSnapshot();
    const progMerged = androidSnapMid.learningProgress[0]!;
    assert.equal(progMerged.totalListeningSeconds, 240);
    assert.equal(progMerged.speakingPracticeCount, 9);
    assert.equal(progMerged.streakDays, 6);
    assert.equal(progMerged.todayListeningSeconds, 140);
    assert.equal(progMerged.todaySpeakingCount, 7);

    // Reconnect and converge both devices
    await android.runBidirectionalSync();
    await laptop.runBidirectionalSync();

    const laptopSnapFinal = await laptopDb.readAllStoresSnapshot();
    assert.equal(
      laptopSnapFinal.vocabulary[0]?.burmeseMeaning,
      "Android Promise Note",
    );
    assert.equal(
      laptopSnapFinal.learningProgress[0]?.totalListeningSeconds,
      240,
    );
    assert.equal(laptopSnapFinal.learningProgress[0]?.speakingPracticeCount, 9);
    assert.equal(
      laptopSnapFinal.learningProgress[0]?.todayListeningSeconds,
      140,
    );
    assert.equal(laptopSnapFinal.learningProgress[0]?.todaySpeakingCount, 7);
  } finally {
    await srv.close();
  }
});

test("Non-destructive Sync Integrity Diagnostic verifies healthy state & detects anomalies without mutating user data", async () => {
  const srv = await startHardeningServer();
  try {
    const userA = await registerUser(srv.baseUrl, "integrity-a@example.com");
    const userB = await registerUser(srv.baseUrl, "integrity-b@example.com");
    const fetchA = makeAuthedFetch(srv.baseUrl, userA.accessToken);
    const fetchB = makeAuthedFetch(srv.baseUrl, userB.accessToken);
    const transportA = createFetchSyncTransport(fetchA);

    const dbA = new InMemoryLocalDbBridge({
      learningMaterials: [
        {
          id: "mat-int-1",
          title: "NHK Easy",
          sourceType: "audio-file",
          sourceLabel: "nhk.mp3",
          audioFileId: "aud-int-1",
          transcriptId: "tr-int-1",
          durationSeconds: 10,
          level: "N4",
          isSample: false,
          lastPlayedPosition: 0,
          createdAt: "2026-12-01T00:00:00.000Z",
          lastAccessedAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      audioFiles: [
        {
          id: "aud-int-1",
          materialId: "mat-int-1",
          fileName: "nhk.mp3",
          mimeType: "audio/mpeg",
          sizeBytes: 5,
          durationSeconds: 10,
          blob: new Blob([new Uint8Array([1, 2, 3, 4, 5])], {
            type: "audio/mpeg",
          }),
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      transcripts: [
        {
          id: "tr-int-1",
          materialId: "mat-int-1",
          language: "ja",
          timestampsAvailable: true,
          isSample: false,
          createdAt: "2026-12-01T00:00:00.000Z",
          sentences: [],
        },
      ],
      transcriptSentences: [
        {
          id: "ts-int-1",
          sentenceId: "s-1",
          transcriptId: "tr-int-1",
          index: 0,
          startTime: 0,
          endTime: 3,
          japanese: "こんにちは",
          hiragana: "こんにちは",
          romaji: "konnichiwa",
          burmese: "မင်္ဂလာပါ",
          timestampsAvailable: true,
        },
      ],
    });
    const metaA = new InMemorySyncMetaStore();
    const engineA = new CloudSyncEngine({
      userId: userA.userId,
      transport: transportA,
      localDb: dbA,
      metaStore: metaA,
    });
    await engineA.runBidirectionalSync();

    // 1. Healthy run
    const healthyReport = await runSyncIntegrityDiagnostic({
      userId: userA.userId,
      localDb: dbA,
      metaStore: metaA,
      fetchServerIntegrity: () =>
        transportA.fetchJson<ServerSyncIntegritySummary>(
          "/api/sync/integrity",
          { method: "GET" },
        ),
    });
    assert.equal(healthyReport.status, "healthy");
    assert.equal(healthyReport.errors.length, 0);
    assert.equal(healthyReport.warnings.length, 0);
    assert.equal(healthyReport.serverSummary?.verifiedMediaObjects, 1);

    // 2. Cross-user integrity check on User B returns User B's empty state only
    const resB = (await (
      await fetchB("/api/sync/integrity")
    ).json()) as ServerSyncIntegritySummary;
    assert.equal(resB.userId, userB.userId);
    assert.equal(resB.totalActiveEntities, 0);

    // 3. Inject questionable anomalies locally (orphan sentence + empty Blob + checkpoint ahead) WITHOUT deleting anything
    dbA.putRecord("transcriptSentences", {
      id: "ts-orphan-99",
      sentenceId: "s-99",
      transcriptId: "missing-transcript-id",
      index: 99,
      startTime: null,
      endTime: null,
      japanese: "孤立データ",
      hiragana: "こりつでーた",
      romaji: "koritsu deeta",
      burmese: "Orphan",
      timestampsAvailable: false,
    });
    dbA.putRecord("speakingRecordings", {
      id: "rec-empty-99",
      targetJapanese: "テスト",
      durationSeconds: 1,
      blob: new Blob([], { type: "audio/webm" }),
      mimeType: "audio/webm",
      mode: "speaking",
      createdAt: "2026-12-01T00:00:00.000Z",
    });
    const cp = (await metaA.getCheckpoint(userA.userId))!;
    await metaA.saveCheckpoint({ ...cp, lastSyncedSeq: 999 });

    const preCheckSnap = await dbA.readAllStoresSnapshot();
    const issueReport = await runSyncIntegrityDiagnostic({
      userId: userA.userId,
      localDb: dbA,
      metaStore: metaA,
      fetchServerIntegrity: () =>
        transportA.fetchJson<ServerSyncIntegritySummary>(
          "/api/sync/integrity",
          { method: "GET" },
        ),
    });

    assert.equal(issueReport.status, "issues");
    assert.ok(issueReport.errors.some((e) => /Blob|binary/i.test(e)));
    assert.ok(
      issueReport.warnings.some((w) =>
        /orphaned|missing parent|ahead of cloud/i.test(w),
      ),
    );

    // CRITICAL: Verify diagnostic did NOT auto-delete or mutate any questionable user records!
    const postCheckSnap = await dbA.readAllStoresSnapshot();
    assert.equal(
      postCheckSnap.transcriptSentences.length,
      preCheckSnap.transcriptSentences.length,
    );
    assert.equal(
      postCheckSnap.speakingRecordings.length,
      preCheckSnap.speakingRecordings.length,
    );
    assert.ok(
      postCheckSnap.transcriptSentences.some((s) => s.id === "ts-orphan-99"),
    );
    assert.ok(
      postCheckSnap.speakingRecordings.some((r) => r.id === "rec-empty-99"),
    );
  } finally {
    await srv.close();
  }
});

test("Cloud sync verifies canonical payload hashes before writes and detects stored tampering per user", async () => {
  const srv = await startHardeningServer();
  try {
    const userA = await registerUser(srv.baseUrl, "payload-hash-a@example.com");
    const userB = await registerUser(srv.baseUrl, "payload-hash-b@example.com");
    const fetchA = makeAuthedFetch(srv.baseUrl, userA.accessToken);
    const fetchB = makeAuthedFetch(srv.baseUrl, userB.accessToken);

    const nestedPayload: Record<string, unknown> = {
      id: "vocab-hash-valid",
      word: "約束",
      createdAt: new Date("2026-12-14T00:00:00.000Z"),
      nullable: null,
      nested: {
        z: [null, { second: true, first: "value" }],
        a: ["one", "two"],
      },
    };
    const nestedHash = computeRecordPayloadHash("vocabulary", nestedPayload);
    assert.equal(
      nestedHash,
      computeRecordPayloadHash("vocabulary", {
        ...nestedPayload,
        createdAt: "2026-12-14T00:00:00.000Z",
      }),
    );

    const binaryBytes = new Uint8Array([10, 20, 30, 40]);
    const binaryHash = computeSha256HexFromBytes(binaryBytes);
    const mediaRecord: Record<string, unknown> = {
      id: "audio-hash-valid",
      materialId: "material-hash-valid",
      fileName: "lesson.mp3",
      mimeType: "audio/mpeg",
      sizeBytes: binaryBytes.length,
      blob: new Blob([binaryBytes], { type: "audio/mpeg" }),
    };
    const mediaPayload = {
      ...buildCanonicalPayloadForHash("audioFiles", mediaRecord, binaryHash),
      r2ObjectKey: "users/user/audio/lesson.mp3",
      r2Bucket: "private-test-bucket",
      storageProvider: "cloudflare-r2",
      etag: "etag-test",
      uploadStatus: "uploaded",
    };
    const mediaHash = computeRecordPayloadHash(
      "audioFiles",
      mediaRecord,
      binaryHash,
    );

    const existingChecksumRecord = {
      ...mediaRecord,
      id: "audio-hash-compat",
      sha256Checksum: binaryHash,
    };
    const compatibilityPayload = buildCanonicalPayloadForHash(
      "audioFiles",
      existingChecksumRecord,
      binaryHash,
    );
    const compatibilityHash = computeRecordPayloadHash(
      "audioFiles",
      existingChecksumRecord,
      binaryHash,
    );

    const validResponse = await fetchA("/api/sync/push", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        operations: [
          {
            storeName: "vocabulary",
            recordId: "vocab-hash-valid",
            operation: "upsert",
            expectedBaseVersion: null,
            payload: nestedPayload,
            payloadHash: nestedHash,
          },
          {
            storeName: "audioFiles",
            recordId: "audio-hash-valid",
            operation: "upsert",
            expectedBaseVersion: null,
            payload: mediaPayload,
            payloadHash: mediaHash,
          },
          {
            storeName: "audioFiles",
            recordId: "audio-hash-compat",
            operation: "upsert",
            expectedBaseVersion: null,
            payload: compatibilityPayload,
            payloadHash: compatibilityHash,
          },
        ],
      }),
    });
    assert.equal(validResponse.status, 200);

    for (const payloadHash of ["not-a-sha256", "0".repeat(64)]) {
      const invalidRecordId = `vocab-invalid-${payloadHash.length}`;
      const invalidResponse = await fetchA("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operations: [
            {
              storeName: "vocabulary",
              recordId: invalidRecordId,
              operation: "upsert",
              expectedBaseVersion: null,
              payload: { ...nestedPayload, id: invalidRecordId },
              payloadHash,
            },
          ],
        }),
      });
      assert.equal(invalidResponse.status, 400);
      if (payloadHash === "0".repeat(64)) {
        const errorBody = (await invalidResponse.json()) as { code?: string };
        assert.equal(errorBody.code, "SYNC_HASH_MISMATCH");
      }
    }

    const afterRejectedPush = await srv.syncRepo.pullChanges(
      userA.userId,
      0,
      100,
    );
    assert.equal(afterRejectedPush.changes.length, 3);
    assert.ok(
      afterRejectedPush.changes.every(
        (change) => !change.recordId.startsWith("vocab-invalid-"),
      ),
    );

    const repoState = srv.syncRepo as unknown as {
      entitiesByUser: Map<
        string,
        Map<string, { payloadJson: Record<string, unknown> }>
      >;
    };
    const storedVocabulary = repoState.entitiesByUser
      .get(userA.userId)
      ?.get("vocabulary::vocab-hash-valid");
    assert.ok(storedVocabulary);
    storedVocabulary.payloadJson.nested = { changed: "tampered-content" };

    const integrityA = (await (
      await fetchA("/api/sync/integrity")
    ).json()) as ServerSyncIntegritySummary;
    assert.equal(integrityA.invalidChecksumCount, 1);
    assert.ok(
      integrityA.invalidChecksumRecords?.some(
        (record) =>
          record.storeName === "vocabulary" &&
          record.recordId === "vocab-hash-valid",
      ),
    );
    assert.ok(!JSON.stringify(integrityA).includes("tampered-content"));

    const integrityB = (await (
      await fetchB("/api/sync/integrity")
    ).json()) as ServerSyncIntegritySummary;
    assert.equal(integrityB.totalActiveEntities, 0);
    assert.equal(integrityB.invalidChecksumCount, 0);
    assert.deepEqual(integrityB.invalidChecksumRecords, []);
  } finally {
    await srv.close();
  }
});

test("Full Backup & Restore (Safe Merge and Full Replace) integrates cleanly with Cloud Sync and preserves SHA-256 media", async () => {
  const srv = await startHardeningServer();
  try {
    const auth = await registerUser(srv.baseUrl, "backup-sync@example.com");
    const transport = createFetchSyncTransport(
      makeAuthedFetch(srv.baseUrl, auth.accessToken),
    );

    const audioBytes = new Uint8Array([0x49, 0x44, 0x33, 21, 22, 23, 24, 25]);
    const origSnap: StoreRecordMap = {
      ...createEmptyStoreSnapshot(),
      userSettings: [
        { ...DEFAULT_USER_SETTINGS, learnerName: "Backup Sync User" },
      ],
      learningMaterials: [
        {
          id: "mat-bk-1",
          title: "Backup Audio Lesson",
          sourceType: "audio-file",
          sourceLabel: "bk.mp3",
          audioFileId: "aud-bk-1",
          durationSeconds: 12,
          level: "N4",
          isSample: false,
          lastPlayedPosition: 0,
          createdAt: "2026-12-01T00:00:00.000Z",
          lastAccessedAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      audioFiles: [
        {
          id: "aud-bk-1",
          materialId: "mat-bk-1",
          fileName: "bk.mp3",
          mimeType: "audio/mpeg",
          sizeBytes: audioBytes.byteLength,
          durationSeconds: 12,
          blob: new Blob([audioBytes], { type: "audio/mpeg" }),
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      vocabulary: [makeVocab("voc-bk-1", "復元", "Restore")],
      learningProgress: [
        { ...createDefaultProgress(), totalListeningSeconds: 300 },
      ],
    };

    // 1. Export pre-sync backup
    const preSyncBackup = await buildFullBackupFromSnapshot(origSnap);

    // 2. Device 1 syncs to cloud and adds extra word after backup
    const dev1Db = new InMemoryLocalDbBridge(origSnap);
    const dev1Meta = new InMemorySyncMetaStore();
    const dev1 = new CloudSyncEngine({
      userId: auth.userId,
      transport,
      localDb: dev1Db,
      metaStore: dev1Meta,
    });
    await dev1.runBidirectionalSync();
    dev1Db.putRecord(
      "vocabulary",
      makeVocab("voc-bk-post", "同期後", "Post-sync word"),
    );
    await dev1.runBidirectionalSync();

    // 3. Export post-sync backup -> inspect and restore onto fresh Device 2 via Safe Merge -> Sync
    const postSyncBackup = await buildFullBackupFromSnapshot(
      await dev1Db.readAllStoresSnapshot(),
    );
    const dev2Existing: StoreRecordMap = {
      ...createEmptyStoreSnapshot(),
      vocabulary: [makeVocab("voc-dev2-local", "端末二", "Device 2 existing")],
    };
    const inspectionSafe = await inspectAndValidateBackup(
      await postSyncBackup.blob.text(),
      {
        fileName: postSyncBackup.fileName,
        fileSizeBytes: postSyncBackup.fileSizeBytes,
      },
      dev2Existing,
    );
    assert.equal(inspectionSafe.valid, true);
    const mergePlan = computeSafeMergePlan(
      inspectionSafe.reconstructedStores!,
      dev2Existing,
    );
    const dev2Db = new InMemoryLocalDbBridge(dev2Existing);
    for (const storeName of ALL_STORE_NAMES) {
      for (const rec of mergePlan.toInsert[storeName]) {
        dev2Db.putRecord(storeName, rec);
      }
    }
    const dev2Meta = new InMemorySyncMetaStore();
    const dev2 = new CloudSyncEngine({
      userId: auth.userId,
      transport,
      localDb: dev2Db,
      metaStore: dev2Meta,
    });
    const syncAfterMerge = await dev2.runBidirectionalSync();
    assert.equal(syncAfterMerge.ok, true);
    assert.equal(syncAfterMerge.conflictCount, 0);

    // Device 1 pulls Device 2's Safe Merged record cleanly
    await dev1.runBidirectionalSync();
    const dev1AfterMerge = await dev1Db.readAllStoresSnapshot();
    assert.ok(dev1AfterMerge.vocabulary.some((v) => v.word === "端末二"));

    // 4. Full Replace with pre-sync backup on fresh Device 3 + Verify reconstructed Blob SHA-256 + Sync
    const inspectionFull = await inspectAndValidateBackup(
      await preSyncBackup.blob.text(),
      {
        fileName: preSyncBackup.fileName,
        fileSizeBytes: preSyncBackup.fileSizeBytes,
      },
      createEmptyStoreSnapshot(),
    );
    assert.equal(inspectionFull.valid, true);
    const dev3Db = new InMemoryLocalDbBridge(
      inspectionFull.reconstructedStores!,
    );
    const dev3Meta = new InMemorySyncMetaStore();
    const dev3 = new CloudSyncEngine({
      userId: auth.userId,
      transport,
      localDb: dev3Db,
      metaStore: dev3Meta,
    });
    const syncDev3 = await dev3.runBidirectionalSync();
    assert.equal(syncDev3.ok, true);
    assert.equal(syncDev3.conflictCount, 0);

    const dev3Snap = await dev3Db.readAllStoresSnapshot();
    assert.equal(
      dev3Snap.vocabulary.length,
      3,
      "Device 3 converges to all 3 vocabulary records",
    );
    const restoredAudioSha = await computeSha256HexFromBlob(
      dev3Snap.audioFiles[0]!.blob!,
    );
    assert.equal(restoredAudioSha, computeSha256HexFromBytes(audioBytes));
  } finally {
    await srv.close();
  }
});
