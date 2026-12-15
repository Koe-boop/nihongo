import {
  ALL_STORE_NAMES,
  BackupStoreName,
  IncrementalSha256,
  StoreRecordMap,
} from "../database/backupEngine";
import { RemoteSyncLocalWrite } from "../database/db";
import { DEFAULT_USER_SETTINGS } from "../database/seed";
import {
  SyncMetaStorageAdapter,
  MediaUploadRecoveryState,
  SyncTrackedRecordState,
  SyncUserCheckpoint,
} from "../database/syncMetaDb";
import {
  SyncAutoIntervalMinutes,
  SyncConflictRecord,
  SyncConflictResolution,
  SyncStoreName,
} from "../types";
import {
  buildCanonicalSyncPayload,
  canonicalizeSyncValue,
  MEDIA_TRANSPORT_KEYS,
} from "./syncHash";

export const SYNC_RETRY_DELAYS_MS = [3_000, 10_000, 30_000, 120_000] as const;
const SYNC_PULL_PAGE_LIMIT = 100;
const SYNC_PUSH_BATCH_SIZE = 75;

export interface ServerSyncStatusSummary {
  userId: string;
  backend: "postgresql" | "memory-preview";
  latestSeq: number;
  totalSyncedRecords: number;
  perStoreCounts: Record<SyncStoreName, number>;
  lastSyncedAt: string | null;
  mediaBackend: "cloudflare-r2" | "local-preview" | "unconfigured";
  r2Configured: boolean;
}

export interface ServerSyncEntityChange {
  storeName: SyncStoreName;
  recordId: string;
  payload: Record<string, unknown> | null;
  payloadHash: string;
  serverVersion: number;
  serverSeq: number;
  originDeviceId: string | null;
  clientUpdatedAt: string | null;
  deletedAt: string | null;
  updatedAt: string;
}

export interface ServerSyncPullResponse {
  changes: ServerSyncEntityChange[];
  latestSeq: number;
  hasMore: boolean;
}

export interface ServerSyncPushOperation {
  storeName: SyncStoreName;
  recordId: string;
  operation: "upsert" | "delete";
  expectedBaseVersion: number | null;
  payload: Record<string, unknown> | null;
  payloadHash: string;
  clientUpdatedAt?: string | null;
}

export interface ServerSyncAcceptedItem {
  storeName: SyncStoreName;
  recordId: string;
  operation: "upsert" | "delete";
  serverVersion: number;
  serverSeq: number;
  payloadHash: string;
  deletedAt: string | null;
  deduplicated?: boolean;
}

export interface ServerSyncConflictItem {
  storeName: SyncStoreName;
  recordId: string;
  conflictType: "edit-vs-edit" | "remote-deleted" | "delete-vs-edit";
  baseVersion: number | null;
  remoteVersion: number;
  remoteSeq: number;
  remotePayload: Record<string, unknown> | null;
  remotePayloadHash: string;
  remoteDeletedAt: string | null;
  remoteUpdatedAt: string;
  remoteDeviceId: string | null;
}

export interface ServerSyncPushResponse {
  accepted: ServerSyncAcceptedItem[];
  conflicts: ServerSyncConflictItem[];
  latestSeq: number;
}

export interface ServerMediaMetadata {
  id: string;
  userId: string;
  sha256Checksum: string;
  category: "audio-files" | "speaking-recordings";
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  storageProvider: "cloudflare-r2" | "local-preview";
  r2Bucket: string | null;
  r2ObjectKey: string;
  etag: string | null;
  uploadStatus: "uploaded" | "deleted";
  createdAt: string;
}

export interface SyncTransport {
  assertAuthorized?(): Promise<void>;
  fetchJson<T>(path: string, init?: RequestInit): Promise<T>;
  uploadBinary(params: {
    category: "audio-files" | "speaking-recordings";
    recordId: string;
    fileName: string;
    mimeType: string;
    sha256Checksum: string;
    blob: Blob;
  }): Promise<{ deduplicated: boolean; media: ServerMediaMetadata }>;
  downloadBinary(params: {
    objectKey?: string;
    sha256?: string;
    expectedSha256?: string;
  }): Promise<{ buffer: Uint8Array; mimeType: string; sha256Checksum: string }>;
}

export interface LocalSyncDbBridge {
  readAllStoresSnapshot(): Promise<StoreRecordMap>;
  readRecordsByKey?(
    keys: Array<{ storeName: BackupStoreName; recordId: string }>,
  ): Promise<Map<string, Record<string, unknown> | undefined>>;
  applyRemoteSyncWritesConditionally?(
    writes: RemoteSyncLocalWrite[],
    expectedHashes: Map<string, string | null>,
    incomingHashes: Map<string, string>,
    isUnchanged: (
      storeName: BackupStoreName,
      currentRecord: Record<string, unknown> | undefined,
      expectedHash: string | null,
      incomingHash: string,
    ) => boolean,
  ): Promise<Map<string, Record<string, unknown> | undefined>>;
  applyRemoteSyncWrites(writes: RemoteSyncLocalWrite[]): Promise<void>;
}

export interface SyncCycleOutcome {
  ok: boolean;
  pulledCount: number;
  pushedCount: number;
  deduplicatedCount: number;
  conflictCount: number;
  latestSeq: number;
  pendingChangesCount: number;
  statusSummary: ServerSyncStatusSummary | null;
  appliedLocalWrites: number;
  errorMessage?: string;
}

function makeUnresolvedMediaUploadError(state: MediaUploadRecoveryState): Error & {
  code: string;
  status: number;
  recovery: { objectKey: string | null; sha256Checksum: string; category: string };
} {
  return Object.assign(
    new Error('A previous media upload has an uncertain outcome. It was not uploaded again; reconcile the saved object before retrying.'),
    {
      code: 'MEDIA_UPLOAD_UNRESOLVED',
      status: 409,
      recovery: {
        objectKey: state.objectKey,
        sha256Checksum: state.sha256Checksum,
        category: state.storeName === 'audioFiles' ? 'audio-files' : 'speaking-recordings',
      },
    },
  );
}

function isKnownPreUploadRejection(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  return status === 400 || status === 401 || status === 403 || status === 413 || status === 429 || status === 503;
}

const textEncoder = new TextEncoder();

export function computeSha256HexFromBytes(bytes: Uint8Array): string {
  const hasher = new IncrementalSha256();
  hasher.updateBytes(bytes);
  return hasher.digestHex();
}

const BLOB_HASH_CHUNK_BYTES = 262_144; // 256 KB streaming chunks for Android memory safety

export async function computeSha256HexFromBlob(blob: Blob): Promise<string> {
  if (typeof blob.slice !== "function" || blob.size <= BLOB_HASH_CHUNK_BYTES) {
    const buffer = await blob.arrayBuffer();
    return computeSha256HexFromBytes(new Uint8Array(buffer));
  }
  const hasher = new IncrementalSha256();
  for (let offset = 0; offset < blob.size; offset += BLOB_HASH_CHUNK_BYTES) {
    const chunk = blob.slice(
      offset,
      Math.min(blob.size, offset + BLOB_HASH_CHUNK_BYTES),
    );
    const buf = await chunk.arrayBuffer();
    hasher.updateBytes(new Uint8Array(buf));
  }
  return hasher.digestHex();
}

function isBlobLike(val: unknown): val is Blob {
  if (!val || typeof val !== "object") return false;
  if (typeof Blob !== "undefined" && val instanceof Blob) return true;
  const candidate = val as {
    arrayBuffer?: unknown;
    size?: unknown;
    type?: unknown;
  };
  return (
    typeof candidate.arrayBuffer === "function" &&
    typeof candidate.size === "number"
  );
}

export function canonicalizeValue(val: unknown): unknown {
  return canonicalizeSyncValue(val);
}

export function buildCanonicalPayloadForHash(
  storeName: SyncStoreName,
  record: Record<string, unknown>,
  binarySha256?: string,
): Record<string, unknown> {
  return buildCanonicalSyncPayload(storeName, record, binarySha256);
}

export function computeRecordPayloadHash(
  storeName: SyncStoreName,
  record: Record<string, unknown>,
  binarySha256?: string,
): string {
  const canonical = buildCanonicalPayloadForHash(
    storeName,
    record,
    binarySha256,
  );
  const bytes = textEncoder.encode(JSON.stringify(canonical));
  return computeSha256HexFromBytes(bytes);
}

export function getRecordId(record: unknown): string {
  if (!record || typeof record !== "object") return "";
  const id = (record as { id?: unknown }).id;
  return typeof id === "string" ? id : "";
}

