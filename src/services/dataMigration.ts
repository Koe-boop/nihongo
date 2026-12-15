import {
  ALL_STORE_NAMES,
  BackupExportResult,
  BackupProgressEvent,
  BackupStoreName,
  StoreRecordMap,
} from '../database/backupEngine';
import { RemoteSyncLocalWrite } from '../database/db';
import { SyncMetaStorageAdapter, SyncTrackedRecordState } from '../database/syncMetaDb';
import {
  MigrationAssessment,
  MigrationBackupReceipt,
  MigrationConflictChoice,
  MigrationConflictItem,
  MigrationFailedItem,
  MigrationProgressState,
  MigrationStoreAssessment,
  MigrationVerificationCheck,
  MigrationVerificationReport,
  MigrationVerificationStoreRow,
  ServerMigrationInspectDigest,
  SyncStoreName,
} from '../types';
import {
  buildCanonicalPayloadForHash,
  computeRecordPayloadHash,
  computeSha256HexFromBlob,
  describeRecordForUi,
  getClientUpdatedAt,
  getRecordId,
  indexSnapshotWithHashes,
  isDefaultUntouchedSeedRecord,
  retryWithExponentialBackoff,
  ServerMediaMetadata,
  ServerSyncPullResponse,
  ServerSyncPushOperation,
  ServerSyncPushResponse,
  SyncTransport,
} from './syncEngine';

export const MIGRATION_STORE_ORDER: readonly SyncStoreName[] = [
  'userSettings',
  'learningProgress',
  'learningMaterials',
  'transcripts',
  'transcriptSentences',
  'audioFiles',
  'vocabulary',
  'practiceSessions',
  'shadowingSessions',
  'speakingRecordings',
  'conversationHistory',
  'subtitleProjects',
] as const;

export const MIGRATION_PUSH_CHUNK_SIZE = 50;

export interface LocalMigrationDbBridge {
  readAllStoresSnapshot(): Promise<StoreRecordMap>;
  applyRemoteSyncWrites(writes: RemoteSyncLocalWrite[]): Promise<void>;
  exportFullBackup(onProgress?: (evt: BackupProgressEvent) => void): Promise<BackupExportResult>;
}

function isBlobLike(val: unknown): val is Blob {
  if (!val || typeof val !== 'object') return false;
  if (typeof Blob !== 'undefined' && val instanceof Blob) return true;
  const candidate = val as { arrayBuffer?: unknown; size?: unknown };
  return typeof candidate.arrayBuffer === 'function' && typeof candidate.size === 'number';
}

function stripMediaTransportFields(
  storeName: SyncStoreName,
  payload: Record<string, unknown>
): Record<string, unknown> {
  if (storeName !== 'audioFiles' && storeName !== 'speakingRecordings') {
    return structuredClone(payload);
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (
      k === 'r2ObjectKey' ||
      k === 'r2Bucket' ||
      k === 'storageProvider' ||
      k === 'etag' ||
      k === 'uploadStatus' ||
      k === 'sha256Checksum'
    ) {
      continue;
    }
    clean[k] = structuredClone(v);
  }
  return clean;
}

function mergeHighestLearningProgressPayload(
  local: Record<string, unknown>,
  remote: Record<string, unknown>
): Record<string, unknown> {
  const numMax = (k: string) => Math.max(Number(local[k] || 0), Number(remote[k] || 0));
  const localLast = String(local.lastActiveDate || '');
  const remoteLast = String(remote.lastActiveDate || '');
  const latestDate = localLast >= remoteLast ? localLast : remoteLast;
  const todayDate = String(local.todayDate || remote.todayDate || latestDate);

  return {
    ...remote,
    ...local,
    id: 'default',
    totalListeningSeconds: numMax('totalListeningSeconds'),
    speakingPracticeCount: numMax('speakingPracticeCount'),
    shadowingPracticeCount: numMax('shadowingPracticeCount'),
    vocabularyLearnedCount: numMax('vocabularyLearnedCount'),
    streakDays: numMax('streakDays'),
    lastActiveDate: latestDate,
    todayDate,
    todayListeningSeconds: numMax('todayListeningSeconds'),
    todaySpeakingCount: numMax('todaySpeakingCount'),
    todayShadowingCount: numMax('todayShadowingCount'),
    todayVocabularyCount: numMax('todayVocabularyCount'),
  };
}

