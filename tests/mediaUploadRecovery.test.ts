import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemorySyncMetaStore } from '../src/database/syncMetaDb.ts';
import type { LocalSyncDbBridge, ServerMediaMetadata, SyncTransport } from '../src/services/syncEngine.ts';
import { CloudSyncEngine, computeSha256HexFromBytes } from '../src/services/syncEngine.ts';
import type { StoreRecordMap } from '../src/database/backupEngine.ts';

type PrepareMedia = (params: {
  storeName: 'audioFiles' | 'speakingRecordings';
  recordId: string;
  rawRecord: Record<string, unknown>;
  binarySha256?: string;
}) => Promise<Record<string, unknown>>;

function makeMediaRecord(id: string, bytes: Uint8Array): Record<string, unknown> {
  return {
    id,
    materialId: `material-${id}`,
    fileName: `${id}.webm`,
    mimeType: 'audio/webm',
    sizeBytes: bytes.byteLength,
    durationSeconds: 1,
    blob: new Blob([bytes.slice().buffer as ArrayBuffer], { type: 'audio/webm' }),
    createdAt: new Date(0).toISOString(),
  };
}

function makeEngine(
  metaStore: InMemorySyncMetaStore,
  transport: SyncTransport,
): { prepare: PrepareMedia } {
  const engine = new CloudSyncEngine({
    userId: 'synthetic-user',
    transport,
    localDb: {} as LocalSyncDbBridge,
    metaStore,
    transientBackoffMs: [0],
  });
  return {
    prepare: (engine as unknown as { prepareMediaPayloadForUpload: PrepareMedia }).prepareMediaPayloadForUpload.bind(engine),
  };
}

test('uncertain media upload survives engine restart, blocks duplicates, and clears only after server confirmation', async () => {
  const meta = new InMemorySyncMetaStore();
  const originalBytes = new Uint8Array([81, 82, 83]);
  const unrelatedBytes = new Uint8Array([91, 92, 93]);
  const originalSha = computeSha256HexFromBytes(originalBytes);
  let originalExists = false;
  let uploadCalls = 0;
  const media: ServerMediaMetadata = {
    id: 'media-confirmed',
    userId: 'synthetic-user',
    sha256Checksum: originalSha,
    category: 'speaking-recordings',
    fileName: 'uncertain.webm',
    mimeType: 'audio/webm',
    sizeBytes: originalBytes.byteLength,
    storageProvider: 'cloudflare-r2',
    r2Bucket: 'test-bucket',
    r2ObjectKey: 'users/synthetic-user/speaking-recordings/uncertain/original.webm',
    etag: 'synthetic-etag',
    uploadStatus: 'uploaded',
    createdAt: new Date(0).toISOString(),
  };

  const transport = {
    fetchJson: async <T,>(path: string, init?: RequestInit): Promise<T> => {
      assert.equal(path, '/api/sync/media/check');
      const body = JSON.parse(String(init?.body)) as { sha256Checksum: string; category: string };
      if (body.sha256Checksum === originalSha && originalExists) {
        return { exists: true, media } as T;
      }
      return { exists: false, media: null } as T;
    },
    uploadBinary: async (params: { sha256Checksum: string }) => {
      uploadCalls += 1;
      if (params.sha256Checksum === originalSha) {
        const error = Object.assign(new Error('reconciliation persistence failed'), {
          status: 500,
          code: 'MEDIA_RECOVERY_PERSISTENCE_FAILED',
          recovery: {
            objectKey: 'users/synthetic-user/speaking-recordings/uncertain/object.webm',
            sha256Checksum: originalSha,
            category: 'speaking-recordings',
          },
        });
        throw error;
      }
      return {
        deduplicated: false,
        media: { ...media, sha256Checksum: params.sha256Checksum, id: 'unrelated-media' },
      };
    },
    downloadBinary: async () => { throw new Error('not used'); },
  } as SyncTransport;

  const identity = {
    userId: 'synthetic-user',
    storeName: 'speakingRecordings' as const,
    recordId: 'uncertain',
    sha256Checksum: originalSha,
  };
  const firstEngine = makeEngine(new Proxy(meta, {}), transport);
  await assert.rejects(
    () => firstEngine.prepare({ storeName: identity.storeName, recordId: identity.recordId, rawRecord: makeMediaRecord(identity.recordId, originalBytes) }),
    /reconciliation persistence failed/,
  );
  const saved = await meta.getMediaUploadRecovery(identity);
  assert.equal(saved?.status, 'unresolved');
  assert.equal(saved?.objectKey, 'users/synthetic-user/speaking-recordings/uncertain/object.webm');
  assert.equal(uploadCalls, 1);
  await meta.clearUserSyncMeta('synthetic-user');
  assert.ok(await meta.getMediaUploadRecovery(identity), 'routine sync metadata cleanup must not erase an unresolved upload marker');

  // Recreating the sync engine models an application restart while the same
  // persistent IndexedDB-backed metadata adapter remains the storage source.
  const restartedEngine = makeEngine(new Proxy(meta, {}), transport);
  await assert.rejects(
    () => restartedEngine.prepare({ storeName: identity.storeName, recordId: identity.recordId, rawRecord: makeMediaRecord(identity.recordId, originalBytes) }),
    (error: Error & { code?: string; recovery?: { objectKey?: string | null } }) => {
      assert.equal(error.code, 'MEDIA_UPLOAD_UNRESOLVED');
      assert.equal(error.recovery?.objectKey, saved?.objectKey);
      return true;
    },
  );
  assert.equal(uploadCalls, 1, 'unresolved media must not be uploaded again in a later cycle');

  const unrelatedSha = computeSha256HexFromBytes(unrelatedBytes);
  const unrelated = await restartedEngine.prepare({
    storeName: 'speakingRecordings',
    recordId: 'unrelated',
    rawRecord: makeMediaRecord('unrelated', unrelatedBytes),
    binarySha256: unrelatedSha,
  });
  assert.equal(unrelated.sha256Checksum, unrelatedSha);
  assert.equal(uploadCalls, 2, 'an unrelated media operation remains uploadable');

  originalExists = true;
  const recovered = await makeEngine(new Proxy(meta, {}), transport).prepare({
    storeName: identity.storeName,
    recordId: identity.recordId,
    rawRecord: makeMediaRecord(identity.recordId, originalBytes),
  });
  assert.equal(recovered.r2ObjectKey, media.r2ObjectKey);
  assert.equal(await meta.getMediaUploadRecovery(identity), null, 'confirmed server metadata safely clears the marker');
  assert.equal(uploadCalls, 2);
});