export function getClientUpdatedAt(
  record: Record<string, unknown>,
): string | null {
  const candidates = [
    record.updatedAt,
    record.lastAccessedAt,
    record.lastPracticedAt,
    record.dateAdded,
    record.createdAt,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) {
      const parsed = new Date(c);
      if (!Number.isNaN(parsed.getTime())) {
        return parsed.toISOString();
      }
    }
  }
  return null;
}

export function isDefaultUntouchedSeedRecord(
  storeName: SyncStoreName,
  record: Record<string, unknown>,
): boolean {
  if (storeName === "userSettings") {
    const d = DEFAULT_USER_SETTINGS;
    const dl = (record.displayLayers ?? {}) as Record<string, unknown>;
    const dg = (record.dailyGoals ?? {}) as Record<string, unknown>;
    return (
      record.learnerName === d.learnerName &&
      record.japaneseLevel === d.japaneseLevel &&
      record.preferredTranslationLanguage === d.preferredTranslationLanguage &&
      record.theme === d.theme &&
      record.defaultPlaybackSpeed === d.defaultPlaybackSpeed &&
      record.autoAdvanceTranscript === d.autoAdvanceTranscript &&
      record.microphoneInputGainHint === d.microphoneInputGainHint &&
      dl.showJapanese === d.displayLayers.showJapanese &&
      dl.showHiragana === d.displayLayers.showHiragana &&
      dl.showRomaji === d.displayLayers.showRomaji &&
      dl.showBurmese === d.displayLayers.showBurmese &&
      dg.listeningMinutes === d.dailyGoals.listeningMinutes &&
      dg.speakingCount === d.dailyGoals.speakingCount &&
      dg.shadowingCount === d.dailyGoals.shadowingCount &&
      dg.vocabularyCount === d.dailyGoals.vocabularyCount
    );
  }

  if (storeName === "learningProgress") {
    return (
      Number(record.totalListeningSeconds || 0) === 0 &&
      Number(record.speakingPracticeCount || 0) === 0 &&
      Number(record.shadowingPracticeCount || 0) === 0 &&
      Number(record.vocabularyLearnedCount || 0) === 0 &&
      Number(record.streakDays || 0) === 0 &&
      Number(record.todayListeningSeconds || 0) === 0 &&
      Number(record.todaySpeakingCount || 0) === 0 &&
      Number(record.todayShadowingCount || 0) === 0 &&
      Number(record.todayVocabularyCount || 0) === 0
    );
  }

  return false;
}

export function describeRecordForUi(
  storeName: SyncStoreName,
  recordId: string,
  payload: Record<string, unknown> | null,
): { summaryLabel: string; preview: string } {
  if (!payload) {
    return {
      summaryLabel: `${storeName} (${recordId})`,
      preview: "Deleted on this device",
    };
  }
  switch (storeName) {
    case "vocabulary": {
      const word = String(payload.word || payload.kanji || recordId);
      const meaning = String(
        payload.burmeseMeaning || payload.englishMeaning || "",
      );
      const learned = payload.learned ? "Learned" : "In progress";
      return {
        summaryLabel: `Vocabulary · ${word}`,
        preview: `${word}${meaning ? ` — ${meaning}` : ""} (${learned}, reviews: ${Number(payload.reviewCount || 0)})`,
      };
    }
    case "learningMaterials": {
      const title = String(payload.title || recordId);
      const level = String(payload.level || "");
      const pos = Number(payload.lastPlayedPosition || 0).toFixed(1);
      return {
        summaryLabel: `Material · ${title}`,
        preview: `${title}${level ? ` [${level}]` : ""} · Pos ${pos}s`,
      };
    }
    case "userSettings":
      return {
        summaryLabel: "User Preferences",
        preview: `Name: ${String(payload.learnerName || "Learner")} · Level: ${String(
          payload.japaneseLevel || "",
        )} · Theme: ${String(payload.theme || "")} · Speed: ${String(
          payload.defaultPlaybackSpeed || 1,
        )}x`,
      };
    case "learningProgress":
      return {
        summaryLabel: "Study Progress & Streak",
        preview: `Listening ${Math.round(Number(payload.totalListeningSeconds || 0))}s · Speaking ${Number(
          payload.speakingPracticeCount || 0,
        )} · Shadowing ${Number(payload.shadowingPracticeCount || 0)} · Streak ${Number(
          payload.streakDays || 0,
        )}d`,
      };
    case "subtitleProjects":
      return {
        summaryLabel: `Subtitle Project · ${String(payload.title || recordId)}`,
        preview: `${String(payload.title || recordId)} (${
          Array.isArray(payload.segments) ? payload.segments.length : 0
        } segments)`,
      };
    case "conversationHistory":
      return {
        summaryLabel: `AI Kaiwa · ${String(payload.mode || recordId)}`,
        preview: `${String(payload.mode || "")} (${String(payload.level || "")}) · ${
          Array.isArray(payload.messages) ? payload.messages.length : 0
        } messages`,
      };
    default:
      return {
        summaryLabel: `${storeName} · ${recordId}`,
        preview: `${storeName} (${recordId})`,
      };
  }
}

async function hashLocalRecord(
  storeName: SyncStoreName,
  record: Record<string, unknown>,
): Promise<{ payloadHash: string; binarySha256?: string }> {
  let binarySha256: string | undefined;
  if (storeName === "audioFiles" || storeName === "speakingRecordings") {
    if (isBlobLike(record.blob)) {
      binarySha256 = await computeSha256HexFromBlob(record.blob);
    } else if (
      typeof record.sha256Checksum === "string" &&
      record.sha256Checksum
    ) {
      binarySha256 = record.sha256Checksum;
    }
  }
  return {
    payloadHash: computeRecordPayloadHash(storeName, record, binarySha256),
    binarySha256,
  };
}

function localRecordMatchesExpectedHash(
  storeName: SyncStoreName,
  currentRecord: Record<string, unknown> | undefined,
  expectedHash: string | null,
  incomingHash: string,
  expectedBinarySha256?: string,
): boolean {
  if (expectedHash === null) return currentRecord === undefined;
  if (!currentRecord) return false;

  const isMediaStore =
    storeName === "audioFiles" || storeName === "speakingRecordings";
  const hasBlob = isMediaStore && isBlobLike(currentRecord.blob);
  if (hasBlob && incomingHash !== expectedHash) return false;

  const binarySha256 = hasBlob
    ? expectedBinarySha256
    : isMediaStore && typeof currentRecord.sha256Checksum === "string"
      ? currentRecord.sha256Checksum
      : undefined;
  return (
    computeRecordPayloadHash(storeName, currentRecord, binarySha256) ===
    expectedHash
  );
}

export async function indexSnapshotWithHashes(
  snapshot: StoreRecordMap,
): Promise<{
  localMap: Map<
    string,
    {
      storeName: SyncStoreName;
      recordId: string;
      rawRecord: Record<string, unknown>;
      payloadHash: string;
      binarySha256?: string;
    }
  >;
}> {
  const localMap = new Map<
    string,
    {
      storeName: SyncStoreName;
      recordId: string;
      rawRecord: Record<string, unknown>;
      payloadHash: string;
      binarySha256?: string;
    }
  >();

  for (const storeName of ALL_STORE_NAMES) {
    const records = (snapshot[storeName] ?? []) as unknown[];
    for (const item of records) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const recordId = getRecordId(rec);
      if (!recordId) continue;

      const { payloadHash, binarySha256 } = await hashLocalRecord(
        storeName,
        rec,
      );
      localMap.set(`${storeName}::${recordId}`, {
        storeName,
        recordId,
        rawRecord: rec,
        payloadHash,
        binarySha256,
      });
    }
  }

  return { localMap };
}

export interface PendingLocalDiff {
  operations: Array<{
    storeName: SyncStoreName;
    recordId: string;
    operation: "upsert" | "delete";
    expectedBaseVersion: number | null;
    rawRecord: Record<string, unknown> | null;
    payloadHash: string;
    binarySha256?: string;
    clientUpdatedAt: string | null;
  }>;
  pendingCount: number;
}

const CLIENT_STORE_PRIORITY: Record<SyncStoreName, number> = {
  userSettings: 1,
  learningProgress: 2,
  learningMaterials: 3,
  transcripts: 4,
  transcriptSentences: 5,
  audioFiles: 6,
  vocabulary: 7,
  practiceSessions: 8,
  shadowingSessions: 9,
  speakingRecordings: 10,
  conversationHistory: 11,
  subtitleProjects: 12,
};