function createMigrationRunId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `mig_${crypto.randomUUID()}`;
  }
  return `mig_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function createInitialMigrationProgress(
  userId: string,
  verifiedBackup: MigrationBackupReceipt | null = null
): MigrationProgressState {
  const nowIso = new Date().toISOString();
  return {
    migrationId: createMigrationRunId(),
    userId,
    status: 'idle',
    stage: 'idle',
    startedAt: null,
    updatedAt: nowIso,
    completedAt: null,
    verifiedBackup,
    totalRecordsToProcess: 0,
    processedRecords: 0,
    migratedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    pulledCloudOnlyCount: 0,
    mediaTotalCount: 0,
    mediaUploadedCount: 0,
    mediaDeduplicatedCount: 0,
    mediaBytesTotal: 0,
    mediaBytesUploaded: 0,
    estimatedRemainingSeconds: null,
    processedKeys: [],
    failedItems: [],
    conflictDecisions: {},
    lastError: null,
  };
}

/**
 * Step 1 (Prompt 8 §3): 100% Read-Only Assessment of all 12 IndexedDB stores,
 * relationships, nested payloads, binary Blobs, duplicates, sync metadata, and cloud state.
 * Never mutates local IndexedDB or cloud data.
 */
export async function assessLocalDataForMigration(params: {
  userId: string | null;
  localDb: Pick<LocalMigrationDbBridge, 'readAllStoresSnapshot'>;
  metaStore?: Pick<SyncMetaStorageAdapter, 'listRecordStates' | 'listConflicts'>;
  transport?: Pick<SyncTransport, 'fetchJson'>;
  previousDecisions?: Record<string, Exclude<MigrationConflictChoice, 'pending'>>;
}): Promise<MigrationAssessment> {
  const snapshot = await params.localDb.readAllStoresSnapshot();
  const { localMap } = await indexSnapshotWithHashes(snapshot);

  const trackedStates =
    params.userId && params.metaStore ? await params.metaStore.listRecordStates(params.userId) : [];

  let cloudDigest: ServerMigrationInspectDigest | null = null;
  const warnings: string[] = [];
  if (params.userId && params.transport) {
    try {
      cloudDigest = await retryWithExponentialBackoff(
        () =>
          params.transport!.fetchJson<ServerMigrationInspectDigest>(
            '/api/sync/migration/inspect',
            { method: 'GET' }
          ),
        { delaysMs: [250] }
      );
    } catch (err) {
      warnings.push(
        `Cloud inspection skipped (${
          err instanceof Error ? err.message : 'offline or unavailable'
        }). Assessment reflects local IndexedDB state.`
      );
    }
  }

  // Reference sets across local IndexedDB
  const localMaterials = new Set(
    ((snapshot.learningMaterials ?? []) as Array<{ id?: string }>)
      .map((m) => m.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
  );
  const localTranscripts = new Set(
    ((snapshot.transcripts ?? []) as Array<{ id?: string }>)
      .map((t) => t.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
  );
  const localAudioFiles = new Set(
    ((snapshot.audioFiles ?? []) as Array<{ id?: string }>)
      .map((a) => a.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
  );

  // Build cloud map keyed by storeName::recordId
  const cloudMap = new Map<
    string,
    {
      storeName: SyncStoreName;
      recordId: string;
      payload: Record<string, unknown> | null;
      payloadHash: string;
      serverVersion: number;
      serverSeq: number;
      updatedAt: string;
    }
  >();
  if (cloudDigest) {
    for (const ent of cloudDigest.entities) {
      cloudMap.set(`${ent.storeName}::${ent.recordId}`, ent);
    }
  }

  const missingReferences: string[] = [];
  const duplicateIssues: string[] = [];
  const conflicts: MigrationConflictItem[] = [];
  const perStore: MigrationStoreAssessment[] = [];

  let totalLocalRecords = 0;
  let totalBinaryFiles = 0;
  let totalBinaryBytes = 0;
  let localOnlyTotal = 0;
  let alreadySyncedTotal = 0;
  let cloudOnlyTotal = 0;
  let conflictTotal = 0;

  for (const storeName of MIGRATION_STORE_ORDER) {
    const records = (snapshot[storeName] ?? []) as unknown as Array<Record<string, unknown>>;
    const seenIds = new Set<string>();
    const seenTranscriptMatIds = new Set<string>();

    let storeDupes = 0;
    let storeMissingRefs = 0;
    let storeDefaultSeeds = 0;
    let storeBinFiles = 0;
    let storeBinBytes = 0;
    let storeLocalOnly = 0;
    let storeAlreadySynced = 0;
    let storeConflicts = 0;

    for (const rec of records) {
      const id = getRecordId(rec);
      if (!id) {
        storeDupes += 1;
        duplicateIssues.push(`${storeName}: record without primary key "id"`);
        continue;
      }
      if (seenIds.has(id)) {
        storeDupes += 1;
        duplicateIssues.push(`${storeName}: duplicate primary key "${id}"`);
      }
      seenIds.add(id);

      if (storeName === 'learningMaterials') {
        if (typeof rec.audioFileId === 'string' && rec.audioFileId && !rec.isSample) {
          if (!localAudioFiles.has(rec.audioFileId)) {
            storeMissingRefs += 1;
            missingReferences.push(
              `learningMaterials[${id}].audioFileId -> missing audioFiles[${rec.audioFileId}]`
            );
          }
        }
        if (typeof rec.transcriptId === 'string' && rec.transcriptId) {
          if (!localTranscripts.has(rec.transcriptId)) {
            storeMissingRefs += 1;
            missingReferences.push(
              `learningMaterials[${id}].transcriptId -> missing transcripts[${rec.transcriptId}]`
            );
          }
        }
      } else if (storeName === 'transcripts') {
        const matId = typeof rec.materialId === 'string' ? rec.materialId : '';
        if (matId) {
          if (seenTranscriptMatIds.has(matId)) {
            storeDupes += 1;
            duplicateIssues.push(`transcripts[${id}]: duplicate materialId "${matId}"`);
          }
          seenTranscriptMatIds.add(matId);
          if (!rec.isSample && !localMaterials.has(matId)) {
            storeMissingRefs += 1;
            missingReferences.push(
              `transcripts[${id}].materialId -> missing learningMaterials[${matId}]`
            );
          }
        }
      } else if (storeName === 'transcriptSentences') {
        const trId = typeof rec.transcriptId === 'string' ? rec.transcriptId : '';
        if (trId && !localTranscripts.has(trId)) {
          storeMissingRefs += 1;
          missingReferences.push(
            `transcriptSentences[${id}].transcriptId -> missing transcripts[${trId}]`
          );
        }
      } else if (storeName === 'audioFiles') {
        const matId = typeof rec.materialId === 'string' ? rec.materialId : '';
        if (matId && !localMaterials.has(matId)) {
          storeMissingRefs += 1;
          missingReferences.push(
            `audioFiles[${id}].materialId -> missing learningMaterials[${matId}]`
          );
        }
        const sizeBytes = isBlobLike(rec.blob)
          ? rec.blob.size
          : Number(rec.sizeBytes || 0);
        storeBinFiles += 1;
        storeBinBytes += sizeBytes;
      } else if (storeName === 'speakingRecordings') {
        const sizeBytes = isBlobLike(rec.blob)
          ? rec.blob.size
          : Number(rec.sizeBytes || 0);
        storeBinFiles += 1;
        storeBinBytes += sizeBytes;
      } else if (storeName === 'shadowingSessions') {
        const matId = typeof rec.materialId === 'string' ? rec.materialId : '';
        if (matId && !localMaterials.has(matId)) {
          storeMissingRefs += 1;
          missingReferences.push(
            `shadowingSessions[${id}].materialId -> missing learningMaterials[${matId}]`
          );
        }
      }

      if (isDefaultUntouchedSeedRecord(storeName, rec) || rec.isSample === true) {
        storeDefaultSeeds += 1;
      }

      const key = `${storeName}::${id}`;
      const indexed = localMap.get(key);
      const cloudEnt = cloudMap.get(key);

      if (!cloudDigest) {
        storeLocalOnly += 1;
      } else if (!cloudEnt) {
        storeLocalOnly += 1;
      } else if (indexed && indexed.payloadHash === cloudEnt.payloadHash) {
        storeAlreadySynced += 1;
      } else if (isDefaultUntouchedSeedRecord(storeName, rec)) {
        // Untouched local default settings/progress should adopt existing cloud account data
        // rather than triggering a false conflict or overwriting cloud data.
        storeAlreadySynced += 1;
      } else {
        storeConflicts += 1;
        const localUi = describeRecordForUi(storeName, id, rec);
        const remoteUi = describeRecordForUi(storeName, id, cloudEnt.payload);
        const prevChoice = params.previousDecisions?.[key];
        conflicts.push({
          id: key,
          storeName,
          recordId: id,
          summaryLabel: localUi.summaryLabel,
          localPreview: localUi.preview,
          remotePreview: remoteUi.preview,
          localPayloadHash: indexed?.payloadHash ?? '',
          remotePayloadHash: cloudEnt.payloadHash,
          remoteVersion: cloudEnt.serverVersion,
          remoteSeq: cloudEnt.serverSeq,
          remoteUpdatedAt: cloudEnt.updatedAt,
          choice: prevChoice ?? 'pending',
        });
      }
    }

    let storeCloudCount: number | null = cloudDigest ? 0 : null;
    let storeCloudOnly = 0;
    if (cloudDigest) {
      for (const ent of cloudDigest.entities) {
        if (ent.storeName !== storeName) continue;
        storeCloudCount = (storeCloudCount ?? 0) + 1;
        if (!localMap.has(`${ent.storeName}::${ent.recordId}`)) {
          storeCloudOnly += 1;
        }
      }
    }

    totalLocalRecords += records.length;
    totalBinaryFiles += storeBinFiles;
    totalBinaryBytes += storeBinBytes;
    localOnlyTotal += storeLocalOnly;
    alreadySyncedTotal += storeAlreadySynced;
    cloudOnlyTotal += storeCloudOnly;
    conflictTotal += storeConflicts;

    perStore.push({
      storeName,
      localCount: records.length,
      cloudCount: storeCloudCount,
      localOnlyCount: storeLocalOnly,
      alreadySyncedCount: storeAlreadySynced,
      cloudOnlyCount: storeCloudOnly,
      conflictCount: storeConflicts,
      defaultSeedCount: storeDefaultSeeds,
      duplicateCount: storeDupes,
      missingRefCount: storeMissingRefs,
      binaryFilesCount: storeBinFiles,
      binaryBytes: storeBinBytes,
    });
  }

  const trackedMap = new Map(trackedStates.map((s) => [`${s.storeName}::${s.recordId}`, s]));
  let existingPendingSyncCount = 0;
  for (const [key, localEntry] of localMap.entries()) {
    const tracked = trackedMap.get(key);
    if (!tracked || tracked.deletedAt !== null || tracked.payloadHash !== localEntry.payloadHash) {
      existingPendingSyncCount += 1;
    }
  }

  return {
    assessedAt: new Date().toISOString(),
    dbName: 'nihongo_studio_db',
    dbVersion: 3,
    isAuthenticated: Boolean(params.userId),
    userId: params.userId,
    totalLocalRecords,
    totalCloudRecords: cloudDigest ? cloudDigest.entities.length : null,
    totalBinaryFiles,
    totalBinaryBytes,
    localOnlyTotal,
    alreadySyncedTotal,
    cloudOnlyTotal,
    conflictTotal,
    missingReferences,
    duplicateIssues,
    existingTrackedCount: trackedStates.length,
    existingPendingSyncCount,
    perStore,
    conflicts,
    warnings,
    readOnlyNote:
      'Read-only inspection completed. Zero records in nihongo_studio_db v3 or cloud storage were altered.',
  };
}

export async function createAndVerifyMigrationBackup(params: {
  userId: string;
  localDb: Pick<LocalMigrationDbBridge, 'exportFullBackup'>;
  metaStore: SyncMetaStorageAdapter;
  onProgress?: (evt: BackupProgressEvent) => void;
}): Promise<{ backupResult: BackupExportResult; receipt: MigrationBackupReceipt; state: MigrationProgressState }> {
  const backupResult = await params.localDb.exportFullBackup(params.onProgress);
  if (!backupResult.overallChecksum || !/^[a-f0-9]{64}$/i.test(backupResult.overallChecksum)) {
    throw new Error('Backup integrity SHA-256 verification failed.');
  }

  const receipt: MigrationBackupReceipt = {
    verified: true,
    fileName: backupResult.fileName,
    fileSizeBytes: backupResult.fileSizeBytes,
    overallChecksum: backupResult.overallChecksum,
    totalRecords: backupResult.totalRecords,
    totalBinaryFiles: backupResult.totalBinaryFiles,
    createdAt: backupResult.exportedAt,
  };

  const existing =
    (await params.metaStore.getMigrationState(params.userId)) ??
    createInitialMigrationProgress(params.userId, receipt);
  const updated: MigrationProgressState = {
    ...existing,
    verifiedBackup: receipt,
    updatedAt: new Date().toISOString(),
  };
  await params.metaStore.saveMigrationState(params.userId, updated);
  return { backupResult, receipt, state: updated };
}

export function buildMigrationBackupReceiptFromExport(
  result: BackupExportResult
): MigrationBackupReceipt {
  if (!result.overallChecksum || !/^[a-f0-9]{64}$/i.test(result.overallChecksum)) {
    throw new Error('Backup result missing valid SHA-256 overallChecksum.');
  }
  return {
    verified: true,
    fileName: result.fileName,
    fileSizeBytes: result.fileSizeBytes,
    overallChecksum: result.overallChecksum,
    totalRecords: result.totalRecords,
    totalBinaryFiles: result.totalBinaryFiles,
    createdAt: result.exportedAt,
  };
}

export class MigrationPausedSignal extends Error {
  constructor() {
    super('Migration paused safely at checkpoint.');
    this.name = 'MigrationPausedSignal';
  }
}

export class DataMigrationRunner {
  private readonly userId: string;
  private readonly localDb: LocalMigrationDbBridge;
  private readonly metaStore: SyncMetaStorageAdapter;
  private readonly transport: SyncTransport;
  private readonly transientBackoffMs: readonly number[];

  constructor(params: {
    userId: string;
    localDb: LocalMigrationDbBridge;
    metaStore: SyncMetaStorageAdapter;
    transport: SyncTransport;
    transientBackoffMs?: readonly number[];
  }) {
    this.userId = params.userId;
    this.localDb = params.localDb;
    this.metaStore = params.metaStore;
    this.transport = params.transport;
    this.transientBackoffMs = params.transientBackoffMs ?? [250, 700];
  }

  async loadState(): Promise<MigrationProgressState> {
    const existing = await this.metaStore.getMigrationState(this.userId);
    return existing ?? createInitialMigrationProgress(this.userId);
  }

  async setConflictDecision(
    key: string,
    choice: Exclude<MigrationConflictChoice, 'pending'>
  ): Promise<MigrationProgressState> {
    const state = await this.loadState();
    state.conflictDecisions[key] = choice;
    state.updatedAt = new Date().toISOString();
    await this.metaStore.saveMigrationState(this.userId, state);
    return state;
  }

  private updateTimingEstimate(state: MigrationProgressState, startedMs: number): void {
    const remaining = Math.max(0, state.totalRecordsToProcess - state.processedRecords);
    if (state.processedRecords <= 0 || remaining === 0) {
      state.estimatedRemainingSeconds = remaining === 0 ? 0 : null;
      return;
    }
    const elapsedMs = Math.max(100, Date.now() - startedMs);
    const msPerItem = elapsedMs / state.processedRecords;
    state.estimatedRemainingSeconds = Math.max(1, Math.ceil((msPerItem * remaining) / 1000));
  }

  private async uploadOrDeduplicateMedia(params: {
    storeName: 'audioFiles' | 'speakingRecordings';
    recordId: string;
    rawRecord: Record<string, unknown>;
    binarySha256?: string;
  }): Promise<{
    payload: Record<string, unknown>;
    deduplicated: boolean;
    uploadedBytes: number;
  }> {
    const category = params.storeName === 'audioFiles' ? 'audio-files' : 'speaking-recordings';
    const blob = isBlobLike(params.rawRecord.blob) ? params.rawRecord.blob : null;
    const sha256Checksum =
      params.binarySha256 ||
      (blob ? await computeSha256HexFromBlob(blob) : String(params.rawRecord.sha256Checksum || ''));

    const basePayload = buildCanonicalPayloadForHash(
      params.storeName,
      params.rawRecord,
      sha256Checksum || undefined
    );

    if (!sha256Checksum || !blob || blob.size === 0) {
      return { payload: basePayload, deduplicated: true, uploadedBytes: 0 };
    }

    const checkRes = await retryWithExponentialBackoff(
      () =>
        this.transport.fetchJson<{ exists: boolean; media: ServerMediaMetadata | null }>(
          '/api/sync/media/check',
          {
            method: 'POST',
            body: JSON.stringify({ sha256Checksum, category }),
          }
        ),
      { delaysMs: this.transientBackoffMs }
    );

    let deduplicated = false;
    let uploadedBytes = 0;
    let mediaMeta = checkRes.exists ? checkRes.media : null;

    if (mediaMeta) {
      deduplicated = true;
    } else {
      const fileName = String(
        params.rawRecord.fileName ||
          (category === 'audio-files' ? `${params.recordId}.mp3` : `${params.recordId}.webm`)
      );
      const mimeType = String(params.rawRecord.mimeType || 'audio/webm');
      const uploaded = await retryWithExponentialBackoff(
        () =>
          this.transport.uploadBinary({
            category,
            recordId: params.recordId,
            fileName,
            mimeType,
            sha256Checksum,
            blob,
          }),
        { delaysMs: this.transientBackoffMs }
      );
      mediaMeta = uploaded.media;
      deduplicated = uploaded.deduplicated;
      uploadedBytes = deduplicated ? 0 : blob.size;
    }

    return {
      payload: {
        ...basePayload,
        sha256Checksum: mediaMeta.sha256Checksum,
        r2Bucket: mediaMeta.r2Bucket,
        r2ObjectKey: mediaMeta.r2ObjectKey,
        storageProvider: mediaMeta.storageProvider,
        etag: mediaMeta.etag,
      },
      deduplicated,
      uploadedBytes,
    };
  }

  private async downloadCloudEntityToLocal(
    storeName: SyncStoreName,
    recordId: string,
    payload: Record<string, unknown> | null,
    existingLocalRecord: Record<string, unknown> | null,
    existingBinarySha256?: string
  ): Promise<Record<string, unknown> | null> {
    if (!payload) return null;
    const localRec = stripMediaTransportFields(storeName, payload);
    if (storeName !== 'audioFiles' && storeName !== 'speakingRecordings') {
      return localRec;
    }

    const expectedSha =
      typeof payload.sha256Checksum === 'string' ? payload.sha256Checksum.toLowerCase() : '';
    const objectKey = typeof payload.r2ObjectKey === 'string' ? payload.r2ObjectKey : '';
    const mimeType = String(payload.mimeType || 'audio/webm');

    if (
      existingLocalRecord &&
      isBlobLike(existingLocalRecord.blob) &&
      (!expectedSha || existingBinarySha256 === expectedSha)
    ) {
      localRec.blob = existingLocalRecord.blob;
      return localRec;
    }

    if (objectKey || expectedSha) {
      const downloaded = await retryWithExponentialBackoff(
        () =>
          this.transport.downloadBinary({
            objectKey: objectKey || undefined,
            sha256: expectedSha || undefined,
            expectedSha256: expectedSha || undefined,
          }),
        { delaysMs: this.transientBackoffMs }
      );
      localRec.blob = new Blob([new Uint8Array(downloaded.buffer)], {
        type: downloaded.mimeType || mimeType,
      });
    }
    return localRec;
  }

  async runMigration(options: {
    verifiedBackup?: MigrationBackupReceipt | null;
    conflictDecisions?: Record<string, Exclude<MigrationConflictChoice, 'pending'>>;
    resumeExisting?: boolean;
    shouldPause?: () => boolean;
    onProgress?: (state: MigrationProgressState) => void;
  } = {}): Promise<MigrationProgressState> {
    const existingState = await this.metaStore.getMigrationState(this.userId);
    const verifiedBackup = options.verifiedBackup ?? existingState?.verifiedBackup ?? null;

    if (!verifiedBackup || !verifiedBackup.verified || !verifiedBackup.overallChecksum) {
      throw new Error(
        'Backup verification is required before migration. Create or verify a Full Database Backup first.'
      );
    }

    const resumeMode = Boolean(
      options.resumeExisting &&
        existingState &&
        (existingState.status === 'paused' ||
          existingState.status === 'awaiting-conflicts' ||
          existingState.status === 'failed' ||
          existingState.status === 'migrating')
    );

    const state: MigrationProgressState = resumeMode && existingState
      ? {
          ...structuredClone(existingState),
          verifiedBackup,
          status: 'migrating',
          stage: 'planning',
          lastError: null,
          updatedAt: new Date().toISOString(),
          conflictDecisions: {
            ...existingState.conflictDecisions,
            ...(options.conflictDecisions ?? {}),
          },
        }
      : {
          ...createInitialMigrationProgress(this.userId, verifiedBackup),
          status: 'migrating',
          stage: 'planning',
          startedAt: new Date().toISOString(),
          conflictDecisions: {
            ...(existingState?.conflictDecisions ?? {}),
            ...(options.conflictDecisions ?? {}),
          },
        };

    const emit = async () => {
      state.updatedAt = new Date().toISOString();
      await this.metaStore.saveMigrationState(this.userId, state);
      options.onProgress?.(structuredClone(state));
    };

    const runStartedMs = Date.now();
    await emit();

    const checkPause = async () => {
      if (options.shouldPause?.()) {
        state.status = 'paused';
        state.stage = 'paused';
        state.estimatedRemainingSeconds = null;
        await emit();
        throw new MigrationPausedSignal();
      }
    };

    try {
      const snapshot = await this.localDb.readAllStoresSnapshot();
      const { localMap } = await indexSnapshotWithHashes(snapshot);
      const cloudDigest = await retryWithExponentialBackoff(
        () =>
          this.transport.fetchJson<ServerMigrationInspectDigest>(
            '/api/sync/migration/inspect',
            { method: 'GET' }
          ),
        { delaysMs: this.transientBackoffMs }
      );

      const cloudMap = new Map(
        cloudDigest.entities.map((ent) => [`${ent.storeName}::${ent.recordId}`, ent])
      );
      const processedSet = new Set(state.processedKeys);
      const trackedToSave: SyncTrackedRecordState[] = [];
      const failedKeysSet = new Set<string>();

      // Identify categories deterministically
      const localOrderedEntries: Array<{
        key: string;
        storeName: SyncStoreName;
        recordId: string;
        rawRecord: Record<string, unknown>;
        payloadHash: string;
        binarySha256?: string;
      }> = [];

      for (const storeName of MIGRATION_STORE_ORDER) {
        const rows = (snapshot[storeName] ?? []) as unknown as Array<Record<string, unknown>>;
        for (const rec of rows) {
          const id = getRecordId(rec);
          if (!id) continue;
          const key = `${storeName}::${id}`;
          const indexed = localMap.get(key);
          if (indexed) {
            localOrderedEntries.push({ key, ...indexed });
          }
        }
      }

      const cloudOnlyEntities = cloudDigest.entities.filter(
        (ent) => !localMap.has(`${ent.storeName}::${ent.recordId}`)
      );

      // Compute work items for progress tracking on fresh start (or reconcile totals on resume)
      const mediaCandidates = localOrderedEntries.filter(
        (e) =>
          (e.storeName === 'audioFiles' || e.storeName === 'speakingRecordings') &&
          !processedSet.has(e.key)
      );
      let mediaBytesTotal = 0;
      for (const mc of mediaCandidates) {
        if (isBlobLike(mc.rawRecord.blob)) {
          mediaBytesTotal += mc.rawRecord.blob.size;
        }
      }

      if (!resumeMode) {
        state.totalRecordsToProcess = localOrderedEntries.length + cloudOnlyEntities.length;
        state.mediaTotalCount = mediaCandidates.length;
        state.mediaBytesTotal = mediaBytesTotal;
        state.failedItems = [];
        state.failedCount = 0;
      } else {
        state.totalRecordsToProcess = Math.max(
          state.totalRecordsToProcess,
          localOrderedEntries.length + cloudOnlyEntities.length
        );
        if (state.mediaTotalCount === 0 && mediaCandidates.length > 0) {
          state.mediaTotalCount = mediaCandidates.length;
          state.mediaBytesTotal = mediaBytesTotal;
        }
      }
      await emit();

      // -----------------------------------------------------------------------
      // Phase A: Preserve & Pull Cloud-Only Records into Local IndexedDB
      // -----------------------------------------------------------------------
      if (cloudOnlyEntities.length > 0) {
        state.stage = 'pulling-cloud';
        await emit();

        const writesToApply: RemoteSyncLocalWrite[] = [];
        const newTrackedStates: SyncTrackedRecordState[] = [];

        for (const ent of cloudOnlyEntities) {
          await checkPause();
          const key = `${ent.storeName}::${ent.recordId}`;
          if (processedSet.has(key)) continue;

          try {
            const reconstructed = await this.downloadCloudEntityToLocal(
              ent.storeName,
              ent.recordId,
              ent.payload,
              null
            );
            if (reconstructed) {
              writesToApply.push({
                storeName: ent.storeName as BackupStoreName,
                operation: 'upsert',
                recordId: ent.recordId,
                record: reconstructed,
              });
              newTrackedStates.push({
                compoundKey: `${this.userId}::${key}`,
                userId: this.userId,
                storeName: ent.storeName,
                recordId: ent.recordId,
                serverVersion: ent.serverVersion,
                payloadHash: ent.payloadHash,
                deletedAt: null,
                updatedAt: new Date().toISOString(),
              });
              processedSet.add(key);
              state.processedKeys.push(key);
              state.pulledCloudOnlyCount += 1;
              state.processedRecords += 1;
              this.updateTimingEstimate(state, runStartedMs);
            }
          } catch (err) {
            failedKeysSet.add(key);
            const ui = describeRecordForUi(ent.storeName, ent.recordId, ent.payload);
            this.upsertFailedItem(state, {
              key,
              storeName: ent.storeName,
              recordId: ent.recordId,
              stage: 'record',
              label: ui.summaryLabel,
              error: err instanceof Error ? err.message : 'Failed pulling cloud record',
            });
          }
        }

        if (writesToApply.length > 0) {
          await this.localDb.applyRemoteSyncWrites(writesToApply);
          await this.metaStore.upsertRecordStates(this.userId, newTrackedStates);
        }
        await emit();
      }

      // -----------------------------------------------------------------------
      // Phase B: Classify Local Records (Already Synced / Conflicts / Safe Uploads)
      // -----------------------------------------------------------------------
      const pendingUploadOps: Array<{
        key: string;
        storeName: SyncStoreName;
        recordId: string;
        rawRecord: Record<string, unknown>;
        payloadHash: string;
        binarySha256?: string;
        expectedBaseVersion: number | null;
        customPayload?: Record<string, unknown>;
        extraKeepBothRecord?: Record<string, unknown>;
      }> = [];
      const unresolvedConflictKeys: string[] = [];

      for (const entry of localOrderedEntries) {
        if (processedSet.has(entry.key)) {
          continue;
        }

        const cloudEnt = cloudMap.get(entry.key);

        if (!cloudEnt) {
          pendingUploadOps.push({
            ...entry,
            expectedBaseVersion: null,
          });
          continue;
        }

        // Exact SHA-256 hash match -> already safely in cloud, mark tracked without re-uploading
        if (entry.payloadHash === cloudEnt.payloadHash) {
          processedSet.add(entry.key);
          state.processedKeys.push(entry.key);
          state.skippedCount += 1;
          state.processedRecords += 1;
          trackedToSave.push({
            compoundKey: `${this.userId}::${entry.key}`,
            userId: this.userId,
            storeName: entry.storeName,
            recordId: entry.recordId,
            serverVersion: cloudEnt.serverVersion,
            payloadHash: cloudEnt.payloadHash,
            deletedAt: null,
            updatedAt: new Date().toISOString(),
          });
          continue;
        }

        // Untouched local default seed adopts existing cloud record non-destructively
        if (isDefaultUntouchedSeedRecord(entry.storeName, entry.rawRecord)) {
          const adopted = await this.downloadCloudEntityToLocal(
            entry.storeName,
            entry.recordId,
            cloudEnt.payload,
            entry.rawRecord,
            entry.binarySha256
          );
          if (adopted) {
            await this.localDb.applyRemoteSyncWrites([
              {
                storeName: entry.storeName as BackupStoreName,
                operation: 'upsert',
                recordId: entry.recordId,
                record: adopted,
              },
            ]);
          }
          processedSet.add(entry.key);
          state.processedKeys.push(entry.key);
          state.skippedCount += 1;
          state.processedRecords += 1;
          trackedToSave.push({
            compoundKey: `${this.userId}::${entry.key}`,
            userId: this.userId,
            storeName: entry.storeName,
            recordId: entry.recordId,
            serverVersion: cloudEnt.serverVersion,
            payloadHash: cloudEnt.payloadHash,
            deletedAt: null,
            updatedAt: new Date().toISOString(),
          });
          continue;
        }

        // Real differing conflict: requires explicit user decision!
        const decision = state.conflictDecisions[entry.key];
        if (!decision) {
          unresolvedConflictKeys.push(entry.key);
          continue;
        }

        if (decision === 'keep-cloud') {
          const pulled = await this.downloadCloudEntityToLocal(
            entry.storeName,
            entry.recordId,
            cloudEnt.payload,
            entry.rawRecord,
            entry.binarySha256
          );
          if (pulled) {
            await this.localDb.applyRemoteSyncWrites([
              {
                storeName: entry.storeName as BackupStoreName,
                operation: 'upsert',
                recordId: entry.recordId,
                record: pulled,
              },
            ]);
          }
          processedSet.add(entry.key);
          state.processedKeys.push(entry.key);
          state.skippedCount += 1;
          state.processedRecords += 1;
          trackedToSave.push({
            compoundKey: `${this.userId}::${entry.key}`,
            userId: this.userId,
            storeName: entry.storeName,
            recordId: entry.recordId,
            serverVersion: cloudEnt.serverVersion,
            payloadHash: cloudEnt.payloadHash,
            deletedAt: null,
            updatedAt: new Date().toISOString(),
          });
          await this.metaStore.removeConflict(this.userId, entry.storeName, entry.recordId);
        } else if (decision === 'keep-local') {
          pendingUploadOps.push({
            ...entry,
            expectedBaseVersion: cloudEnt.serverVersion,
          });
        } else if (decision === 'keep-both') {
          if (entry.storeName === 'learningProgress') {
            const merged = mergeHighestLearningProgressPayload(
              entry.rawRecord,
              cloudEnt.payload || {}
            );
            const mergedHash = computeRecordPayloadHash(entry.storeName, merged);
            await this.localDb.applyRemoteSyncWrites([
              {
                storeName: 'learningProgress',
                operation: 'upsert',
                recordId: 'default',
                record: merged,
              },
            ]);
            pendingUploadOps.push({
              ...entry,
              rawRecord: merged,
              payloadHash: mergedHash,
              expectedBaseVersion: cloudEnt.serverVersion,
            });
          } else if (entry.storeName === 'userSettings') {
            // Settings singleton cannot duplicate ID; treat keep-both safely by keeping cloud unless user selects keep-local
            unresolvedConflictKeys.push(entry.key);
          } else {
            // Keep cloud at original ID AND save local copy under a new ID & push both
            const suffix = Math.random().toString(36).slice(2, 7);
            const copyId = `${entry.recordId}__local_${suffix}`;
            const localCopy = {
              ...structuredClone(entry.rawRecord),
              id: copyId,
            };
            const copyHash = computeRecordPayloadHash(
              entry.storeName,
              localCopy,
              entry.binarySha256
            );

            // Apply cloud to original ID locally + write localCopy
            const cloudLocal = await this.downloadCloudEntityToLocal(
              entry.storeName,
              entry.recordId,
              cloudEnt.payload,
              entry.rawRecord,
              entry.binarySha256
            );
            const writes: RemoteSyncLocalWrite[] = [];
            if (cloudLocal) {
              writes.push({
                storeName: entry.storeName as BackupStoreName,
                operation: 'upsert',
                recordId: entry.recordId,
                record: cloudLocal,
              });
            }
            writes.push({
              storeName: entry.storeName as BackupStoreName,
              operation: 'upsert',
              recordId: copyId,
              record: localCopy,
            });
            await this.localDb.applyRemoteSyncWrites(writes);

            trackedToSave.push({
              compoundKey: `${this.userId}::${entry.key}`,
              userId: this.userId,
              storeName: entry.storeName,
              recordId: entry.recordId,
              serverVersion: cloudEnt.serverVersion,
              payloadHash: cloudEnt.payloadHash,
              deletedAt: null,
              updatedAt: new Date().toISOString(),
            });
            await this.metaStore.removeConflict(this.userId, entry.storeName, entry.recordId);

            pendingUploadOps.push({
              key: `${entry.storeName}::${copyId}`,
              storeName: entry.storeName,
              recordId: copyId,
              rawRecord: localCopy,
              payloadHash: copyHash,
              binarySha256: entry.binarySha256,
              expectedBaseVersion: null,
            });
            processedSet.add(entry.key);
            state.processedKeys.push(entry.key);
            state.processedRecords += 1;
          }
        }
      }

      if (trackedToSave.length > 0) {
        await this.metaStore.upsertRecordStates(this.userId, trackedToSave);
      }
      this.updateTimingEstimate(state, runStartedMs);
      await emit();

      // -----------------------------------------------------------------------
      // Phase C: Upload Binary Media to R2 / Storage (Resumable & Deduplicated)
      // -----------------------------------------------------------------------
      const readyPayloadByKey = new Map<string, Record<string, unknown>>();
      const mediaQueue = pendingUploadOps.filter(
        (op) => op.storeName === 'audioFiles' || op.storeName === 'speakingRecordings'
      );

      if (mediaQueue.length > 0) {
        state.stage = 'uploading-media';
        await emit();

        for (const op of mediaQueue) {
          await checkPause();
          try {
            const mediaOut = await this.uploadOrDeduplicateMedia({
              storeName: op.storeName as 'audioFiles' | 'speakingRecordings',
              recordId: op.recordId,
              rawRecord: op.rawRecord,
              binarySha256: op.binarySha256,
            });
            readyPayloadByKey.set(op.key, mediaOut.payload);
            state.mediaUploadedCount += 1;
            if (mediaOut.deduplicated) {
              state.mediaDeduplicatedCount += 1;
            }
            state.mediaBytesUploaded += mediaOut.uploadedBytes;
            this.removeFailedItem(state, op.key);
          } catch (err) {
            failedKeysSet.add(op.key);
            const ui = describeRecordForUi(op.storeName, op.recordId, op.rawRecord);
            this.upsertFailedItem(state, {
              key: op.key,
              storeName: op.storeName,
              recordId: op.recordId,
              stage: 'media',
              label: ui.summaryLabel,
              error: err instanceof Error ? err.message : 'Binary media upload failed',
            });
          }
          await emit();
        }
      }

      // -----------------------------------------------------------------------
      // Phase D: Push Records in Topological Chunks with Checkpoints
      // -----------------------------------------------------------------------
      const readyRecordOps = pendingUploadOps.filter((op) => !failedKeysSet.has(op.key));
      if (readyRecordOps.length > 0) {
        state.stage = 'uploading-records';
        await emit();

        for (let i = 0; i < readyRecordOps.length; i += MIGRATION_PUSH_CHUNK_SIZE) {
          await checkPause();
          const slice = readyRecordOps.slice(i, i + MIGRATION_PUSH_CHUNK_SIZE);

          const batchOps: ServerSyncPushOperation[] = slice.map((op) => {
            const preparedPayload =
              readyPayloadByKey.get(op.key) ??
              buildCanonicalPayloadForHash(op.storeName, op.rawRecord, op.binarySha256);
            return {
              storeName: op.storeName,
              recordId: op.recordId,
              operation: 'upsert',
              expectedBaseVersion: op.expectedBaseVersion,
              payload: preparedPayload,
              payloadHash: op.payloadHash,
              clientUpdatedAt: getClientUpdatedAt(op.rawRecord),
            };
          });

          try {
            const pushRes = await retryWithExponentialBackoff(
              () =>
                this.transport.fetchJson<ServerSyncPushResponse>('/api/sync/push', {
                  method: 'POST',
                  body: JSON.stringify({ operations: batchOps }),
                }),
              { delaysMs: this.transientBackoffMs }
            );

            const batchTracked: SyncTrackedRecordState[] = [];
            for (const acc of pushRes.accepted) {
              const key = `${acc.storeName}::${acc.recordId}`;
              batchTracked.push({
                compoundKey: `${this.userId}::${key}`,
                userId: this.userId,
                storeName: acc.storeName,
                recordId: acc.recordId,
                serverVersion: acc.serverVersion,
                payloadHash: acc.payloadHash,
                deletedAt: acc.deletedAt,
                updatedAt: new Date().toISOString(),
              });
              if (!processedSet.has(key)) {
                processedSet.add(key);
                state.processedKeys.push(key);
                state.processedRecords += 1;
              }
              if (acc.deduplicated) {
                state.skippedCount += 1;
              } else {
                state.migratedCount += 1;
              }
              this.removeFailedItem(state, key);
              await this.metaStore.removeConflict(this.userId, acc.storeName, acc.recordId);
            }

            if (batchTracked.length > 0) {
              await this.metaStore.upsertRecordStates(this.userId, batchTracked);
              const existingCheckpoint = await this.metaStore.getCheckpoint(this.userId);
              await this.metaStore.saveCheckpoint({
                userId: this.userId,
                lastSyncedSeq: Math.max(
                  existingCheckpoint?.lastSyncedSeq ?? 0,
                  pushRes.latestSeq
                ),
                lastSyncedAt: new Date().toISOString(),
                lastError: null,
                retryCount: 0,
                nextRetryAt: null,
                autoIntervalMinutes: existingCheckpoint?.autoIntervalMinutes ?? 5,
                updatedAt: new Date().toISOString(),
              });
            }

            for (const conf of pushRes.conflicts) {
              const key = `${conf.storeName}::${conf.recordId}`;
              if (!unresolvedConflictKeys.includes(key)) {
                unresolvedConflictKeys.push(key);
              }
            }
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : 'Batch push failed';
            for (const op of slice) {
              const ui = describeRecordForUi(op.storeName, op.recordId, op.rawRecord);
              this.upsertFailedItem(state, {
                key: op.key,
                storeName: op.storeName,
                recordId: op.recordId,
                stage: 'record',
                label: ui.summaryLabel,
                error: errMsg,
              });
            }
          }

          this.updateTimingEstimate(state, runStartedMs);
          await emit();
        }
      }

      // Finalize terminal/pause state cleanly
      if (state.failedItems.length > 0) {
        state.status = 'failed';
        state.stage = 'failed';
        state.failedCount = state.failedItems.length;
        state.lastError = `${state.failedItems.length} item(s) failed during migration and can be retried.`;
      } else if (unresolvedConflictKeys.length > 0) {
        state.status = 'awaiting-conflicts';
        state.stage = 'resolving-conflicts';
        state.failedCount = 0;
        state.lastError = `${unresolvedConflictKeys.length} conflicting record(s) require your choice before finishing.`;
      } else {
        state.status = 'completed';
        state.stage = 'completed';
        state.failedCount = 0;
        state.completedAt = new Date().toISOString();
        state.estimatedRemainingSeconds = 0;
        state.lastError = null;
      }

      await emit();
      return structuredClone(state);
    } catch (err) {
      if (err instanceof MigrationPausedSignal) {
        return structuredClone(state);
      }
      state.status = 'failed';
      state.stage = 'failed';
      state.lastError = err instanceof Error ? err.message : 'Migration failed unexpectedly.';
      state.estimatedRemainingSeconds = null;
      await emit();
      return structuredClone(state);
    }
  }

  async retryFailedItems(options: {
    shouldPause?: () => boolean;
    onProgress?: (state: MigrationProgressState) => void;
  } = {}): Promise<MigrationProgressState> {
    const existing = await this.metaStore.getMigrationState(this.userId);
    if (!existing) {
      throw new Error('No migration checkpoint found to retry.');
    }
    if (existing.failedItems.length === 0) {
      return this.runMigration({
        verifiedBackup: existing.verifiedBackup,
        resumeExisting: true,
        shouldPause: options.shouldPause,
        onProgress: options.onProgress,
      });
    }

    const retryKeys = new Set(existing.failedItems.map((f) => f.key));
    const filteredProcessed = existing.processedKeys.filter((k) => !retryKeys.has(k));
    existing.processedKeys = filteredProcessed;
    existing.status = 'paused';
    await this.metaStore.saveMigrationState(this.userId, existing);

    return this.runMigration({
      verifiedBackup: existing.verifiedBackup,
      resumeExisting: true,
      shouldPause: options.shouldPause,
      onProgress: options.onProgress,
    });
  }

  private upsertFailedItem(
    state: MigrationProgressState,
    item: Omit<MigrationFailedItem, 'attempts' | 'failedAt'>
  ): void {
    const existing = state.failedItems.find((f) => f.key === item.key);
    const nowIso = new Date().toISOString();
    if (existing) {
      existing.error = item.error;
      existing.stage = item.stage;
      existing.attempts += 1;
      existing.failedAt = nowIso;
    } else {
      state.failedItems.push({
        ...item,
        attempts: 1,
        failedAt: nowIso,
      });
    }
    state.failedCount = state.failedItems.length;
  }

  private removeFailedItem(state: MigrationProgressState, key: string): void {
    const next = state.failedItems.filter((f) => f.key !== key);
    if (next.length !== state.failedItems.length) {
      state.failedItems = next;
      state.failedCount = next.length;
    }
  }
}

/**
 * Step 4 (Prompt 8 §9): Strictly non-destructive Post-Migration Verification.
 * Compares local IndexedDB vs cloud PostgreSQL & R2/preview storage across:
 *  1) Record counts across all 12 stores
 *  2) Record IDs parity
 *  3) SHA-256 payload hashes
 *  4) Binary media blobs in R2/storage
 *  5) Parent-child relationships
 *  6) User ownership
 */
export async function verifyMigrationIntegrity(params: {
  userId: string;
  localDb: Pick<LocalMigrationDbBridge, 'readAllStoresSnapshot'>;
  transport: Pick<SyncTransport, 'fetchJson'>;
}): Promise<MigrationVerificationReport> {
  const snapshot = await params.localDb.readAllStoresSnapshot();
  const { localMap } = await indexSnapshotWithHashes(snapshot);
  const cloudDigest = await retryWithExponentialBackoff(
    () =>
      params.transport.fetchJson<ServerMigrationInspectDigest>(
        '/api/sync/migration/inspect',
        { method: 'GET' }
      ),
    { delaysMs: [250] }
  );

  const cloudByKey = new Map<
    string,
    ServerMigrationInspectDigest['entities'][number]
  >();
  for (const ent of cloudDigest.entities) {
    cloudByKey.set(`${ent.storeName}::${ent.recordId}`, ent);
  }

  const ownerVerified =
    cloudDigest.userId === params.userId &&
    cloudDigest.mediaObjects.every((m) => m.userId === params.userId);

  const perStore: MigrationVerificationStoreRow[] = [];
  let totalLocalRecords = 0;
  let totalCloudRecords = cloudDigest.entities.length;
  let missingInCloudCount = 0;
  let hashMismatchCount = 0;

  for (const storeName of MIGRATION_STORE_ORDER) {
    const localRecords = (snapshot[storeName] ?? []) as unknown as Array<Record<string, unknown>>;
    const cloudRecords = cloudDigest.entities.filter((e) => e.storeName === storeName);
    let missingInCloud = 0;
    let hashMismatches = 0;
    let cloudOnly = 0;

    for (const rec of localRecords) {
      const id = getRecordId(rec);
      if (!id) continue;
      const key = `${storeName}::${id}`;
      const localEntry = localMap.get(key);
      const cloudEnt = cloudByKey.get(key);
      if (!cloudEnt) {
        missingInCloud += 1;
      } else if (localEntry && localEntry.payloadHash !== cloudEnt.payloadHash) {
        hashMismatches += 1;
      }
    }

    for (const ent of cloudRecords) {
      if (!localMap.has(`${ent.storeName}::${ent.recordId}`)) {
        cloudOnly += 1;
      }
    }

    totalLocalRecords += localRecords.length;
    missingInCloudCount += missingInCloud;
    hashMismatchCount += hashMismatches;

    perStore.push({
      storeName,
      localCount: localRecords.length,
      cloudCount: cloudRecords.length,
      missingInCloud,
      cloudOnly,
      hashMismatches,
    });
  }

  // Verify binary media objects exist and checksums match
  const mediaByCategorySha = new Map<string, ServerMigrationInspectDigest['mediaObjects'][number]>();
  for (const m of cloudDigest.mediaObjects) {
    mediaByCategorySha.set(`${m.category}::${m.sha256Checksum.toLowerCase()}`, m);
  }

  let mediaExpectedCount = 0;
  let mediaVerifiedCount = 0;
  const missingMediaKeys: string[] = [];

  for (const entry of localMap.values()) {
    if (entry.storeName !== 'audioFiles' && entry.storeName !== 'speakingRecordings') continue;
    const blob = isBlobLike(entry.rawRecord.blob) ? entry.rawRecord.blob : null;
    if (!blob || blob.size === 0) continue;

    mediaExpectedCount += 1;
    const cat = entry.storeName === 'audioFiles' ? 'audio-files' : 'speaking-recordings';
    const sha = (entry.binarySha256 || '').toLowerCase();
    const matched = sha ? mediaByCategorySha.get(`${cat}::${sha}`) : undefined;
    if (matched && matched.existsInStorage) {
      mediaVerifiedCount += 1;
    } else {
      missingMediaKeys.push(`${entry.storeName}::${entry.recordId}`);
    }
  }

  // Verify parent-child references in cloud
  const cloudMaterials = new Set(
    cloudDigest.entities.filter((e) => e.storeName === 'learningMaterials').map((e) => e.recordId)
  );
  const cloudTranscripts = new Set(
    cloudDigest.entities.filter((e) => e.storeName === 'transcripts').map((e) => e.recordId)
  );
  const brokenRelationships: string[] = [];

  for (const ent of cloudDigest.entities) {
    const p = ent.payload || {};
    if (ent.storeName === 'transcripts') {
      const matId = typeof p.materialId === 'string' ? p.materialId : '';
      if (matId && !p.isSample && !cloudMaterials.has(matId)) {
        brokenRelationships.push(`cloud transcript[${ent.recordId}] missing material[${matId}]`);
      }
    } else if (ent.storeName === 'transcriptSentences') {
      const trId = typeof p.transcriptId === 'string' ? p.transcriptId : '';
      if (trId && !cloudTranscripts.has(trId)) {
        brokenRelationships.push(
          `cloud transcriptSentence[${ent.recordId}] missing transcript[${trId}]`
        );
      }
    } else if (ent.storeName === 'audioFiles') {
      const matId = typeof p.materialId === 'string' ? p.materialId : '';
      if (matId && !cloudMaterials.has(matId)) {
        brokenRelationships.push(`cloud audioFile[${ent.recordId}] missing material[${matId}]`);
      }
    } else if (ent.storeName === 'shadowingSessions') {
      const matId = typeof p.materialId === 'string' ? p.materialId : '';
      if (matId && !cloudMaterials.has(matId)) {
        brokenRelationships.push(
          `cloud shadowingSession[${ent.recordId}] missing material[${matId}]`
        );
      }
    }
  }

  const errors: string[] = [];
  const warnings: string[] = [];

  if (!ownerVerified) {
    errors.push('Cloud records ownership did not match the authenticated user account.');
  }
  if (missingInCloudCount > 0) {
    errors.push(`${missingInCloudCount} local record(s) were not found in Cloud PostgreSQL.`);
  }
  if (hashMismatchCount > 0) {
    errors.push(`${hashMismatchCount} record(s) have SHA-256 payload hash mismatches.`);
  }
  if (missingMediaKeys.length > 0) {
    errors.push(`${missingMediaKeys.length} binary media file(s) missing or unreadable in Cloud storage.`);
  }
  if (brokenRelationships.length > 0) {
    warnings.push(`${brokenRelationships.length} parent-child relationship warning(s) detected.`);
  }

  const checks: MigrationVerificationCheck[] = [
    {
      id: 'counts-and-ids',
      label: 'All 12 Object Stores Parity',
      status: missingInCloudCount === 0 ? 'pass' : 'fail',
      detail: `${totalLocalRecords} local · ${totalCloudRecords} cloud · ${missingInCloudCount} missing`,
    },
    {
      id: 'sha256-hashes',
      label: 'Record SHA-256 Checksums',
      status: hashMismatchCount === 0 && missingInCloudCount === 0 ? 'pass' : 'fail',
      detail:
        hashMismatchCount === 0
          ? 'All matching local/cloud SHA-256 hashes verified'
          : `${hashMismatchCount} checksum mismatch(es)`,
    },
    {
      id: 'media-integrity',
      label: 'Binary Audio & Voice Blobs',
      status: missingMediaKeys.length === 0 ? 'pass' : 'fail',
      detail: `${mediaVerifiedCount} / ${mediaExpectedCount} binary objects verified in ${cloudDigest.mediaBackend}`,
    },
    {
      id: 'relationships',
      label: 'Parent-Child Relationships',
      status: brokenRelationships.length === 0 ? 'pass' : 'warning',
      detail:
        brokenRelationships.length === 0
          ? 'Materials, transcripts, sentences, and audio links intact'
          : `${brokenRelationships.length} broken link(s)`,
    },
    {
      id: 'ownership',
      label: 'User Account Ownership',
      status: ownerVerified ? 'pass' : 'fail',
      detail: ownerVerified
        ? `All records & media scoped to ${params.userId}`
        : 'User ownership verification failed',
    },
  ];

  return {
    verifiedAt: new Date().toISOString(),
    verified: errors.length === 0,
    userId: params.userId,
    ownerVerified,
    perStore,
    totalLocalRecords,
    totalCloudRecords,
    missingInCloudCount,
    hashMismatchCount,
    mediaExpectedCount,
    mediaVerifiedCount,
    missingMediaKeys,
    brokenRelationships,
    checks,
    warnings,
    errors,
  };
}

export async function pullRemainingSyncPages(
  transport: Pick<SyncTransport, 'fetchJson'>,
  sinceSeq = 0
): Promise<ServerSyncPullResponse['changes']> {
  const all: ServerSyncPullResponse['changes'] = [];
  let cursor = sinceSeq;
  let hasMore = true;
  while (hasMore) {
    const res = await transport.fetchJson<ServerSyncPullResponse>(
      `/api/sync/pull?sinceSeq=${cursor}&limit=100`,
      { method: 'GET' }
    );
    for (const c of res.changes) {
      all.push(c);
      if (c.serverSeq > cursor) cursor = c.serverSeq;
    }
    hasMore = res.hasMore && res.changes.length > 0;
  }
  return all;
}
