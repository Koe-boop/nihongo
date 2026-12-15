import { ALL_STORE_NAMES, StoreRecordMap } from '../database/backupEngine';
import { SyncMetaStorageAdapter } from '../database/syncMetaDb';
import {
  ServerSyncIntegritySummary,
  SyncIntegrityCheckItem,
  SyncIntegrityReport,
  SyncIntegrityStatus,
  SyncStoreName,
} from '../types';
import {
  computePendingLocalDiff,
  computeSha256HexFromBlob,
  getRecordId,
  indexSnapshotWithHashes,
  LocalSyncDbBridge,
} from './syncEngine';

function emptyStoreCounts(): Record<SyncStoreName, number> {
  const counts = {} as Record<SyncStoreName, number>;
  for (const name of ALL_STORE_NAMES) {
    counts[name] = 0;
  }
  return counts;
}

function isBlobLike(val: unknown): val is Blob {
  if (!val || typeof val !== 'object') return false;
  if (typeof Blob !== 'undefined' && val instanceof Blob) return true;
  const candidate = val as { arrayBuffer?: unknown; size?: unknown };
  return typeof candidate.arrayBuffer === 'function' && typeof candidate.size === 'number';
}

export async function runSyncIntegrityDiagnostic(params: {
  userId: string;
  localDb: LocalSyncDbBridge;
  metaStore: SyncMetaStorageAdapter;
  fetchServerIntegrity?: () => Promise<ServerSyncIntegritySummary | null>;
}): Promise<SyncIntegrityReport> {
  const { userId, localDb, metaStore, fetchServerIntegrity } = params;
  const checkedAt = new Date().toISOString();

  const [snapshot, checkpoint, trackedStates, conflicts] = await Promise.all([
    localDb.readAllStoresSnapshot(),
    metaStore.getCheckpoint(userId),
    metaStore.listRecordStates(userId),
    metaStore.listConflicts(userId),
  ]);

  const localCounts = emptyStoreCounts();
  const warnings: string[] = [];
  const errors: string[] = [];
  const checks: SyncIntegrityCheckItem[] = [];

  // 1. Verify exact 12 IndexedDB stores exist in snapshot
  const missingStores = ALL_STORE_NAMES.filter((name) => !Array.isArray(snapshot[name]));
  if (missingStores.length > 0) {
    errors.push(`Missing IndexedDB stores in snapshot: ${missingStores.join(', ')}.`);
    checks.push({
      id: 'idb-stores',
      label: 'IndexedDB v3 Schema (12 Stores)',
      status: 'fail',
      detail: `Missing stores: ${missingStores.join(', ')}`,
    });
  } else {
    let totalLocal = 0;
    for (const storeName of ALL_STORE_NAMES) {
      const len = (snapshot[storeName] ?? []).length;
      localCounts[storeName] = len;
      totalLocal += len;
    }
    checks.push({
      id: 'idb-stores',
      label: 'IndexedDB v3 Schema (12 Stores)',
      status: 'pass',
      detail: `Verified all 12 stores present (${totalLocal} local records).`,
    });
  }

  // 2. Duplicate ID & transcripts.materialId uniqueness check + local referential integrity
  const duplicateIds: string[] = [];
  const duplicateTranscriptMaterials: string[] = [];
  const localOrphans: string[] = [];

  const materialIds = new Set<string>();
  const transcriptIds = new Set<string>();
  const transcriptByMaterial = new Map<string, string[]>();

  for (const storeName of ALL_STORE_NAMES) {
    const records = (snapshot[storeName] ?? []) as unknown[];
    const seen = new Set<string>();
    for (const raw of records) {
      if (!raw || typeof raw !== 'object') continue;
      const rec = raw as Record<string, unknown>;
      const id = getRecordId(rec);
      if (!id) {
        duplicateIds.push(`${storeName}:<missing-id>`);
        continue;
      }
      if (seen.has(id)) {
        duplicateIds.push(`${storeName}:${id}`);
      } else {
        seen.add(id);
      }

      if (storeName === 'learningMaterials') {
        materialIds.add(id);
      } else if (storeName === 'transcripts') {
        transcriptIds.add(id);
        const matId = typeof rec.materialId === 'string' ? rec.materialId : '';
        if (matId) {
          const list = transcriptByMaterial.get(matId) ?? [];
          list.push(id);
          transcriptByMaterial.set(matId, list);
        }
      }
    }
  }

  for (const [matId, tIds] of transcriptByMaterial.entries()) {
    if (tIds.length > 1) {
      duplicateTranscriptMaterials.push(`${matId} (${tIds.join(', ')})`);
    }
  }

  for (const rawT of snapshot.transcripts ?? []) {
    if (!rawT.isSample && rawT.materialId && !materialIds.has(rawT.materialId)) {
      localOrphans.push(`transcript:${rawT.id} -> missing material:${rawT.materialId}`);
    }
  }
  for (const rawS of snapshot.transcriptSentences ?? []) {
    if (rawS.transcriptId && !transcriptIds.has(rawS.transcriptId)) {
      localOrphans.push(`transcriptSentence:${rawS.id} -> missing transcript:${rawS.transcriptId}`);
    }
  }
  for (const rawA of snapshot.audioFiles ?? []) {
    if (rawA.materialId && !materialIds.has(rawA.materialId)) {
      localOrphans.push(`audioFile:${rawA.id} -> missing material:${rawA.materialId}`);
    }
  }

  if (duplicateIds.length > 0 || duplicateTranscriptMaterials.length > 0) {
    const msg = [
      duplicateIds.length > 0 ? `${duplicateIds.length} duplicate ID(s)` : '',
      duplicateTranscriptMaterials.length > 0
        ? `${duplicateTranscriptMaterials.length} duplicate material transcript(s)`
        : '',
    ]
      .filter(Boolean)
      .join('; ');
    errors.push(`Local uniqueness violation: ${msg}.`);
    checks.push({
      id: 'local-uniqueness',
      label: 'Primary Keys & Unique Indexes',
      status: 'fail',
      detail: msg,
    });
  } else {
    checks.push({
      id: 'local-uniqueness',
      label: 'Primary Keys & Unique Indexes',
      status: 'pass',
      detail: 'No duplicate primary keys or materialId collisions detected.',
    });
  }

  if (localOrphans.length > 0) {
    warnings.push(
      `${localOrphans.length} local child record(s) reference missing parent items (${localOrphans
        .slice(0, 3)
        .join('; ')}).`
    );
    checks.push({
      id: 'local-relations',
      label: 'Local Referential Integrity',
      status: 'warning',
      detail: `${localOrphans.length} orphaned local reference(s) detected (left untouched).`,
    });
  } else {
    checks.push({
      id: 'local-relations',
      label: 'Local Referential Integrity',
      status: 'pass',
      detail: 'All transcripts, sentences, and audio files link cleanly to valid parent records.',
    });
  }

  // 3. Canonical SHA-256 & Binary Blob integrity check
  let blobChecked = 0;
  const blobIssues: string[] = [];
  for (const mediaStore of ['audioFiles', 'speakingRecordings'] as const) {
    const items = (snapshot[mediaStore] ?? []) as unknown[];
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const rec = raw as Record<string, unknown>;
      const id = getRecordId(rec);
      const declaredSize = Number(rec.sizeBytes || 0);
      const declaredSha =
        typeof rec.sha256Checksum === 'string' ? rec.sha256Checksum.trim().toLowerCase() : '';
      if (isBlobLike(rec.blob)) {
        if (rec.blob.size <= 0) {
          blobIssues.push(`${mediaStore}:${id} has an empty 0-byte Blob`);
          continue;
        }
        const computed = await computeSha256HexFromBlob(rec.blob);
        blobChecked += 1;
        if (declaredSha && computed !== declaredSha) {
          blobIssues.push(`${mediaStore}:${id} failed binary SHA-256 check`);
        }
      } else if (declaredSize > 0) {
        blobIssues.push(`${mediaStore}:${id} is missing local binary Blob`);
      }
    }
  }

  const { localMap } = await indexSnapshotWithHashes(snapshot);
  if (blobIssues.length > 0) {
    errors.push(`Local binary media integrity issues: ${blobIssues.join('; ')}.`);
    checks.push({
      id: 'binary-blobs',
      label: 'Audio & Recording Blob SHA-256',
      status: 'fail',
      detail: `${blobIssues.length} binary issue(s): ${blobIssues.slice(0, 2).join('; ')}`,
    });
  } else {
    checks.push({
      id: 'binary-blobs',
      label: 'Audio & Recording Blob SHA-256',
      status: 'pass',
      detail:
        blobChecked > 0
          ? `Verified ${blobChecked} local binary Blob checksum(s) and ${localMap.size} record hashes.`
          : `Verified ${localMap.size} canonical record SHA-256 hashes (no binary Blobs stored locally).`,
    });
  }

  // 4. Sync metadata isolation & pending diff check
  const conflictKeys = new Set(conflicts.map((c) => `${c.storeName}::${c.recordId}`));
  const pendingDiff = computePendingLocalDiff({ localMap, trackedStates, conflictKeys });

  const foreignMeta =
    (checkpoint && checkpoint.userId !== userId ? 1 : 0) +
    trackedStates.filter((s) => s.userId !== userId).length +
    conflicts.filter((c) => c.userId !== userId).length;

  if (foreignMeta > 0) {
    errors.push(`Detected ${foreignMeta} sync metadata record(s) belonging to another userId.`);
    checks.push({
      id: 'meta-isolation',
      label: 'Sync Metadata Ownership & Queue',
      status: 'fail',
      detail: `Cross-account metadata mismatch (${foreignMeta} record(s)).`,
    });
  } else {
    checks.push({
      id: 'meta-isolation',
      label: 'Sync Metadata Ownership & Queue',
      status: conflicts.length > 0 || pendingDiff.pendingCount > 0 ? 'warning' : 'pass',
      detail: `${trackedStates.length} tracked state(s), ${pendingDiff.pendingCount} pending change(s), ${conflicts.length} unresolved conflict(s).`,
    });
    if (conflicts.length > 0) {
      warnings.push(`${conflicts.length} unresolved sync conflict(s) require user resolution.`);
    }
    if (pendingDiff.pendingCount > 0) {
      warnings.push(
        `${pendingDiff.pendingCount} local change(s) have not finished uploading to the cloud yet.`
      );
    }
  }

  // 5. Optional server-side parity & integrity check
  let serverSummary: ServerSyncIntegritySummary | null = null;
  let cloudCounts: Record<SyncStoreName, number> | null = null;

  if (fetchServerIntegrity) {
    try {
      serverSummary = await fetchServerIntegrity();
    } catch (err) {
      warnings.push(
        `Unable to reach cloud integrity endpoint (${
          err instanceof Error ? err.message : 'offline'
        }). Verified local database only.`
      );
      checks.push({
        id: 'cloud-parity',
        label: 'Cloud PostgreSQL & Media Parity',
        status: 'warning',
        detail: 'Server verification unavailable (offline or unreachable).',
      });
    }
  }

  if (serverSummary) {
    cloudCounts = serverSummary.perStoreCounts;
    for (const w of serverSummary.warnings) {
      warnings.push(`Cloud: ${w}`);
    }
    for (const e of serverSummary.errors) {
      errors.push(`Cloud: ${e}`);
    }

    if (serverSummary.userId !== userId) {
      errors.push('Cloud integrity response userId did not match active authenticated user.');
    }

    const localSeq = checkpoint?.lastSyncedSeq ?? 0;
    if (localSeq > serverSummary.latestSeq) {
      warnings.push(
        `Local sync checkpoint (Seq #${localSeq}) is ahead of cloud sequence (Seq #${serverSummary.latestSeq}).`
      );
    }

    const missingLocalStores: string[] = [];
    for (const storeName of ALL_STORE_NAMES) {
      const localN = localCounts[storeName];
      const cloudN = cloudCounts[storeName] ?? 0;
      if (cloudN > localN && conflicts.length === 0) {
        missingLocalStores.push(`${storeName} (${cloudN} cloud vs ${localN} local)`);
      }
    }
    if (missingLocalStores.length > 0) {
      warnings.push(
        `Cloud holds newer or unpulled records in: ${missingLocalStores.join(', ')}. Run Sync Now to download.`
      );
    }

    const serverHasErrors =
      serverSummary.errors.length > 0 || serverSummary.userId !== userId;
    const serverHasWarnings =
      serverSummary.warnings.length > 0 ||
      localSeq > serverSummary.latestSeq ||
      missingLocalStores.length > 0;

    checks.push({
      id: 'cloud-parity',
      label: 'Cloud PostgreSQL & Media Parity',
      status: serverHasErrors ? 'fail' : serverHasWarnings ? 'warning' : 'pass',
      detail: `${serverSummary.totalActiveEntities} active cloud entities (Seq #${serverSummary.latestSeq}), ${serverSummary.checksumValidCount} valid SHA-256 hashes, ${serverSummary.verifiedMediaObjects} verified media object(s).`,
    });
  }

  const status: SyncIntegrityStatus =
    errors.length > 0 ? 'issues' : warnings.length > 0 ? 'warnings' : 'healthy';

  return {
    checkedAt,
    status,
    localCounts,
    cloudCounts,
    pendingLocalChanges: pendingDiff.pendingCount,
    unresolvedConflicts: conflicts.length,
    checks,
    warnings,
    errors,
    serverSummary,
    nonDestructiveNote:
      'Read-only verification complete. No local or cloud records were modified or deleted.',
  };
}

export type { StoreRecordMap };