export function sortPendingOperationsTopologically(
  operations: PendingLocalDiff["operations"],
): PendingLocalDiff["operations"] {
  return [...operations].sort((a, b) => {
    if (a.operation !== b.operation) {
      return a.operation === "upsert" ? -1 : 1;
    }
    const pa = CLIENT_STORE_PRIORITY[a.storeName] ?? 99;
    const pb = CLIENT_STORE_PRIORITY[b.storeName] ?? 99;
    if (pa !== pb) {
      return a.operation === "upsert" ? pa - pb : pb - pa;
    }
    return a.recordId.localeCompare(b.recordId);
  });
}

export function computePendingLocalDiff(params: {
  localMap: Map<
    string,
    {
      storeName: SyncStoreName;
      recordId: string;
      rawRecord: Record<string, unknown>;
      payloadHash: string;
      binarySha256?: string;
    }
  >;
  trackedStates: SyncTrackedRecordState[];
  conflictKeys: Set<string>;
}): PendingLocalDiff {
  const trackedByKey = new Map<string, SyncTrackedRecordState>();
  for (const state of params.trackedStates) {
    trackedByKey.set(`${state.storeName}::${state.recordId}`, state);
  }

  const operations: PendingLocalDiff["operations"] = [];

  // 1. New or modified local records
  for (const [key, local] of params.localMap.entries()) {
    if (params.conflictKeys.has(key)) continue;
    const prev = trackedByKey.get(key);
    if (!prev) {
      operations.push({
        storeName: local.storeName,
        recordId: local.recordId,
        operation: "upsert",
        expectedBaseVersion: null,
        rawRecord: local.rawRecord,
        payloadHash: local.payloadHash,
        binarySha256: local.binarySha256,
        clientUpdatedAt: getClientUpdatedAt(local.rawRecord),
      });
      continue;
    }

    if (prev.deletedAt !== null || prev.payloadHash !== local.payloadHash) {
      operations.push({
        storeName: local.storeName,
        recordId: local.recordId,
        operation: "upsert",
        expectedBaseVersion: prev.serverVersion,
        rawRecord: local.rawRecord,
        payloadHash: local.payloadHash,
        binarySha256: local.binarySha256,
        clientUpdatedAt: getClientUpdatedAt(local.rawRecord),
      });
    }
  }

  // 2. Records deleted locally since last sync
  for (const prev of params.trackedStates) {
    const key = `${prev.storeName}::${prev.recordId}`;
    if (params.conflictKeys.has(key)) continue;
    if (prev.deletedAt !== null) continue;
    if (!params.localMap.has(key)) {
      operations.push({
        storeName: prev.storeName,
        recordId: prev.recordId,
        operation: "delete",
        expectedBaseVersion: prev.serverVersion,
        rawRecord: null,
        payloadHash: "deleted",
        clientUpdatedAt: new Date().toISOString(),
      });
    }
  }

  const orderedOperations = sortPendingOperationsTopologically(operations);
  return {
    operations: orderedOperations,
    pendingCount: orderedOperations.length,
  };
}

export async function retryWithExponentialBackoff<T>(
  fn: () => Promise<T>,
  options: {
    delaysMs?: readonly number[];
    shouldRetry?: (err: unknown) => boolean;
  } = {},
): Promise<T> {
  const delays = options.delaysMs ?? [400, 1000];
  let lastError: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const canRetry = options.shouldRetry
        ? options.shouldRetry(err)
        : isTransientSyncError(err);
      if (!canRetry || attempt >= delays.length) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
  throw lastError;
}

export function isTransientSyncError(err: unknown): boolean {
  if (!err) return true;
  const errorState = err as { status?: number; code?: string };
  if (
    errorState.code === "MEDIA_RECOVERY_PERSISTENCE_FAILED" ||
    errorState.code === "MEDIA_RECONCILIATION_PENDING"
  ) return false;
  const status = errorState.status;
  if (typeof status === "number") {
    if (
      status === 401 ||
      status === 403 ||
      status === 400 ||
      status === 404 ||
      status === 413
    ) {
      return false;
    }
    if (status === 429 || status >= 500) return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /session expired|not authenticated|checksum mismatch|validation|unsupported/i.test(
      msg,
    )
  ) {
    return false;
  }
  return true;
}

export function createFetchSyncTransport(
  authenticatedFetch: (path: string, init?: RequestInit) => Promise<Response>,
  authorizeRequest?: (path: string, init?: RequestInit) => Promise<void>,
): SyncTransport {
  const assertRequestAllowed = async (path = '', init: RequestInit = {}) => {
    if (authorizeRequest) {
      await authorizeRequest(path, init);
    } else if (typeof window !== 'undefined') {
      throw new Error('Cloud sync is blocked until this local workspace is authorized.');
    }
  };
  const guardedFetch = async (path: string, init?: RequestInit) => {
    await assertRequestAllowed(path, init);
    const response = await authenticatedFetch(path, init);
    // Do not let a late response from a previous account update local state.
    await assertRequestAllowed(path, init);
    return response;
  };

  return {
    assertAuthorized: () => assertRequestAllowed(),
    async fetchJson<T>(path: string, init: RequestInit = {}): Promise<T> {
      const headers = new Headers(init.headers);
      if (typeof init.body === "string" && !headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
      }
      const res = await guardedFetch(path, { ...init, headers });
      const data = (await res.json().catch(() => ({}))) as T & {
        error?: string;
        code?: string;
      };
      if (!res.ok) {
        const err = new Error(
          data.error || `Sync request failed (${res.status}).`,
        ) as Error & {
          status?: number;
          code?: string;
        };
        err.status = res.status;
        err.code = data.code;
        throw err;
      }
      return data;
    },

    async uploadBinary(params) {
      const headers = new Headers({
        "Content-Type": params.mimeType || "audio/webm",
        "x-media-category": params.category,
        "x-record-id": params.recordId,
        "x-file-name": encodeURIComponent(params.fileName || "media.bin"),
        "x-mime-type": params.mimeType || "audio/webm",
        "x-content-sha256": params.sha256Checksum,
      });

      const res = await guardedFetch("/api/sync/media/upload", {
        method: "POST",
        headers,
        body: params.blob,
      });

      const data = (await res.json().catch(() => ({}))) as {
        deduplicated?: boolean;
        media?: ServerMediaMetadata;
        error?: string;
        code?: string;
        recovery?: { objectKey: string; sha256Checksum: string; category: string };
      };
      if (!res.ok || !data.media) {
        const err = new Error(
          data.error || `Media upload failed (${res.status}).`,
        ) as Error & {
          status?: number;
          code?: string;
          recovery?: { objectKey: string; sha256Checksum: string; category: string };
        };
        err.status = res.status;
        err.code = data.code;
        err.recovery = data.recovery;
        throw err;
      }
      return { deduplicated: Boolean(data.deduplicated), media: data.media };
    },

    async downloadBinary(params) {
      const qs = new URLSearchParams();
      if (params.objectKey) qs.set("objectKey", params.objectKey);
      if (params.sha256) qs.set("sha256", params.sha256);

      const res = await guardedFetch(
        `/api/sync/media/download?${qs.toString()}`,
        {
          method: "GET",
        },
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
        };
        const err = new Error(
          data.error || `Media download failed (${res.status}).`,
        ) as Error & {
          status?: number;
          code?: string;
        };
        err.status = res.status;
        err.code = data.code;
        throw err;
      }

      const arrayBuf = await res.arrayBuffer();
      const buffer = new Uint8Array(arrayBuf);
      const actualSha = computeSha256HexFromBytes(buffer);
      const headerSha = (res.headers.get("x-content-sha256") || "")
        .trim()
        .toLowerCase();
      if (headerSha && headerSha !== actualSha) {
        throw new Error(
          "Downloaded media failed transport SHA-256 checksum verification.",
        );
      }
      if (
        params.expectedSha256 &&
        params.expectedSha256.toLowerCase() !== actualSha
      ) {
        throw new Error(
          "Downloaded media failed expected SHA-256 integrity check.",
        );
      }

      return {
        buffer,
        mimeType: (res.headers.get("content-type") || "audio/webm")
          .split(";")[0]
          .trim(),
        sha256Checksum: actualSha,
      };
    },
  };
}

function stripTransportFieldsForLocalRecord(
  storeName: SyncStoreName,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (storeName !== "audioFiles" && storeName !== "speakingRecordings") {
    return structuredClone(payload);
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (MEDIA_TRANSPORT_KEYS.has(k) || k === "sha256Checksum") continue;
    clean[k] = structuredClone(v);
  }
  return clean;
}