test('later sync cycles skip only the unresolved media record and continue unrelated uploads', async () => {
  const meta = new InMemorySyncMetaStore();
  const unresolvedBytes = new Uint8Array([101, 102]);
  const unrelatedBytes = new Uint8Array([111, 112]);
  const unresolvedSha = computeSha256HexFromBytes(unresolvedBytes);
  let unresolvedUploadCalls = 0;
  let unrelatedUploadCalls = 0;
  let pushedIds: string[] = [];
  const emptySnapshot: StoreRecordMap = {
    userSettings: [], learningMaterials: [], audioFiles: [], transcripts: [],
    transcriptSentences: [], vocabulary: [], practiceSessions: [], shadowingSessions: [],
    speakingRecordings: [
      makeMediaRecord('a-unresolved', unresolvedBytes) as unknown as StoreRecordMap['speakingRecordings'][number],
      makeMediaRecord('z-unrelated', unrelatedBytes) as unknown as StoreRecordMap['speakingRecordings'][number],
    ],
    learningProgress: [], conversationHistory: [], subtitleProjects: [],
  };
  const localDb = {
    readAllStoresSnapshot: async () => emptySnapshot,
    applyRemoteSyncWrites: async () => undefined,
  } as LocalSyncDbBridge;
  const transport: SyncTransport = {
    fetchJson: async <T,>(path: string, init?: RequestInit): Promise<T> => {
      if (path.startsWith('/api/sync/pull')) return { changes: [], latestSeq: 0, hasMore: false } as T;
      if (path === '/api/sync/status') return {
        userId: 'synthetic-user', backend: 'memory-preview', latestSeq: 0,
        totalSyncedRecords: 0, perStoreCounts: {}, lastSyncedAt: null,
        mediaBackend: 'local-preview', r2Configured: false,
      } as T;
      if (path === '/api/sync/media/check') return { exists: false, media: null } as T;
      if (path === '/api/sync/push') {
        const body = JSON.parse(String(init?.body)) as { operations: Array<{ storeName: string; recordId: string; operation: 'upsert' | 'delete'; payloadHash: string }> };
        pushedIds = body.operations.map((operation) => operation.recordId);
        return {
          accepted: body.operations.map((operation, index) => ({
            ...operation, serverVersion: 1, serverSeq: index + 1, deletedAt: null,
          })),
          conflicts: [], latestSeq: body.operations.length,
        } as T;
      }
      throw new Error(`Unexpected sync request: ${path}`);
    },
    uploadBinary: async (params) => {
      if (params.recordId === 'a-unresolved') {
        unresolvedUploadCalls += 1;
        throw Object.assign(new Error('simulated ambiguous upload result'), {
          status: 500,
          code: 'MEDIA_RECOVERY_PERSISTENCE_FAILED',
          recovery: {
            objectKey: 'users/synthetic-user/speaking-recordings/a-unresolved/object.webm',
            sha256Checksum: unresolvedSha,
            category: 'speaking-recordings',
          },
        });
      }
      unrelatedUploadCalls += 1;
      return {
        deduplicated: false,
        media: {
          id: 'unrelated-media', userId: 'synthetic-user',
          sha256Checksum: params.sha256Checksum, category: params.category,
          fileName: params.fileName, mimeType: params.mimeType,
          sizeBytes: 2, storageProvider: 'local-preview', r2Bucket: null,
          r2ObjectKey: 'users/synthetic-user/speaking-recordings/z-unrelated/object.webm',
          etag: null, uploadStatus: 'uploaded', createdAt: new Date(0).toISOString(),
        },
      };
    },
    downloadBinary: async () => { throw new Error('not used'); },
  };

  const firstCycle = new CloudSyncEngine({ userId: 'synthetic-user', transport, localDb, metaStore: new Proxy(meta, {}), transientBackoffMs: [0] });
  await assert.rejects(() => firstCycle.runBidirectionalSync(), /simulated ambiguous upload result/);
  assert.equal(unresolvedUploadCalls, 1);
  assert.equal(unrelatedUploadCalls, 0);

  // A new engine instance represents the next application sync cycle. Its
  // metadata adapter reads the persistent unresolved marker before any upload.
  const nextCycle = new CloudSyncEngine({ userId: 'synthetic-user', transport, localDb, metaStore: new Proxy(meta, {}), transientBackoffMs: [0] });
  const outcome = await nextCycle.runBidirectionalSync();
  assert.equal(unresolvedUploadCalls, 1, 'the uncertain operation is not re-uploaded');
  assert.equal(unrelatedUploadCalls, 1, 'an unrelated media record still uploads');
  assert.deepEqual(pushedIds, ['z-unrelated']);
  assert.match(outcome.errorMessage || '', /1 media upload\(s\) remain unresolved/);
  assert.equal(outcome.pendingChangesCount, 1);
});