export class CloudSyncEngine {
  private readonly userId: string;
  private readonly transport: SyncTransport;
  private readonly localDb: LocalSyncDbBridge;
  private readonly metaStore: SyncMetaStorageAdapter;
  private readonly transientBackoffMs: readonly number[];

  constructor(params: {
    userId: string;
    transport: SyncTransport;
    localDb: LocalSyncDbBridge;
    metaStore: SyncMetaStorageAdapter;
    transientBackoffMs?: readonly number[];
  }) {
    this.userId = params.userId;
    this.transport = params.transport;
    this.localDb = params.localDb;
    this.metaStore = params.metaStore;
    this.transientBackoffMs = params.transientBackoffMs ?? [350, 900];
  }

  private async ensureCheckpoint(): Promise<SyncUserCheckpoint> {
    const existing = await this.metaStore.getCheckpoint(this.userId);
    if (existing) return existing;
    const fresh: SyncUserCheckpoint = {
      userId: this.userId,
      lastSyncedSeq: 0,
      lastSyncedAt: null,
      lastError: null,
      retryCount: 0,
      nextRetryAt: null,
      autoIntervalMinutes: 5,
      updatedAt: new Date().toISOString(),
    };
    await this.metaStore.saveCheckpoint(fresh);
    return fresh;
  }

  async countPendingLocalChanges(): Promise<number> {
    const [snapshot, trackedStates, conflicts] = await Promise.all([
      this.localDb.readAllStoresSnapshot(),
      this.metaStore.listRecordStates(this.userId),
      this.metaStore.listConflicts(this.userId),
    ]);
    const { localMap } = await indexSnapshotWithHashes(snapshot);
    const conflictKeys = new Set(
      conflicts.map((c) => `${c.storeName}::${c.recordId}`),
    );
    const diff = computePendingLocalDiff({
      localMap,
      trackedStates,
      conflictKeys,
    });
    return diff.pendingCount;
  }

  private async prepareMediaPayloadForUpload(params: {
    storeName: "audioFiles" | "speakingRecordings";
    recordId: string;
    rawRecord: Record<string, unknown>;
    binarySha256?: string;
  }): Promise<Record<string, unknown>> {
    const category =
      params.storeName === "audioFiles" ? "audio-files" : "speaking-recordings";
    const blob = isBlobLike(params.rawRecord.blob)
      ? params.rawRecord.blob
      : null;
    const sha256Checksum =
      params.binarySha256 ||
      (blob
        ? await computeSha256HexFromBlob(blob)
        : String(params.rawRecord.sha256Checksum || ""));

    const payload = buildCanonicalPayloadForHash(
      params.storeName,
      params.rawRecord,
      sha256Checksum || undefined,
    );

    if (!sha256Checksum || !blob || blob.size === 0) {
      return payload;
    }

    const recoveryIdentity = {
      userId: this.userId,
      storeName: params.storeName,
      recordId: params.recordId,
      sha256Checksum,
    };
    const priorRecovery = await this.metaStore.getMediaUploadRecovery(recoveryIdentity);

    const checkRes = await retryWithExponentialBackoff(
      () =>
        this.transport.fetchJson<{
          exists: boolean;
          media: ServerMediaMetadata | null;
        }>("/api/sync/media/check", {
          method: "POST",
          body: JSON.stringify({ sha256Checksum, category }),
        }),
      { delaysMs: this.transientBackoffMs },
    );

    let mediaMeta = checkRes.exists ? checkRes.media : null;
    if (mediaMeta && priorRecovery) {
      // A checksum match in the authenticated media registry proves that the
      // uncertain upload completed; this is the only automatic clear path.
      await this.metaStore.clearMediaUploadRecovery(recoveryIdentity);
    }
    if (!mediaMeta) {
      if (priorRecovery) throw makeUnresolvedMediaUploadError(priorRecovery);
      const fileName = String(
        params.rawRecord.fileName ||
          (category === "audio-files"
            ? `${params.recordId}.mp3`
            : `${params.recordId}.webm`),
      );
      const mimeType = String(params.rawRecord.mimeType || "audio/webm");
      const pendingRecovery: MediaUploadRecoveryState = {
        ...recoveryIdentity,
        status: 'uploading',
        objectKey: null,
        lastError: null,
        updatedAt: new Date().toISOString(),
      };
      // Persist before the network request. If the page exits while the server
      // is handling it, the next cycle must treat the outcome as uncertain.
      await this.metaStore.saveMediaUploadRecovery(pendingRecovery);
      try {
        const uploaded = await this.transport.uploadBinary({
            category,
            recordId: params.recordId,
            fileName,
            mimeType,
            sha256Checksum,
            blob,
          });
        mediaMeta = uploaded.media;
        await this.metaStore.clearMediaUploadRecovery(recoveryIdentity);
      } catch (err) {
        if (isKnownPreUploadRejection(err)) {
          await this.metaStore.clearMediaUploadRecovery(recoveryIdentity);
        } else {
          const recovery = (err as { recovery?: { objectKey?: string } })?.recovery;
          await this.metaStore.saveMediaUploadRecovery({
            ...pendingRecovery,
            status: 'unresolved',
            objectKey: recovery?.objectKey ?? null,
            lastError: (err as { code?: string })?.code ?? 'UPLOAD_OUTCOME_UNCERTAIN',
            updatedAt: new Date().toISOString(),
          }).catch(() => {
            // The pre-upload marker remains durable and still blocks another
            // upload, even if enriching it with the server response fails.
          });
        }
        throw err;
      }
    }

    return {
      ...payload,
      sha256Checksum: mediaMeta.sha256Checksum,
      r2Bucket: mediaMeta.r2Bucket,
      r2ObjectKey: mediaMeta.r2ObjectKey,
      storageProvider: mediaMeta.storageProvider,
      etag: mediaMeta.etag,
    };
  }

  private async reconstructRemoteLocalRecord(
    change: ServerSyncEntityChange,
    existingLocal: {
      rawRecord: Record<string, unknown>;
      binarySha256?: string;
    } | null,
  ): Promise<Record<string, unknown>> {
    const payload = change.payload || {};
    const localRecord = stripTransportFieldsForLocalRecord(
      change.storeName,
      payload,
    );

    if (
      change.storeName !== "audioFiles" &&
      change.storeName !== "speakingRecordings"
    ) {
      return localRecord;
    }

    const expectedSha =
      typeof payload.sha256Checksum === "string"
        ? payload.sha256Checksum.toLowerCase()
        : "";
    const objectKey =
      typeof payload.r2ObjectKey === "string" ? payload.r2ObjectKey : "";
    const mimeType = String(payload.mimeType || "audio/webm");

    if (
      existingLocal &&
      isBlobLike(existingLocal.rawRecord.blob) &&
      (!expectedSha || existingLocal.binarySha256 === expectedSha)
    ) {
      localRecord.blob = existingLocal.rawRecord.blob;
      return localRecord;
    }

    if (objectKey || expectedSha) {
      const downloaded = await retryWithExponentialBackoff(
        () =>
          this.transport.downloadBinary({
            objectKey: objectKey || undefined,
            sha256: expectedSha || undefined,
            expectedSha256: expectedSha || undefined,
          }),
        { delaysMs: this.transientBackoffMs },
      );
      localRecord.blob = new Blob([new Uint8Array(downloaded.buffer)], {
        type: downloaded.mimeType || mimeType,
      });
    }

    return localRecord;
  }

  async runBidirectionalSync(): Promise<SyncCycleOutcome> {
    await this.transport.assertAuthorized?.();
    const checkpoint = await this.ensureCheckpoint();
    let pulledCount = 0;
    let pushedCount = 0;
    let deduplicatedCount = 0;
    let appliedLocalWrites = 0;
    let unresolvedMediaUploadCount = 0;
    let latestSeq = checkpoint.lastSyncedSeq;
    let statusSummary: ServerSyncStatusSummary | null = null;

    // -------------------------------------------------------------------------
    // Phase 1: Incremental Download Sync (Pull from Cloud since lastSyncedSeq)
    // -------------------------------------------------------------------------
    let snapshot = await this.localDb.readAllStoresSnapshot();
    let { localMap } = await indexSnapshotWithHashes(snapshot);
    let trackedStates = await this.metaStore.listRecordStates(this.userId);
    const trackedMap = new Map<string, SyncTrackedRecordState>();
    for (const s of trackedStates) {
      trackedMap.set(`${s.storeName}::${s.recordId}`, s);
    }
    const existingConflicts = await this.metaStore.listConflicts(this.userId);
    const conflictMap = new Map<string, SyncConflictRecord>();
    for (const c of existingConflicts) {
      conflictMap.set(`${c.storeName}::${c.recordId}`, c);
    }

    let pullCursor = checkpoint.lastSyncedSeq;
    let hasMore = true;

    while (hasMore) {
      const pullRes = await retryWithExponentialBackoff(
        () =>
          this.transport.fetchJson<ServerSyncPullResponse>(
            `/api/sync/pull?sinceSeq=${pullCursor}&limit=${SYNC_PULL_PAGE_LIMIT}`,
            { method: "GET" },
          ),
        { delaysMs: this.transientBackoffMs },
      );

      const pageWrites: RemoteSyncLocalWrite[] = [];
      const pageStates: SyncTrackedRecordState[] = [];
      const pageConflicts: SyncConflictRecord[] = [];
      const pageBaselineMap = new Map(localMap);
      const prevCursor = pullCursor;

      for (const change of pullRes.changes) {
        pulledCount += 1;
        const key = `${change.storeName}::${change.recordId}`;
        const prevTracked = trackedMap.get(key) ?? null;
        const localEntry = localMap.get(key) ?? null;
        const existingConflict = conflictMap.get(key) ?? null;

        if (change.serverSeq > pullCursor) {
          pullCursor = change.serverSeq;
        }

        // Never silently overwrite or discard an unresolved local conflict during background re-pull
        if (existingConflict) {
          continue;
        }

        const isRemoteDeleted =
          change.deletedAt !== null || change.payload === null;

        // Determine if local device also has uncommitted edits relative to prevTracked
        const localEditedSinceSync = prevTracked
          ? prevTracked.deletedAt !== null
            ? Boolean(localEntry)
            : !localEntry || localEntry.payloadHash !== prevTracked.payloadHash
          : Boolean(
              localEntry &&
              localEntry.payloadHash !== change.payloadHash &&
              !isDefaultUntouchedSeedRecord(
                change.storeName,
                localEntry.rawRecord,
              ),
            );

        if (isRemoteDeleted) {
          if (!localEntry) {
            pageStates.push({
              compoundKey: `${this.userId}::${key}`,
              userId: this.userId,
              storeName: change.storeName,
              recordId: change.recordId,
              serverVersion: change.serverVersion,
              payloadHash: change.payloadHash,
              deletedAt: change.deletedAt,
              updatedAt: new Date().toISOString(),
            });
            continue;
          }

          if (localEditedSinceSync) {
            const localInfo = describeRecordForUi(
              change.storeName,
              change.recordId,
              localEntry.rawRecord,
            );
            pageConflicts.push({
              id: key,
              userId: this.userId,
              storeName: change.storeName,
              recordId: change.recordId,
              conflictType: "remote-deleted",
              baseVersion: prevTracked?.serverVersion ?? null,
              remoteVersion: change.serverVersion,
              remoteSeq: change.serverSeq,
              localOperation: "upsert",
              localPayload: buildCanonicalPayloadForHash(
                change.storeName,
                localEntry.rawRecord,
                localEntry.binarySha256,
              ),
              localPayloadHash: localEntry.payloadHash,
              remotePayload: null,
              remotePayloadHash: change.payloadHash,
              remoteDeletedAt: change.deletedAt,
              remoteUpdatedAt: change.updatedAt,
              remoteDeviceId: change.originDeviceId,
              detectedAt: new Date().toISOString(),
              summaryLabel: localInfo.summaryLabel,
              localPreview: localInfo.preview,
              remotePreview: "Deleted on another device",
            });
            continue;
          }

          pageWrites.push({
            storeName: change.storeName as BackupStoreName,
            operation: "delete",
            recordId: change.recordId,
          });
          localMap.delete(key);
          pageStates.push({
            compoundKey: `${this.userId}::${key}`,
            userId: this.userId,
            storeName: change.storeName,
            recordId: change.recordId,
            serverVersion: change.serverVersion,
            payloadHash: change.payloadHash,
            deletedAt: change.deletedAt,
            updatedAt: new Date().toISOString(),
          });
          continue;
        }

        // Remote is an active upsert
        if (localEntry && localEntry.payloadHash === change.payloadHash) {
          pageStates.push({
            compoundKey: `${this.userId}::${key}`,
            userId: this.userId,
            storeName: change.storeName,
            recordId: change.recordId,
            serverVersion: change.serverVersion,
            payloadHash: change.payloadHash,
            deletedAt: null,
            updatedAt: new Date().toISOString(),
          });
          continue;
        }

        if (localEditedSinceSync) {
          const localInfo = describeRecordForUi(
            change.storeName,
            change.recordId,
            localEntry ? localEntry.rawRecord : null,
          );
          const remoteInfo = describeRecordForUi(
            change.storeName,
            change.recordId,
            change.payload,
          );
          pageConflicts.push({
            id: key,
            userId: this.userId,
            storeName: change.storeName,
            recordId: change.recordId,
            conflictType: localEntry ? "edit-vs-edit" : "delete-vs-edit",
            baseVersion: prevTracked?.serverVersion ?? null,
            remoteVersion: change.serverVersion,
            remoteSeq: change.serverSeq,
            localOperation: localEntry ? "upsert" : "delete",
            localPayload: localEntry
              ? buildCanonicalPayloadForHash(
                  change.storeName,
                  localEntry.rawRecord,
                  localEntry.binarySha256,
                )
              : null,
            localPayloadHash: localEntry ? localEntry.payloadHash : "deleted",
            remotePayload: change.payload,
            remotePayloadHash: change.payloadHash,
            remoteDeletedAt: null,
            remoteUpdatedAt: change.updatedAt,
            remoteDeviceId: change.originDeviceId,
            detectedAt: new Date().toISOString(),
            summaryLabel: remoteInfo.summaryLabel,
            localPreview: localInfo.preview,
            remotePreview: remoteInfo.preview,
          });
          continue;
        }

        // Safe remote update -> apply locally & track version
        const reconstructed = await this.reconstructRemoteLocalRecord(
          change,
          localEntry,
        );
        pageWrites.push({
          storeName: change.storeName as BackupStoreName,
          operation: "upsert",
          recordId: change.recordId,
          record: reconstructed,
        });

        const newBinarySha =
          typeof change.payload?.sha256Checksum === "string"
            ? change.payload.sha256Checksum
            : localEntry?.binarySha256;
        localMap.set(key, {
          storeName: change.storeName,
          recordId: change.recordId,
          rawRecord: reconstructed,
          payloadHash: change.payloadHash,
          binarySha256: newBinarySha,
        });
        pageStates.push({
          compoundKey: `${this.userId}::${key}`,
          userId: this.userId,
          storeName: change.storeName,
          recordId: change.recordId,
          serverVersion: change.serverVersion,
          payloadHash: change.payloadHash,
          deletedAt: null,
          updatedAt: new Date().toISOString(),
        });
      }

      // Check and apply each pull page in one IndexedDB readwrite transaction
      // when the local bridge supports it. Older test bridges retain a guarded fallback.
      const affectedRecords = new Map<
        string,
        { storeName: BackupStoreName; recordId: string }
      >();
      for (const state of pageStates) {
        affectedRecords.set(`${state.storeName}::${state.recordId}`, {
          storeName: state.storeName,
          recordId: state.recordId,
        });
      }
      for (const write of pageWrites) {
        affectedRecords.set(`${write.storeName}::${write.recordId}`, {
          storeName: write.storeName,
          recordId: write.recordId,
        });
      }

      const expectedHashes = new Map<string, string | null>();
      const incomingHashes = new Map<string, string>();
      const changeByKey = new Map<string, ServerSyncEntityChange>();
      for (const change of pullRes.changes) {
        const key = `${change.storeName}::${change.recordId}`;
        changeByKey.set(key, change);
      }
      for (const [key] of affectedRecords) {
        expectedHashes.set(key, pageBaselineMap.get(key)?.payloadHash ?? null);
        const state = pageStates.find(
          (item) => `${item.storeName}::${item.recordId}` === key,
        );
        incomingHashes.set(key, state?.payloadHash ?? "");
      }

      let skippedRecords = new Map<
        string,
        Record<string, unknown> | undefined
      >();
      if (affectedRecords.size > 0) {
        await this.transport.assertAuthorized?.();
        if (this.localDb.applyRemoteSyncWritesConditionally) {
          skippedRecords = await this.localDb.applyRemoteSyncWritesConditionally(
            pageWrites,
            expectedHashes,
            incomingHashes,
            (storeName, currentRecord, expectedHash, incomingHash) => {
              const key = `${storeName}::${currentRecord?.id ?? ""}`;
              const baseline = pageBaselineMap.get(key);
              return localRecordMatchesExpectedHash(
                storeName,
                currentRecord,
                expectedHash,
                incomingHash,
                baseline?.binarySha256,
              );
            },
          );
          const skippedKeys = new Set(skippedRecords.keys());
          appliedLocalWrites += pageWrites.filter(
            (write) =>
              !skippedKeys.has(`${write.storeName}::${write.recordId}`),
          ).length;
        } else {
          let latestRecords: Map<
            string,
            Record<string, unknown> | undefined
          >;
          const recordKeys = [...affectedRecords.values()];
          if (this.localDb.readRecordsByKey) {
            latestRecords = await this.localDb.readRecordsByKey(recordKeys);
          } else {
            const latestSnapshot = await this.localDb.readAllStoresSnapshot();
            latestRecords = new Map();
            for (const key of recordKeys) {
              const record = latestSnapshot[key.storeName].find(
                (candidate) => candidate.id === key.recordId,
              );
              latestRecords.set(
                `${key.storeName}::${key.recordId}`,
                record as unknown as Record<string, unknown> | undefined,
              );
            }
          }

          for (const [key, recordKey] of affectedRecords) {
            const latestRecord = latestRecords.get(key);
            const latestHash = latestRecord
              ? (await hashLocalRecord(recordKey.storeName, latestRecord))
                  .payloadHash
              : null;
            if (latestHash !== expectedHashes.get(key)) {
              skippedRecords.set(key, latestRecord);
            }
          }

          const skippedKeys = new Set(skippedRecords.keys());
          const writesToApply = pageWrites.filter(
            (write) =>
              !skippedKeys.has(`${write.storeName}::${write.recordId}`),
          );
          if (writesToApply.length > 0) {
            await this.localDb.applyRemoteSyncWrites(writesToApply);
            appliedLocalWrites += writesToApply.length;
          }
        }
      }

      if (skippedRecords.size > 0) {
        const skippedKeys = new Set(skippedRecords.keys());
        for (let index = pageStates.length - 1; index >= 0; index--) {
          const state = pageStates[index];
          if (skippedKeys.has(`${state.storeName}::${state.recordId}`)) {
            pageStates.splice(index, 1);
          }
        }

        for (const [key, localRecord] of skippedRecords) {
          const change = changeByKey.get(key);
          if (!change) continue;
          const localHash = localRecord
            ? await hashLocalRecord(change.storeName, localRecord)
            : null;
          const localInfo = describeRecordForUi(
            change.storeName,
            change.recordId,
            localRecord ?? null,
          );
          const remoteInfo = describeRecordForUi(
            change.storeName,
            change.recordId,
            change.payload,
          );
          const conflict: SyncConflictRecord = {
            id: key,
            userId: this.userId,
            storeName: change.storeName,
            recordId: change.recordId,
            conflictType:
              change.deletedAt !== null || change.payload === null
                ? "remote-deleted"
                : localRecord
                  ? "edit-vs-edit"
                  : "delete-vs-edit",
            baseVersion: trackedMap.get(key)?.serverVersion ?? null,
            remoteVersion: change.serverVersion,
            remoteSeq: change.serverSeq,
            localOperation: localRecord ? "upsert" : "delete",
            localPayload: localRecord
              ? buildCanonicalPayloadForHash(
                  change.storeName,
                  localRecord,
                  localHash?.binarySha256,
                )
              : null,
            localPayloadHash: localHash?.payloadHash ?? "deleted",
            remotePayload: change.payload,
            remotePayloadHash: change.payloadHash,
            remoteDeletedAt: change.deletedAt,
            remoteUpdatedAt: change.updatedAt,
            remoteDeviceId: change.originDeviceId,
            detectedAt: new Date().toISOString(),
            summaryLabel: remoteInfo.summaryLabel || localInfo.summaryLabel,
            localPreview: localInfo.preview,
            remotePreview: remoteInfo.preview,
          };
          pageConflicts.push(conflict);
          conflictMap.set(key, conflict);
        }
      }

      // Persist accepted tracked states and conflicts before advancing the
      // pull checkpoint. Skipped writes have already been removed from
      // pageStates above, so their remote state is not marked as applied.
      if (pageStates.length > 0) {
        await this.transport.assertAuthorized?.();
        await this.metaStore.upsertRecordStates(this.userId, pageStates);
      }
      if (pageConflicts.length > 0) {
        await this.metaStore.upsertConflicts(this.userId, pageConflicts);
      }

      latestSeq = Math.max(latestSeq, pullRes.latestSeq, pullCursor);
      hasMore =
        pullRes.hasMore &&
        pullRes.changes.length > 0 &&
        pullCursor > prevCursor;
      if (!hasMore) {
        pullCursor = Math.max(pullCursor, pullRes.latestSeq);
      }

      if (pullCursor > checkpoint.lastSyncedSeq) {
        checkpoint.lastSyncedSeq = pullCursor;
        checkpoint.updatedAt = new Date().toISOString();
        await this.metaStore.saveCheckpoint({ ...checkpoint });
      }
    }

    // -------------------------------------------------------------------------
    // Phase 2: Incremental Upload Sync (Push local changes in topological batches)
    // -------------------------------------------------------------------------
    snapshot = await this.localDb.readAllStoresSnapshot();
    localMap = (await indexSnapshotWithHashes(snapshot)).localMap;
    trackedStates = await this.metaStore.listRecordStates(this.userId);
    const conflictKeys = new Set(conflictMap.keys());
    const diff = computePendingLocalDiff({
      localMap,
      trackedStates,
      conflictKeys,
    });

    for (let i = 0; i < diff.operations.length; i += SYNC_PUSH_BATCH_SIZE) {
      await this.transport.assertAuthorized?.();
      const slice = diff.operations.slice(i, i + SYNC_PUSH_BATCH_SIZE);
      const batchOps: ServerSyncPushOperation[] = [];
      const localLookup = new Map<string, (typeof slice)[number]>();

      for (const op of slice) {
        const key = `${op.storeName}::${op.recordId}`;
        localLookup.set(key, op);

        if (op.operation === "delete") {
          batchOps.push({
            storeName: op.storeName,
            recordId: op.recordId,
            operation: "delete",
            expectedBaseVersion: op.expectedBaseVersion,
            payload: null,
            payloadHash: "deleted",
            clientUpdatedAt: op.clientUpdatedAt,
          });
          continue;
        }

        let payload: Record<string, unknown>;
        if (
          op.storeName === "audioFiles" ||
          op.storeName === "speakingRecordings"
        ) {
          try {
            payload = await this.prepareMediaPayloadForUpload({
              storeName: op.storeName,
              recordId: op.recordId,
              rawRecord: op.rawRecord!,
              binarySha256: op.binarySha256,
            });
          } catch (err) {
            if ((err as { code?: string })?.code !== 'MEDIA_UPLOAD_UNRESOLVED') throw err;
            unresolvedMediaUploadCount += 1;
            continue;
          }
        } else {
          payload = buildCanonicalPayloadForHash(
            op.storeName,
            op.rawRecord!,
            op.binarySha256,
          );
        }

        batchOps.push({
          storeName: op.storeName,
          recordId: op.recordId,
          operation: "upsert",
          expectedBaseVersion: op.expectedBaseVersion,
          payload,
          payloadHash: op.payloadHash,
          clientUpdatedAt: op.clientUpdatedAt,
        });
      }

      if (batchOps.length === 0) continue;

      const pushRes = await retryWithExponentialBackoff(
        () =>
          this.transport.fetchJson<ServerSyncPushResponse>("/api/sync/push", {
            method: "POST",
            body: JSON.stringify({ operations: batchOps }),
          }),
        { delaysMs: this.transientBackoffMs },
      );

      latestSeq = Math.max(latestSeq, pushRes.latestSeq);

      if (pushRes.accepted.length > 0) {
        await this.transport.assertAuthorized?.();
        const acceptedStates: SyncTrackedRecordState[] = pushRes.accepted.map(
          (acc) => {
            if (acc.deduplicated) deduplicatedCount += 1;
            else pushedCount += 1;
            return {
              compoundKey: `${this.userId}::${acc.storeName}::${acc.recordId}`,
              userId: this.userId,
              storeName: acc.storeName,
              recordId: acc.recordId,
              serverVersion: acc.serverVersion,
              payloadHash: acc.payloadHash,
              deletedAt: acc.deletedAt,
              updatedAt: new Date().toISOString(),
            };
          },
        );
        await this.metaStore.upsertRecordStates(this.userId, acceptedStates);
      }

      if (pushRes.conflicts.length > 0) {
        const pushConflicts: SyncConflictRecord[] = pushRes.conflicts.map(
          (srv) => {
            const key = `${srv.storeName}::${srv.recordId}`;
            const localOp = localLookup.get(key);
            const localInfo = describeRecordForUi(
              srv.storeName,
              srv.recordId,
              localOp?.rawRecord ?? null,
            );
            const remoteInfo = srv.remoteDeletedAt
              ? {
                  summaryLabel: localInfo.summaryLabel,
                  preview: "Deleted on another device",
                }
              : describeRecordForUi(
                  srv.storeName,
                  srv.recordId,
                  srv.remotePayload,
                );
            const conflictRec: SyncConflictRecord = {
              id: key,
              userId: this.userId,
              storeName: srv.storeName,
              recordId: srv.recordId,
              conflictType: srv.conflictType,
              baseVersion: srv.baseVersion,
              remoteVersion: srv.remoteVersion,
              remoteSeq: srv.remoteSeq,
              localOperation: localOp?.operation ?? "upsert",
              localPayload: localOp?.rawRecord
                ? buildCanonicalPayloadForHash(
                    srv.storeName,
                    localOp.rawRecord,
                    localOp.binarySha256,
                  )
                : null,
              localPayloadHash: localOp?.payloadHash ?? "deleted",
              remotePayload: srv.remotePayload,
              remotePayloadHash: srv.remotePayloadHash,
              remoteDeletedAt: srv.remoteDeletedAt,
              remoteUpdatedAt: srv.remoteUpdatedAt,
              remoteDeviceId: srv.remoteDeviceId,
              detectedAt: new Date().toISOString(),
              summaryLabel: remoteInfo.summaryLabel || localInfo.summaryLabel,
              localPreview: localInfo.preview,
              remotePreview: remoteInfo.preview,
            };
            conflictMap.set(key, conflictRec);
            return conflictRec;
          },
        );
        await this.metaStore.upsertConflicts(this.userId, pushConflicts);
      }
    }

    // Refresh server status summary & persist final checkpoint
    try {
      statusSummary = await this.transport.fetchJson<ServerSyncStatusSummary>(
        "/api/sync/status",
        {
          method: "GET",
        },
      );
      latestSeq = Math.max(latestSeq, statusSummary.latestSeq);
    } catch {
      // Non-fatal if status summary call drops after push/pull succeeded
    }

    const nowIso = new Date().toISOString();
    const remainingPending = await this.countPendingLocalChanges();
    const finalConflicts = await this.metaStore.listConflicts(this.userId);

    const unresolvedMessage = unresolvedMediaUploadCount > 0
      ? `${unresolvedMediaUploadCount} media upload(s) remain unresolved and were kept pending. Reconcile them before retrying.`
      : null;
    await this.metaStore.saveCheckpoint({
      ...checkpoint,
      lastSyncedSeq: latestSeq,
      lastSyncedAt: nowIso,
      lastError: unresolvedMessage,
      retryCount: 0,
      nextRetryAt: null,
      updatedAt: nowIso,
    });

    return {
      ok: true,
      pulledCount,
      pushedCount,
      deduplicatedCount,
      conflictCount: finalConflicts.length,
      latestSeq,
      pendingChangesCount: remainingPending,
      statusSummary,
      appliedLocalWrites,
      ...(unresolvedMessage ? { errorMessage: unresolvedMessage } : {}),
    };
  }

  async resolveConflict(
    conflict: SyncConflictRecord,
    resolution: SyncConflictResolution,
    options?: { deferNetworkSync?: boolean },
  ): Promise<SyncCycleOutcome> {
    await this.transport.assertAuthorized?.();
    const checkpoint = await this.ensureCheckpoint();
    const snapshot = await this.localDb.readAllStoresSnapshot();
    const { localMap } = await indexSnapshotWithHashes(snapshot);
    const key = `${conflict.storeName}::${conflict.recordId}`;
    const localEntry = localMap.get(key) ?? null;
    const conflictLocalId =
      conflict.storeName === "transcripts" &&
      typeof conflict.localPayload?.id === "string"
        ? conflict.localPayload.id
        : null;
    const transcriptMaterialIdCollision =
      conflict.storeName === "transcripts" &&
      !!conflict.remotePayload &&
      !!conflict.localPayload &&
      conflictLocalId !== conflict.recordId &&
      conflict.localPayload.materialId === conflict.remotePayload.materialId;
    const transcriptLocalOwnerStillPresent =
      transcriptMaterialIdCollision &&
      snapshot.transcripts.some(
        (record) =>
          record.id === conflictLocalId &&
          record.materialId === conflict.localPayload?.materialId,
      );

    // IndexedDB can only keep one transcript for a materialId. A different-id
    // collision cannot be resolved by replacing a row implicitly: keep the
    // complete conflict (including both payloads) available for later action.
    // Keep Local below is safe because this conflict key does not own the
    // materialId row; it only records the user's choice against the remote id.
    if (
      transcriptMaterialIdCollision &&
      (resolution === "keep-remote" || resolution === "keep-both")
    ) {
      return {
        ok: false,
        pulledCount: 0,
        pushedCount: 0,
        deduplicatedCount: 0,
        conflictCount: (await this.metaStore.listConflicts(this.userId)).length,
        latestSeq: checkpoint.lastSyncedSeq,
        pendingChangesCount: await this.countPendingLocalChanges(),
        statusSummary: null,
        appliedLocalWrites: 0,
        errorMessage:
          "Both transcripts are preserved in conflict data, but this material can only have one local transcript. Export or copy the transcript you want to keep before resolving this conflict.",
      };
    }
    if (transcriptMaterialIdCollision && resolution === "keep-local" && !transcriptLocalOwnerStillPresent) {
      return {
        ok: false,
        pulledCount: 0,
        pushedCount: 0,
        deduplicatedCount: 0,
        conflictCount: (await this.metaStore.listConflicts(this.userId)).length,
        latestSeq: checkpoint.lastSyncedSeq,
        pendingChangesCount: await this.countPendingLocalChanges(),
        statusSummary: null,
        appliedLocalWrites: 0,
        errorMessage:
          "The local transcript from this conflict is no longer present. The conflict remains available with both payloads for recovery.",
      };
    }

    if (resolution === "keep-remote") {
      if (conflict.remoteDeletedAt || !conflict.remotePayload) {
        if (localEntry) {
          await this.localDb.applyRemoteSyncWrites([
            {
              storeName: conflict.storeName as BackupStoreName,
              operation: "delete",
              recordId: conflict.recordId,
            },
          ]);
        }
        await this.metaStore.upsertRecordStates(this.userId, [
          {
            compoundKey: `${this.userId}::${key}`,
            userId: this.userId,
            storeName: conflict.storeName,
            recordId: conflict.recordId,
            serverVersion: conflict.remoteVersion,
            payloadHash: conflict.remotePayloadHash,
            deletedAt: conflict.remoteDeletedAt,
            updatedAt: new Date().toISOString(),
          },
        ]);
      } else {
        const reconstructed = await this.reconstructRemoteLocalRecord(
          {
            storeName: conflict.storeName,
            recordId: conflict.recordId,
            payload: conflict.remotePayload,
            payloadHash: conflict.remotePayloadHash,
            serverVersion: conflict.remoteVersion,
            serverSeq: conflict.remoteSeq,
            originDeviceId: conflict.remoteDeviceId,
            clientUpdatedAt: conflict.remoteUpdatedAt,
            deletedAt: null,
            updatedAt: conflict.remoteUpdatedAt,
          },
          localEntry,
        );
        await this.localDb.applyRemoteSyncWrites([
          {
            storeName: conflict.storeName as BackupStoreName,
            operation: "upsert",
            recordId: conflict.recordId,
            record: reconstructed,
          },
        ]);
        await this.metaStore.upsertRecordStates(this.userId, [
          {
            compoundKey: `${this.userId}::${key}`,
            userId: this.userId,
            storeName: conflict.storeName,
            recordId: conflict.recordId,
            serverVersion: conflict.remoteVersion,
            payloadHash: conflict.remotePayloadHash,
            deletedAt: null,
            updatedAt: new Date().toISOString(),
          },
        ]);
      }
      await this.metaStore.removeConflict(
        this.userId,
        conflict.storeName,
        conflict.recordId,
      );
      if (options?.deferNetworkSync) {
        const [pendingChangesCount, remainingConflicts] = await Promise.all([
          this.countPendingLocalChanges(),
          this.metaStore.listConflicts(this.userId),
        ]);
        return {
          ok: true,
          pulledCount: 0,
          pushedCount: 0,
          deduplicatedCount: 0,
          conflictCount: remainingConflicts.length,
          latestSeq: checkpoint.lastSyncedSeq,
          pendingChangesCount,
          statusSummary: null,
          appliedLocalWrites: 1,
        };
      }
      return this.runBidirectionalSync();
    }

    if (resolution === "keep-local") {
      // Advance tracked base state to remoteVersion so next push uses expectedBaseVersion = remoteVersion
      await this.metaStore.upsertRecordStates(this.userId, [
        {
          compoundKey: `${this.userId}::${key}`,
          userId: this.userId,
          storeName: conflict.storeName,
          recordId: conflict.recordId,
          serverVersion: conflict.remoteVersion,
          payloadHash: conflict.remotePayloadHash,
          deletedAt: conflict.remoteDeletedAt,
          updatedAt: new Date().toISOString(),
        },
      ]);
      await this.metaStore.removeConflict(
        this.userId,
        conflict.storeName,
        conflict.recordId,
      );
      if (options?.deferNetworkSync) {
        const [pendingChangesCount, remainingConflicts] = await Promise.all([
          this.countPendingLocalChanges(),
          this.metaStore.listConflicts(this.userId),
        ]);
        return {
          ok: true,
          pulledCount: 0,
          pushedCount: 0,
          deduplicatedCount: 0,
          conflictCount: remainingConflicts.length,
          latestSeq: checkpoint.lastSyncedSeq,
          pendingChangesCount,
          statusSummary: null,
          appliedLocalWrites: 0,
        };
      }
      return this.runBidirectionalSync();
    }

    // resolution === 'keep-both'
    const writes: RemoteSyncLocalWrite[] = [];
    const suffix = Math.random().toString(36).slice(2, 7);
    const duplicateId = `${conflict.recordId}_copy_${suffix}`;

    // Keep local version as a new independent record (for non-singleton stores)
    const isSingleton =
      conflict.storeName === "userSettings" ||
      conflict.storeName === "learningProgress";
    if (localEntry && !isSingleton) {
      const clonedLocal = stripTransportFieldsForLocalRecord(
        conflict.storeName,
        localEntry.rawRecord,
      );
      if (isBlobLike(localEntry.rawRecord.blob)) {
        clonedLocal.blob = localEntry.rawRecord.blob;
      }
      clonedLocal.id = duplicateId;
      if (typeof clonedLocal.title === "string" && clonedLocal.title.trim()) {
        clonedLocal.title = `${clonedLocal.title} (Device Copy)`;
      }
      writes.push({
        storeName: conflict.storeName as BackupStoreName,
        operation: "upsert",
        recordId: duplicateId,
        record: clonedLocal,
      });
    }

    // Accept remote record on the original recordId
    if (conflict.remoteDeletedAt || !conflict.remotePayload) {
      if (localEntry) {
        writes.push({
          storeName: conflict.storeName as BackupStoreName,
          operation: "delete",
          recordId: conflict.recordId,
        });
      }
    } else {
      const remoteLocal = await this.reconstructRemoteLocalRecord(
        {
          storeName: conflict.storeName,
          recordId: conflict.recordId,
          payload: conflict.remotePayload,
          payloadHash: conflict.remotePayloadHash,
          serverVersion: conflict.remoteVersion,
          serverSeq: conflict.remoteSeq,
          originDeviceId: conflict.remoteDeviceId,
          clientUpdatedAt: conflict.remoteUpdatedAt,
          deletedAt: null,
          updatedAt: conflict.remoteUpdatedAt,
        },
        localEntry,
      );
      if (
        isSingleton &&
        conflict.storeName === "learningProgress" &&
        localEntry
      ) {
        // Merge cumulative study counters monotonically so zero study minutes/counts are lost
        const loc = localEntry.rawRecord;
        remoteLocal.totalListeningSeconds = Math.max(
          Number(remoteLocal.totalListeningSeconds || 0),
          Number(loc.totalListeningSeconds || 0),
        );
        remoteLocal.speakingPracticeCount = Math.max(
          Number(remoteLocal.speakingPracticeCount || 0),
          Number(loc.speakingPracticeCount || 0),
        );
        remoteLocal.shadowingPracticeCount = Math.max(
          Number(remoteLocal.shadowingPracticeCount || 0),
          Number(loc.shadowingPracticeCount || 0),
        );
        remoteLocal.vocabularyLearnedCount = Math.max(
          Number(remoteLocal.vocabularyLearnedCount || 0),
          Number(loc.vocabularyLearnedCount || 0),
        );
        remoteLocal.streakDays = Math.max(
          Number(remoteLocal.streakDays || 0),
          Number(loc.streakDays || 0),
        );
        const remLastActive =
          typeof remoteLocal.lastActiveDate === "string"
            ? remoteLocal.lastActiveDate
            : "";
        const locLastActive =
          typeof loc.lastActiveDate === "string" ? loc.lastActiveDate : "";
        remoteLocal.lastActiveDate =
          locLastActive > remLastActive ? locLastActive : remLastActive;

        const remToday =
          typeof remoteLocal.todayDate === "string"
            ? remoteLocal.todayDate
            : "";
        const locToday = typeof loc.todayDate === "string" ? loc.todayDate : "";
        if (remToday && locToday && remToday === locToday) {
          remoteLocal.todayListeningSeconds = Math.max(
            Number(remoteLocal.todayListeningSeconds || 0),
            Number(loc.todayListeningSeconds || 0),
          );
          remoteLocal.todaySpeakingCount = Math.max(
            Number(remoteLocal.todaySpeakingCount || 0),
            Number(loc.todaySpeakingCount || 0),
          );
          remoteLocal.todayShadowingCount = Math.max(
            Number(remoteLocal.todayShadowingCount || 0),
            Number(loc.todayShadowingCount || 0),
          );
          remoteLocal.todayVocabularyCount = Math.max(
            Number(remoteLocal.todayVocabularyCount || 0),
            Number(loc.todayVocabularyCount || 0),
          );
        } else if (locToday > remToday) {
          remoteLocal.todayDate = locToday;
          remoteLocal.todayListeningSeconds = Number(
            loc.todayListeningSeconds || 0,
          );
          remoteLocal.todaySpeakingCount = Number(loc.todaySpeakingCount || 0);
          remoteLocal.todayShadowingCount = Number(
            loc.todayShadowingCount || 0,
          );
          remoteLocal.todayVocabularyCount = Number(
            loc.todayVocabularyCount || 0,
          );
        }
      }
      writes.push({
        storeName: conflict.storeName as BackupStoreName,
        operation: "upsert",
        recordId: conflict.recordId,
        record: remoteLocal,
      });
    }

    await this.localDb.applyRemoteSyncWrites(writes);
    await this.metaStore.upsertRecordStates(this.userId, [
      {
        compoundKey: `${this.userId}::${key}`,
        userId: this.userId,
        storeName: conflict.storeName,
        recordId: conflict.recordId,
        serverVersion: conflict.remoteVersion,
        payloadHash: conflict.remotePayloadHash,
        deletedAt: conflict.remoteDeletedAt,
        updatedAt: new Date().toISOString(),
      },
    ]);
    await this.metaStore.removeConflict(
      this.userId,
      conflict.storeName,
      conflict.recordId,
    );
    if (options?.deferNetworkSync) {
      const [pendingChangesCount, remainingConflicts] = await Promise.all([
        this.countPendingLocalChanges(),
        this.metaStore.listConflicts(this.userId),
      ]);
      return {
        ok: true,
        pulledCount: 0,
        pushedCount: 0,
        deduplicatedCount: 0,
        conflictCount: remainingConflicts.length,
        latestSeq: checkpoint.lastSyncedSeq,
        pendingChangesCount,
        statusSummary: null,
        appliedLocalWrites: writes.length,
      };
    }
    return this.runBidirectionalSync();
  }
}

export function getAutoSyncIntervalLabel(
  minutes: SyncAutoIntervalMinutes,
): string {
  switch (minutes) {
    case 0:
      return "Manual & Live Events Only";
    case 1:
      return "Every 1 minute";
    case 5:
      return "Every 5 minutes";
    case 15:
      return "Every 15 minutes";
  }
}
