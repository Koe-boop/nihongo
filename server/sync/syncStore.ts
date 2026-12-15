import crypto from "crypto";
import fs from "fs";
import path from "path";
import type { QueryExecutor } from "../db/migrations.ts";
import type { PostgresDatabase } from "../db/postgres.ts";
import { serializeCanonicalSyncPayload } from "../../src/services/syncHash.ts";
import {
  assertSafeObjectKey,
  buildUniqueR2ObjectKey,
  R2StorageService,
  validateR2UploadInput,
} from "../storage/r2Storage.ts";
import type { R2StorageCategory } from "../storage/r2Storage.ts";

export const SYNC_STORE_NAMES = [
  "userSettings",
  "learningProgress",
  "learningMaterials",
  "transcripts",
  "transcriptSentences",
  "audioFiles",
  "vocabulary",
  "practiceSessions",
  "shadowingSessions",
  "speakingRecordings",
  "conversationHistory",
  "subtitleProjects",
] as const;

export type SyncStoreName = (typeof SYNC_STORE_NAMES)[number];

const STORE_PRIORITY: Record<SyncStoreName, number> = {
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

export function isValidSyncStoreName(value: unknown): value is SyncStoreName {
  return (
    typeof value === "string" &&
    (SYNC_STORE_NAMES as readonly string[]).includes(value)
  );
}

export interface SyncPushOperation {
  storeName: SyncStoreName;
  recordId: string;
  operation: "upsert" | "delete";
  expectedBaseVersion: number | null;
  payload: Record<string, unknown> | null;
  payloadHash: string;
  clientUpdatedAt?: string | null;
}

export interface SyncAcceptedItem {
  storeName: SyncStoreName;
  recordId: string;
  operation: "upsert" | "delete";
  serverVersion: number;
  serverSeq: number;
  payloadHash: string;
  deletedAt: string | null;
  deduplicated?: boolean;
}

export interface SyncConflictItem {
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

export interface SyncEntityChange {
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

export interface SyncPullResult {
  changes: SyncEntityChange[];
  latestSeq: number;
  hasMore: boolean;
}

export interface SyncPushResult {
  accepted: SyncAcceptedItem[];
  conflicts: SyncConflictItem[];
  latestSeq: number;
}

export interface SyncStatusSummary {
  userId: string;
  backend: "postgresql" | "memory-preview";
  latestSeq: number;
  totalSyncedRecords: number;
  perStoreCounts: Record<SyncStoreName, number>;
  lastSyncedAt: string | null;
  mediaBackend: "cloudflare-r2" | "local-preview" | "unconfigured";
  r2Configured: boolean;
}

export interface StoredMediaMetadata {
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

export interface ServerSyncIntegritySummary {
  userId: string;
  backend: "postgresql" | "memory-preview";
  latestSeq: number;
  totalActiveEntities: number;
  totalDeletedEntities: number;
  perStoreCounts: Record<SyncStoreName, number>;
  checksumValidCount: number;
  invalidChecksumCount: number;
  invalidChecksumRecords?: Array<{
    storeName: SyncStoreName;
    recordId: string;
  }>;
  duplicateSeqCount: number;
  orphanReferences: string[];
  duplicateTranscriptMaterials: string[];
  missingMediaRecords: string[];
  verifiedMediaObjects: number;
  warnings: string[];
  errors: string[];
  checkedAt: string;
}

export interface SyncRepository {
  readonly backendName: "postgresql" | "memory-preview";
  getStatusSummary(
    userId: string,
    deviceId: string | null,
  ): Promise<SyncStatusSummary>;
  pullChanges(
    userId: string,
    sinceSeq: number,
    limit: number,
  ): Promise<SyncPullResult>;
  pushBatch(
    userId: string,
    deviceId: string | null,
    operations: SyncPushOperation[],
  ): Promise<SyncPushResult>;
  findMediaBySha256(
    userId: string,
    sha256Checksum: string,
    category: "audio-files" | "speaking-recordings",
  ): Promise<StoredMediaMetadata | null>;
  findMediaByKeyOrSha256(
    userId: string,
    params: { objectKey?: string; sha256Checksum?: string },
  ): Promise<StoredMediaMetadata | null>;
  registerMediaObject(
    input: Omit<StoredMediaMetadata, "id" | "uploadStatus" | "createdAt">,
  ): Promise<StoredMediaMetadata>;
  recordMediaReconciliation(input: Omit<MediaReconciliationRecord, 'id' | 'createdAt'>): Promise<void>;
  checkSyncIntegrity(
    userId: string,
    mediaManager?: SyncMediaBlobManager,
  ): Promise<ServerSyncIntegritySummary>;
  inspectMigrationState(
    userId: string,
    mediaManager?: SyncMediaBlobManager,
  ): Promise<ServerMigrationInspectDigest>;
}

export interface MediaReconciliationRecord {
  id: string;
  userId: string;
  objectKey: string;
  sha256Checksum: string;
  category: 'audio-files' | 'speaking-recordings';
  storageProvider: 'cloudflare-r2' | 'local-preview';
  reason: string;
  createdAt: string;
}

export interface ServerMigrationInspectDigest {
  userId: string;
  backend: "postgresql" | "memory-preview";
  mediaBackend: "cloudflare-r2" | "local-preview" | "unconfigured";
  latestSeq: number;
  entities: Array<{
    storeName: SyncStoreName;
    recordId: string;
    payload: Record<string, unknown> | null;
    payloadHash: string;
    serverVersion: number;
    serverSeq: number;
    updatedAt: string;
    clientUpdatedAt: string | null;
  }>;
  mediaObjects: Array<{
    id: string;
    userId: string;
    category: "audio-files" | "speaking-recordings";
    sha256Checksum: string;
    r2ObjectKey: string;
    sizeBytes: number;
    mimeType: string;
    uploadStatus: string;
    existsInStorage: boolean;
  }>;
  inspectedAt: string;
}

function toIso(val: unknown, fallback?: string): string {
  if (val instanceof Date) return val.toISOString();
  if (typeof val === "string" && val.trim()) {
    const parsed = new Date(val);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return fallback ?? new Date().toISOString();
}

function toNullableIso(val: unknown): string | null {
  if (val === null || val === undefined || val === "") return null;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === "string") {
    const parsed = new Date(val);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return null;
}

function asString(val: unknown, fallback = ""): string {
  return typeof val === "string" ? val : fallback;
}

function asNullableString(val: unknown): string | null {
  return typeof val === "string" && val.length > 0 ? val : null;
}

function asNonNegativeNumber(val: unknown, fallback = 0): number {
  const n = typeof val === "number" ? val : Number(val);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function asNonNegativeInt(val: unknown, fallback = 0): number {
  return Math.max(0, Math.round(asNonNegativeNumber(val, fallback)));
}

function pickEnum<T extends string>(
  val: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  return typeof val === "string" && (allowed as readonly string[]).includes(val)
    ? (val as T)
    : fallback;
}

function emptyStoreCounts(): Record<SyncStoreName, number> {
  const counts = {} as Record<SyncStoreName, number>;
  for (const s of SYNC_STORE_NAMES) {
    counts[s] = 0;
  }
  return counts;
}

function stableJsonHash(
  storeName: SyncStoreName,
  payload: Record<string, unknown> | null,
): string {
  if (!payload) return "";
  return crypto
    .createHash("sha256")
    .update(serializeCanonicalSyncPayload(storeName, payload), "utf8")
    .digest("hex");
}

export function getCompatibleSyncPayloadHashes(
  storeName: SyncStoreName,
  payload: Record<string, unknown>,
): string[] {
  const hashes = [stableJsonHash(storeName, payload)];
  const isMediaStore =
    storeName === "audioFiles" || storeName === "speakingRecordings";
  const binarySha256 = payload.sha256Checksum;
  if (isMediaStore && typeof binarySha256 === "string" && binarySha256) {
    const recordWithoutBinaryHash = Object.fromEntries(
      Object.entries(payload).filter(([key]) => key !== "sha256Checksum"),
    );
    const legacySeparatedBinaryHash = crypto
      .createHash("sha256")
      .update(
        serializeCanonicalSyncPayload(
          storeName,
          recordWithoutBinaryHash,
          binarySha256,
        ),
        "utf8",
      )
      .digest("hex");
    hashes.push(legacySeparatedBinaryHash);
  }
  return [...new Set(hashes)];
}

export function isSyncPayloadHashValid(
  storeName: SyncStoreName,
  payload: Record<string, unknown>,
  payloadHash: string,
): boolean {
  if (!/^[a-f0-9]{64}$/i.test(payloadHash)) return false;
  const normalizedHash = payloadHash.toLowerCase();
  return getCompatibleSyncPayloadHashes(storeName, payload).includes(
    normalizedHash,
  );
}

function assertSyncPayloadHashes(operations: SyncPushOperation[]): void {
  for (const operation of operations) {
    if (
      operation.operation === "upsert" &&
      (!operation.payload ||
        !isSyncPayloadHashValid(
          operation.storeName,
          operation.payload,
          operation.payloadHash,
        ))
    ) {
      throw new Error("Sync payload SHA-256 verification failed.");
    }
  }
}

function sortOperationsTopologically(
  operations: SyncPushOperation[],
): SyncPushOperation[] {
  return [...operations].sort((a, b) => {
    // Process upserts in parent->child order; deletes in child->parent order
    if (a.operation !== b.operation) {
      return a.operation === "upsert" ? -1 : 1;
    }
    const pa = STORE_PRIORITY[a.storeName] ?? 99;
    const pb = STORE_PRIORITY[b.storeName] ?? 99;
    return a.operation === "upsert" ? pa - pb : pb - pa;
  });
}

async function applyTypedTableMutation(
  tx: QueryExecutor,
  params: {
    userId: string;
    deviceId: string | null;
    storeName: SyncStoreName;
    recordId: string;
    operation: "upsert" | "delete";
    payload: Record<string, unknown> | null;
    serverVersion: number;
    clientUpdatedAt: string | null;
    deletedAt: string | null;
    payloadHash: string;
  },
): Promise<void> {
  const {
    userId,
    deviceId,
    storeName,
    recordId,
    operation,
    serverVersion,
    clientUpdatedAt,
    deletedAt,
  } = params;
  const p = params.payload || {};

  if (operation === "delete") {
    const tableByStore: Record<SyncStoreName, string> = {
      userSettings: "user_settings",
      learningMaterials: "learning_materials",
      audioFiles: "audio_files",
      transcripts: "transcripts",
      transcriptSentences: "transcript_sentences",
      vocabulary: "vocabulary",
      practiceSessions: "practice_sessions",
      shadowingSessions: "shadowing_sessions",
      speakingRecordings: "speaking_recordings",
      learningProgress: "learning_progress",
      conversationHistory: "conversation_history",
      subtitleProjects: "subtitle_projects",
    };
    const tableName = tableByStore[storeName];
    await tx.query(
      `UPDATE ${tableName}
       SET deleted_at = $3,
           sync_version = $4,
           origin_device_id = $5,
           client_updated_at = $6,
           server_updated_at = NOW()
       WHERE user_id = $1 AND id = $2`,
      [userId, recordId, deletedAt, serverVersion, deviceId, clientUpdatedAt],
    );
    return;
  }

  switch (storeName) {
    case "userSettings": {
      await tx.query(
        `INSERT INTO user_settings (
           user_id, id, learner_name, japanese_level, preferred_translation_language, theme,
           default_playback_speed, auto_advance_transcript, microphone_input_gain_hint,
           display_layers, daily_goals, updated_at, sync_version, origin_device_id,
           deleted_at, client_updated_at, server_updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13, $14, NULL, $15, NOW()
         )
         ON CONFLICT (user_id, id) DO UPDATE SET
           learner_name = EXCLUDED.learner_name,
           japanese_level = EXCLUDED.japanese_level,
           preferred_translation_language = EXCLUDED.preferred_translation_language,
           theme = EXCLUDED.theme,
           default_playback_speed = EXCLUDED.default_playback_speed,
           auto_advance_transcript = EXCLUDED.auto_advance_transcript,
           microphone_input_gain_hint = EXCLUDED.microphone_input_gain_hint,
           display_layers = EXCLUDED.display_layers,
           daily_goals = EXCLUDED.daily_goals,
           updated_at = EXCLUDED.updated_at,
           sync_version = EXCLUDED.sync_version,
           origin_device_id = EXCLUDED.origin_device_id,
           deleted_at = NULL,
           client_updated_at = EXCLUDED.client_updated_at,
           server_updated_at = NOW()`,
        [
          userId,
          recordId,
          asString(p.learnerName, "Learner"),
          asString(p.japaneseLevel, "JLPT N4"),
          pickEnum(
            p.preferredTranslationLanguage,
            ["Burmese", "English", "Burmese & English"],
            "Burmese",
          ),
          pickEnum(p.theme, ["light", "dark"], "light"),
          asNonNegativeNumber(p.defaultPlaybackSpeed, 1.0) || 1.0,
          p.autoAdvanceTranscript !== false,
          pickEnum(
            p.microphoneInputGainHint,
            ["standard", "boosted"],
            "standard",
          ),
          JSON.stringify(
            p.displayLayers && typeof p.displayLayers === "object"
              ? p.displayLayers
              : {},
          ),
          JSON.stringify(
            p.dailyGoals && typeof p.dailyGoals === "object"
              ? p.dailyGoals
              : {},
          ),
          toIso(p.updatedAt),
          serverVersion,
          deviceId,
          clientUpdatedAt,
        ],
      );
      break;
    }

    case "learningMaterials": {
      await tx.query(
        `INSERT INTO learning_materials (
           user_id, id, title, source_type, source_label, source_url, embed_url, video_id, video_title,
           audio_file_id, server_media_key, transcription_job_id, transcript_id, transcript_status,
           transcript_status_message, transcript_error, processing_percent, processing_logs,
           chunk_progress, chunks, storage_warning, file_name, file_size_bytes, duration_seconds,
           level, is_sample, last_played_position, last_practiced_at, created_at, last_accessed_at,
           sync_version, origin_device_id, deleted_at, client_updated_at, server_updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9,
           $10, $11, $12, $13, $14,
           $15, $16, $17, $18::jsonb,
           $19::jsonb, $20::jsonb, $21, $22, $23, $24,
           $25, $26, $27, $28, $29, $30,
           $31, $32, NULL, $33, NOW()
         )
         ON CONFLICT (user_id, id) DO UPDATE SET
           title = EXCLUDED.title,
           source_type = EXCLUDED.source_type,
           source_label = EXCLUDED.source_label,
           source_url = EXCLUDED.source_url,
           embed_url = EXCLUDED.embed_url,
           video_id = EXCLUDED.video_id,
           video_title = EXCLUDED.video_title,
           audio_file_id = EXCLUDED.audio_file_id,
           server_media_key = EXCLUDED.server_media_key,
           transcription_job_id = EXCLUDED.transcription_job_id,
           transcript_id = EXCLUDED.transcript_id,
           transcript_status = EXCLUDED.transcript_status,
           transcript_status_message = EXCLUDED.transcript_status_message,
           transcript_error = EXCLUDED.transcript_error,
           processing_percent = EXCLUDED.processing_percent,
           processing_logs = EXCLUDED.processing_logs,
           chunk_progress = EXCLUDED.chunk_progress,
           chunks = EXCLUDED.chunks,
           storage_warning = EXCLUDED.storage_warning,
           file_name = EXCLUDED.file_name,
           file_size_bytes = EXCLUDED.file_size_bytes,
           duration_seconds = EXCLUDED.duration_seconds,
           level = EXCLUDED.level,
           is_sample = EXCLUDED.is_sample,
           last_played_position = EXCLUDED.last_played_position,
           last_practiced_at = EXCLUDED.last_practiced_at,
           last_accessed_at = EXCLUDED.last_accessed_at,
           sync_version = EXCLUDED.sync_version,
           origin_device_id = EXCLUDED.origin_device_id,
           deleted_at = NULL,
           client_updated_at = EXCLUDED.client_updated_at,
           server_updated_at = NOW()`,
        [
          userId,
          recordId,
          asString(p.title, "Untitled Material"),
          pickEnum(
            p.sourceType,
            ["audio-file", "video-file", "youtube", "tiktok", "sample"],
            "audio-file",
          ),
          asString(p.sourceLabel),
          asNullableString(p.sourceUrl),
          asNullableString(p.embedUrl),
          asNullableString(p.videoId),
          asNullableString(p.videoTitle),
          asNullableString(p.audioFileId),
          asNullableString(p.serverMediaKey),
          asNullableString(p.transcriptionJobId),
          asNullableString(p.transcriptId),
          asNullableString(p.transcriptStatus),
          asNullableString(p.transcriptStatusMessage),
          asNullableString(p.transcriptError),
          typeof p.processingPercent === "number" &&
          Number.isFinite(p.processingPercent)
            ? p.processingPercent
            : null,
          p.processingLogs ? JSON.stringify(p.processingLogs) : null,
          p.chunkProgress ? JSON.stringify(p.chunkProgress) : null,
          p.chunks ? JSON.stringify(p.chunks) : null,
          asNullableString(p.storageWarning),
          asNullableString(p.fileName),
          typeof p.fileSizeBytes === "number"
            ? asNonNegativeInt(p.fileSizeBytes)
            : null,
          asNonNegativeNumber(p.durationSeconds, 0),
          pickEnum(p.level, ["N5", "N4", "N3", "N2", "N1"], "N4"),
          Boolean(p.isSample),
          asNonNegativeNumber(p.lastPlayedPosition, 0),
          toNullableIso(p.lastPracticedAt),
          toIso(p.createdAt),
          toIso(p.lastAccessedAt),
          serverVersion,
          deviceId,
          clientUpdatedAt,
        ],
      );
      break;
    }

    case "audioFiles": {
      const r2ObjectKey = asNullableString(p.r2ObjectKey);
      const r2Bucket = asNullableString(p.r2Bucket);
      const sha256Checksum = asNullableString(p.sha256Checksum);
      const uploadStatus = r2ObjectKey ? "uploaded" : "pending";
      await tx.query(
        `INSERT INTO audio_files (
           user_id, id, material_id, file_name, mime_type, size_bytes, duration_seconds,
           storage_provider, r2_bucket, r2_object_key, sha256_checksum, etag, upload_status,
           created_at, sync_version, origin_device_id, deleted_at, client_updated_at, server_updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, NULL, $17, NOW()
         )
         ON CONFLICT (user_id, id) DO UPDATE SET
           material_id = EXCLUDED.material_id,
           file_name = EXCLUDED.file_name,
           mime_type = EXCLUDED.mime_type,
           size_bytes = EXCLUDED.size_bytes,
           duration_seconds = EXCLUDED.duration_seconds,
           storage_provider = EXCLUDED.storage_provider,
           r2_bucket = EXCLUDED.r2_bucket,
           r2_object_key = EXCLUDED.r2_object_key,
           sha256_checksum = EXCLUDED.sha256_checksum,
           etag = EXCLUDED.etag,
           upload_status = EXCLUDED.upload_status,
           sync_version = EXCLUDED.sync_version,
           origin_device_id = EXCLUDED.origin_device_id,
           deleted_at = NULL,
           client_updated_at = EXCLUDED.client_updated_at,
           server_updated_at = NOW()`,
        [
          userId,
          recordId,
          asString(p.materialId, recordId),
          asString(p.fileName, "audio.mp3"),
          asString(p.mimeType, "audio/mpeg"),
          asNonNegativeInt(p.sizeBytes, 0),
          asNonNegativeNumber(p.durationSeconds, 0),
          asString(p.storageProvider, "cloudflare-r2"),
          r2Bucket,
          r2ObjectKey,
          sha256Checksum,
          asNullableString(p.etag),
          uploadStatus,
          toIso(p.createdAt),
          serverVersion,
          deviceId,
          clientUpdatedAt,
        ],
      );
      break;
    }

    case "transcripts": {
      const materialId = asString(p.materialId, recordId);
      // Preserve unique (user_id, material_id) constraint when a material's transcript is regenerated
      await tx.query(
        `DELETE FROM transcripts WHERE user_id = $1 AND material_id = $2 AND id <> $3`,
        [userId, materialId, recordId],
      );
      await tx.query(
        `INSERT INTO transcripts (
           user_id, id, material_id, video_id, language, timestamps_available, is_sample,
           sentences_json, created_at, sync_version, origin_device_id, deleted_at,
           client_updated_at, server_updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, NULL, $12, NOW()
         )
         ON CONFLICT (user_id, id) DO UPDATE SET
           material_id = EXCLUDED.material_id,
           video_id = EXCLUDED.video_id,
           language = EXCLUDED.language,
           timestamps_available = EXCLUDED.timestamps_available,
           is_sample = EXCLUDED.is_sample,
           sentences_json = EXCLUDED.sentences_json,
           sync_version = EXCLUDED.sync_version,
           origin_device_id = EXCLUDED.origin_device_id,
           deleted_at = NULL,
           client_updated_at = EXCLUDED.client_updated_at,
           server_updated_at = NOW()`,
        [
          userId,
          recordId,
          materialId,
          asNullableString(p.videoId),
          asString(p.language, "ja"),
          typeof p.timestampsAvailable === "boolean"
            ? p.timestampsAvailable
            : null,
          Boolean(p.isSample),
          JSON.stringify(Array.isArray(p.sentences) ? p.sentences : []),
          toIso(p.createdAt),
          serverVersion,
          deviceId,
          clientUpdatedAt,
        ],
      );
      break;
    }

    case "transcriptSentences": {
      await tx.query(
        `INSERT INTO transcript_sentences (
           user_id, id, sentence_id, transcript_id, sentence_index, start_time, end_time,
           timestamps_available, japanese, hiragana, romaji, burmese, english, confidence,
           sync_version, origin_device_id, deleted_at, client_updated_at, server_updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, NULL, $17, NOW()
         )
         ON CONFLICT (user_id, id) DO UPDATE SET
           sentence_id = EXCLUDED.sentence_id,
           transcript_id = EXCLUDED.transcript_id,
           sentence_index = EXCLUDED.sentence_index,
           start_time = EXCLUDED.start_time,
           end_time = EXCLUDED.end_time,
           timestamps_available = EXCLUDED.timestamps_available,
           japanese = EXCLUDED.japanese,
           hiragana = EXCLUDED.hiragana,
           romaji = EXCLUDED.romaji,
           burmese = EXCLUDED.burmese,
           english = EXCLUDED.english,
           confidence = EXCLUDED.confidence,
           sync_version = EXCLUDED.sync_version,
           origin_device_id = EXCLUDED.origin_device_id,
           deleted_at = NULL,
           client_updated_at = EXCLUDED.client_updated_at,
           server_updated_at = NOW()`,
        [
          userId,
          recordId,
          asString(p.sentenceId, recordId),
          asString(p.transcriptId, "unknown"),
          asNonNegativeInt(p.index, 0),
          typeof p.startTime === "number" && Number.isFinite(p.startTime)
            ? p.startTime
            : null,
          typeof p.endTime === "number" && Number.isFinite(p.endTime)
            ? p.endTime
            : null,
          typeof p.timestampsAvailable === "boolean"
            ? p.timestampsAvailable
            : null,
          asString(p.japanese),
          asString(p.hiragana),
          asString(p.romaji),
          asString(p.burmese),
          asNullableString(p.english),
          typeof p.confidence === "number" && Number.isFinite(p.confidence)
            ? p.confidence
            : null,
          serverVersion,
          deviceId,
          clientUpdatedAt,
        ],
      );
      break;
    }

    case "vocabulary": {
      await tx.query(
        `INSERT INTO vocabulary (
           user_id, id, word, hiragana, kanji, romaji, burmese_meaning, english_meaning,
           example_sentence, example_translation, jlpt_level, tags, source_material_id,
           source_material_title, source_sentence_id, learned, review_count, next_review_date,
           is_sample, date_added, sync_version, origin_device_id, deleted_at,
           client_updated_at, server_updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15,
           $16, $17, $18, $19, $20, $21, $22, NULL, $23, NOW()
         )
         ON CONFLICT (user_id, id) DO UPDATE SET
           word = EXCLUDED.word,
           hiragana = EXCLUDED.hiragana,
           kanji = EXCLUDED.kanji,
           romaji = EXCLUDED.romaji,
           burmese_meaning = EXCLUDED.burmese_meaning,
           english_meaning = EXCLUDED.english_meaning,
           example_sentence = EXCLUDED.example_sentence,
           example_translation = EXCLUDED.example_translation,
           jlpt_level = EXCLUDED.jlpt_level,
           tags = EXCLUDED.tags,
           source_material_id = EXCLUDED.source_material_id,
           source_material_title = EXCLUDED.source_material_title,
           source_sentence_id = EXCLUDED.source_sentence_id,
           learned = EXCLUDED.learned,
           review_count = EXCLUDED.review_count,
           next_review_date = EXCLUDED.next_review_date,
           is_sample = EXCLUDED.is_sample,
           date_added = EXCLUDED.date_added,
           sync_version = EXCLUDED.sync_version,
           origin_device_id = EXCLUDED.origin_device_id,
           deleted_at = NULL,
           client_updated_at = EXCLUDED.client_updated_at,
           server_updated_at = NOW()`,
        [
          userId,
          recordId,
          asString(p.word),
          asString(p.hiragana),
          asString(p.kanji),
          asString(p.romaji),
          asString(p.burmeseMeaning),
          asNullableString(p.englishMeaning),
          asString(p.exampleSentence),
          asString(p.exampleTranslation),
          pickEnum(p.jlptLevel, ["N5", "N4", "N3", "N2", "N1"], "N4"),
          JSON.stringify(Array.isArray(p.tags) ? p.tags : []),
          asNullableString(p.sourceMaterialId),
          asNullableString(p.sourceMaterialTitle),
          asNullableString(p.sourceSentenceId),
          Boolean(p.learned),
          asNonNegativeInt(p.reviewCount, 0),
          toNullableIso(p.nextReviewDate),
          Boolean(p.isSample),
          toIso(p.dateAdded),
          serverVersion,
          deviceId,
          clientUpdatedAt,
        ],
      );
      break;
    }

    case "practiceSessions": {
      await tx.query(
        `INSERT INTO practice_sessions (
           user_id, id, type, material_id, duration_seconds, items_completed, notes, date,
           created_at, sync_version, origin_device_id, deleted_at, client_updated_at, server_updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL, $12, NOW()
         )
         ON CONFLICT (user_id, id) DO UPDATE SET
           type = EXCLUDED.type,
           material_id = EXCLUDED.material_id,
           duration_seconds = EXCLUDED.duration_seconds,
           items_completed = EXCLUDED.items_completed,
           notes = EXCLUDED.notes,
           date = EXCLUDED.date,
           sync_version = EXCLUDED.sync_version,
           origin_device_id = EXCLUDED.origin_device_id,
           deleted_at = NULL,
           client_updated_at = EXCLUDED.client_updated_at,
           server_updated_at = NOW()`,
        [
          userId,
          recordId,
          pickEnum(
            p.type,
            ["listening", "speaking", "shadowing", "vocabulary"],
            "listening",
          ),
          asNullableString(p.materialId),
          asNonNegativeNumber(p.durationSeconds, 0),
          asNonNegativeInt(p.itemsCompleted, 0),
          asNullableString(p.notes),
          asString(p.date, new Date().toISOString().slice(0, 10)),
          toIso(p.createdAt),
          serverVersion,
          deviceId,
          clientUpdatedAt,
        ],
      );
      break;
    }

    case "shadowingSessions": {
      await tx.query(
        `INSERT INTO shadowing_sessions (
           user_id, id, material_id, practice_mode, sentences_practiced, duration_seconds,
           last_sentence_index, created_at, sync_version, origin_device_id, deleted_at,
           client_updated_at, server_updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, $11, NOW()
         )
         ON CONFLICT (user_id, id) DO UPDATE SET
           material_id = EXCLUDED.material_id,
           practice_mode = EXCLUDED.practice_mode,
           sentences_practiced = EXCLUDED.sentences_practiced,
           duration_seconds = EXCLUDED.duration_seconds,
           last_sentence_index = EXCLUDED.last_sentence_index,
           sync_version = EXCLUDED.sync_version,
           origin_device_id = EXCLUDED.origin_device_id,
           deleted_at = NULL,
           client_updated_at = EXCLUDED.client_updated_at,
           server_updated_at = NOW()`,
        [
          userId,
          recordId,
          asString(p.materialId, "unknown"),
          pickEnum(
            p.practiceMode,
            [
              "listen-first",
              "listen-repeat",
              "record-compare",
              "sentence-loop",
              "full-shadowing",
            ],
            "listen-repeat",
          ),
          asNonNegativeInt(p.sentencesPracticed, 0),
          asNonNegativeNumber(p.durationSeconds, 0),
          asNonNegativeInt(p.lastSentenceIndex, 0),
          toIso(p.createdAt),
          serverVersion,
          deviceId,
          clientUpdatedAt,
        ],
      );
      break;
    }

    case "speakingRecordings": {
      const r2ObjectKey = asNullableString(p.r2ObjectKey);
      const r2Bucket = asNullableString(p.r2Bucket);
      const sha256Checksum = asNullableString(p.sha256Checksum);
      const uploadStatus = r2ObjectKey ? "uploaded" : "pending";
      await tx.query(
        `INSERT INTO speaking_recordings (
           user_id, id, sentence_id, material_id, target_japanese, recognized_transcript,
           duration_seconds, mime_type, size_bytes, mode, storage_provider, r2_bucket,
           r2_object_key, sha256_checksum, etag, upload_status, created_at, sync_version,
           origin_device_id, deleted_at, client_updated_at, server_updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17,
           $18, $19, NULL, $20, NOW()
         )
         ON CONFLICT (user_id, id) DO UPDATE SET
           sentence_id = EXCLUDED.sentence_id,
           material_id = EXCLUDED.material_id,
           target_japanese = EXCLUDED.target_japanese,
           recognized_transcript = EXCLUDED.recognized_transcript,
           duration_seconds = EXCLUDED.duration_seconds,
           mime_type = EXCLUDED.mime_type,
           size_bytes = EXCLUDED.size_bytes,
           mode = EXCLUDED.mode,
           storage_provider = EXCLUDED.storage_provider,
           r2_bucket = EXCLUDED.r2_bucket,
           r2_object_key = EXCLUDED.r2_object_key,
           sha256_checksum = EXCLUDED.sha256_checksum,
           etag = EXCLUDED.etag,
           upload_status = EXCLUDED.upload_status,
           sync_version = EXCLUDED.sync_version,
           origin_device_id = EXCLUDED.origin_device_id,
           deleted_at = NULL,
           client_updated_at = EXCLUDED.client_updated_at,
           server_updated_at = NOW()`,
        [
          userId,
          recordId,
          asNullableString(p.sentenceId),
          asNullableString(p.materialId),
          asString(p.targetJapanese),
          asNullableString(p.recognizedTranscript),
          asNonNegativeNumber(p.durationSeconds, 0),
          asString(p.mimeType, "audio/webm"),
          asNonNegativeInt(p.sizeBytes, 0),
          pickEnum(p.mode, ["speaking", "shadowing"], "speaking"),
          asString(p.storageProvider, "cloudflare-r2"),
          r2Bucket,
          r2ObjectKey,
          sha256Checksum,
          asNullableString(p.etag),
          uploadStatus,
          toIso(p.createdAt),
          serverVersion,
          deviceId,
          clientUpdatedAt,
        ],
      );
      break;
    }

    case "learningProgress": {
      await tx.query(
        `INSERT INTO learning_progress (
           user_id, id, total_listening_seconds, speaking_practice_count, shadowing_practice_count,
           vocabulary_learned_count, streak_days, last_active_date, today_date,
           today_listening_seconds, today_speaking_count, today_shadowing_count,
           today_vocabulary_count, sync_version, origin_device_id, deleted_at,
           client_updated_at, server_updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NULL, $16, NOW()
         )
         ON CONFLICT (user_id, id) DO UPDATE SET
           total_listening_seconds = EXCLUDED.total_listening_seconds,
           speaking_practice_count = EXCLUDED.speaking_practice_count,
           shadowing_practice_count = EXCLUDED.shadowing_practice_count,
           vocabulary_learned_count = EXCLUDED.vocabulary_learned_count,
           streak_days = EXCLUDED.streak_days,
           last_active_date = EXCLUDED.last_active_date,
           today_date = EXCLUDED.today_date,
           today_listening_seconds = EXCLUDED.today_listening_seconds,
           today_speaking_count = EXCLUDED.today_speaking_count,
           today_shadowing_count = EXCLUDED.today_shadowing_count,
           today_vocabulary_count = EXCLUDED.today_vocabulary_count,
           sync_version = EXCLUDED.sync_version,
           origin_device_id = EXCLUDED.origin_device_id,
           deleted_at = NULL,
           client_updated_at = EXCLUDED.client_updated_at,
           server_updated_at = NOW()`,
        [
          userId,
          recordId,
          asNonNegativeNumber(p.totalListeningSeconds, 0),
          asNonNegativeInt(p.speakingPracticeCount, 0),
          asNonNegativeInt(p.shadowingPracticeCount, 0),
          asNonNegativeInt(p.vocabularyLearnedCount, 0),
          asNonNegativeInt(p.streakDays, 0),
          asString(p.lastActiveDate),
          asString(p.todayDate),
          asNonNegativeNumber(p.todayListeningSeconds, 0),
          asNonNegativeInt(p.todaySpeakingCount, 0),
          asNonNegativeInt(p.todayShadowingCount, 0),
          asNonNegativeInt(p.todayVocabularyCount, 0),
          serverVersion,
          deviceId,
          clientUpdatedAt,
        ],
      );
      break;
    }

    case "conversationHistory": {
      await tx.query(
        `INSERT INTO conversation_history (
           user_id, id, mode, level, messages, updated_at, sync_version, origin_device_id,
           deleted_at, client_updated_at, server_updated_at
         ) VALUES (
           $1, $2, $3, $4, $5::jsonb, $6, $7, $8, NULL, $9, NOW()
         )
         ON CONFLICT (user_id, id) DO UPDATE SET
           mode = EXCLUDED.mode,
           level = EXCLUDED.level,
           messages = EXCLUDED.messages,
           updated_at = EXCLUDED.updated_at,
           sync_version = EXCLUDED.sync_version,
           origin_device_id = EXCLUDED.origin_device_id,
           deleted_at = NULL,
           client_updated_at = EXCLUDED.client_updated_at,
           server_updated_at = NOW()`,
        [
          userId,
          recordId,
          asString(p.mode, "Free Conversation"),
          asString(p.level, "Intermediate"),
          JSON.stringify(Array.isArray(p.messages) ? p.messages : []),
          toIso(p.updatedAt),
          serverVersion,
          deviceId,
          clientUpdatedAt,
        ],
      );
      break;
    }

    case "subtitleProjects": {
      await tx.query(
        `INSERT INTO subtitle_projects (
           user_id, id, title, video_source_type, youtube_url, youtube_video_id, local_video_name,
           segments, unmatched_burmese, display_settings, preserve_katakana, phonetic_particles,
           created_at, updated_at, sync_version, origin_device_id, deleted_at,
           client_updated_at, server_updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11, $12,
           $13, $14, $15, $16, NULL, $17, NOW()
         )
         ON CONFLICT (user_id, id) DO UPDATE SET
           title = EXCLUDED.title,
           video_source_type = EXCLUDED.video_source_type,
           youtube_url = EXCLUDED.youtube_url,
           youtube_video_id = EXCLUDED.youtube_video_id,
           local_video_name = EXCLUDED.local_video_name,
           segments = EXCLUDED.segments,
           unmatched_burmese = EXCLUDED.unmatched_burmese,
           display_settings = EXCLUDED.display_settings,
           preserve_katakana = EXCLUDED.preserve_katakana,
           phonetic_particles = EXCLUDED.phonetic_particles,
           updated_at = EXCLUDED.updated_at,
           sync_version = EXCLUDED.sync_version,
           origin_device_id = EXCLUDED.origin_device_id,
           deleted_at = NULL,
           client_updated_at = EXCLUDED.client_updated_at,
           server_updated_at = NOW()`,
        [
          userId,
          recordId,
          asString(p.title, "Untitled Subtitle Project"),
          pickEnum(p.videoSourceType, ["none", "youtube", "local"], "none"),
          asNullableString(p.youtubeUrl),
          asNullableString(p.youtubeVideoId),
          asNullableString(p.localVideoName),
          JSON.stringify(Array.isArray(p.segments) ? p.segments : []),
          JSON.stringify(
            Array.isArray(p.unmatchedBurmese) ? p.unmatchedBurmese : [],
          ),
          JSON.stringify(
            p.displaySettings && typeof p.displaySettings === "object"
              ? p.displaySettings
              : {},
          ),
          p.preserveKatakana !== false,
          p.phoneticParticles !== false,
          toIso(p.createdAt),
          toIso(p.updatedAt),
          serverVersion,
          deviceId,
          clientUpdatedAt,
        ],
      );
      break;
    }
  }
}

export class PostgresSyncRepository implements SyncRepository {
  readonly backendName = "postgresql" as const;
  private readonly db: PostgresDatabase;
  private readonly getMediaBackendStatus: () => {
    mediaBackend: "cloudflare-r2" | "local-preview" | "unconfigured";
    r2Configured: boolean;
  };

  constructor(
    db: PostgresDatabase,
    getMediaBackendStatus: () => {
      mediaBackend: "cloudflare-r2" | "local-preview" | "unconfigured";
      r2Configured: boolean;
    },
  ) {
    this.db = db;
    this.getMediaBackendStatus = getMediaBackendStatus;
  }

  async getStatusSummary(
    userId: string,
    deviceId: string | null,
  ): Promise<SyncStatusSummary> {
    const perStoreCounts = emptyStoreCounts();
    const [countsRes, seqRes, metaRes] = await Promise.all([
      this.db.query<{ store_name: string; cnt: string }>(
        `SELECT store_name, COUNT(*) AS cnt
         FROM sync_entities
         WHERE user_id = $1 AND deleted_at IS NULL
         GROUP BY store_name`,
        [userId],
      ),
      this.db.query<{ max_seq: string | null }>(
        `SELECT COALESCE(MAX(server_seq), 0) AS max_seq
         FROM sync_entities
         WHERE user_id = $1`,
        [userId],
      ),
      this.db.query<{ last_synced_at: Date | null }>(
        `SELECT MAX(last_synced_at) AS last_synced_at
         FROM sync_metadata
         WHERE user_id = $1 AND ($2::text IS NULL OR device_id = $2)`,
        [userId, deviceId],
      ),
    ]);

    let totalSyncedRecords = 0;
    for (const row of countsRes.rows) {
      if (isValidSyncStoreName(row.store_name)) {
        const cnt = Number(row.cnt || 0);
        perStoreCounts[row.store_name] = cnt;
        totalSyncedRecords += cnt;
      }
    }

    const media = this.getMediaBackendStatus();
    return {
      userId,
      backend: this.backendName,
      latestSeq: Number(seqRes.rows[0]?.max_seq ?? 0),
      totalSyncedRecords,
      perStoreCounts,
      lastSyncedAt: toNullableIso(metaRes.rows[0]?.last_synced_at),
      mediaBackend: media.mediaBackend,
      r2Configured: media.r2Configured,
    };
  }

  async pullChanges(
    userId: string,
    sinceSeq: number,
    limit: number,
  ): Promise<SyncPullResult> {
    const safeSince = Math.max(0, Math.floor(sinceSeq));
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));

    const [rowsRes, maxSeqRes] = await Promise.all([
      this.db.query<{
        store_name: string;
        record_id: string;
        payload_json: Record<string, unknown>;
        payload_hash: string;
        server_version: string | number;
        server_seq: string | number;
        origin_device_id: string | null;
        client_updated_at: Date | null;
        deleted_at: Date | null;
        updated_at: Date;
      }>(
        `SELECT
           store_name, record_id, payload_json, payload_hash, server_version,
           server_seq, origin_device_id, client_updated_at, deleted_at, updated_at
         FROM sync_entities
         WHERE user_id = $1 AND server_seq > $2
         ORDER BY server_seq ASC
         LIMIT $3`,
        [userId, safeSince, safeLimit + 1],
      ),
      this.db.query<{ max_seq: string | null }>(
        `SELECT COALESCE(MAX(server_seq), 0) AS max_seq
         FROM sync_entities
         WHERE user_id = $1`,
        [userId],
      ),
    ]);

    const hasMore = rowsRes.rows.length > safeLimit;
    const slice = rowsRes.rows.slice(0, safeLimit);

    const changes: SyncEntityChange[] = slice
      .filter((r) => isValidSyncStoreName(r.store_name))
      .map((r) => ({
        storeName: r.store_name as SyncStoreName,
        recordId: r.record_id,
        payload: r.deleted_at ? null : r.payload_json,
        payloadHash: r.payload_hash,
        serverVersion: Number(r.server_version),
        serverSeq: Number(r.server_seq),
        originDeviceId: r.origin_device_id,
        clientUpdatedAt: toNullableIso(r.client_updated_at),
        deletedAt: toNullableIso(r.deleted_at),
        updatedAt: toIso(r.updated_at),
      }));

    return {
      changes,
      latestSeq: Number(maxSeqRes.rows[0]?.max_seq ?? 0),
      hasMore,
    };
  }

  async pushBatch(
    userId: string,
    deviceId: string | null,
    operations: SyncPushOperation[],
  ): Promise<SyncPushResult> {
    assertSyncPayloadHashes(operations);
    if (operations.length === 0) {
      const seqRes = await this.db.query<{ max_seq: string | null }>(
        `SELECT COALESCE(MAX(server_seq), 0) AS max_seq FROM sync_entities WHERE user_id = $1`,
        [userId],
      );
      return {
        accepted: [],
        conflicts: [],
        latestSeq: Number(seqRes.rows[0]?.max_seq ?? 0),
      };
    }

    const ordered = sortOperationsTopologically(operations);

    return this.db.withTransaction(async (tx) => {
      // Lock per-user profile row to serialize server_seq allocation safely across concurrent requests
      await tx.query(`SELECT id FROM user_profiles WHERE id = $1 FOR UPDATE`, [
        userId,
      ]);
      await tx.query(`SET CONSTRAINTS ALL DEFERRED`);

      const maxSeqRes = await tx.query<{ max_seq: string | null }>(
        `SELECT COALESCE(MAX(server_seq), 0) AS max_seq FROM sync_entities WHERE user_id = $1`,
        [userId],
      );
      let nextSeq = Number(maxSeqRes.rows[0]?.max_seq ?? 0);

      const accepted: SyncAcceptedItem[] = [];
      const conflicts: SyncConflictItem[] = [];

      for (const op of ordered) {
        const existingRes = await tx.query<{
          payload_json: Record<string, unknown>;
          payload_hash: string;
          server_version: string | number;
          server_seq: string | number;
          origin_device_id: string | null;
          client_updated_at: Date | null;
          deleted_at: Date | null;
          updated_at: Date;
        }>(
          `SELECT
             payload_json, payload_hash, server_version, server_seq,
             origin_device_id, client_updated_at, deleted_at, updated_at
           FROM sync_entities
           WHERE user_id = $1 AND store_name = $2 AND record_id = $3
           LIMIT 1`,
          [userId, op.storeName, op.recordId],
        );
        const existing = existingRes.rows[0];
        const expectedVersion = op.expectedBaseVersion ?? 0;

        if (!existing) {
          if (op.operation === "delete") {
            nextSeq += 1;
            const deletedIso = new Date().toISOString();
            await tx.query(
              `INSERT INTO sync_entities (
                 user_id, store_name, record_id, payload_json, payload_hash,
                 server_version, server_seq, origin_device_id, client_updated_at, deleted_at,
                 created_at, updated_at
               ) VALUES ($1, $2, $3, '{}'::jsonb, $4, 1, $5, $6, $7, $8, NOW(), NOW())`,
              [
                userId,
                op.storeName,
                op.recordId,
                op.payloadHash || "deleted",
                nextSeq,
                deviceId,
                toNullableIso(op.clientUpdatedAt),
                deletedIso,
              ],
            );
            accepted.push({
              storeName: op.storeName,
              recordId: op.recordId,
              operation: "delete",
              serverVersion: 1,
              serverSeq: nextSeq,
              payloadHash: op.payloadHash || "deleted",
              deletedAt: deletedIso,
            });
            continue;
          }

          nextSeq += 1;
          const payloadJson = op.payload || {};
          const payloadHash =
            op.payloadHash || stableJsonHash(op.storeName, payloadJson);
          const clientTs = toNullableIso(op.clientUpdatedAt);
          await tx.query(
            `INSERT INTO sync_entities (
               user_id, store_name, record_id, payload_json, payload_hash,
               server_version, server_seq, origin_device_id, client_updated_at, deleted_at,
               created_at, updated_at
             ) VALUES ($1, $2, $3, $4::jsonb, $5, 1, $6, $7, $8, NULL, NOW(), NOW())`,
            [
              userId,
              op.storeName,
              op.recordId,
              JSON.stringify(payloadJson),
              payloadHash,
              nextSeq,
              deviceId,
              clientTs,
            ],
          );

          await applyTypedTableMutation(tx, {
            userId,
            deviceId,
            storeName: op.storeName,
            recordId: op.recordId,
            operation: "upsert",
            payload: payloadJson,
            serverVersion: 1,
            clientUpdatedAt: clientTs,
            deletedAt: null,
            payloadHash,
          });

          await tx.query(
            `INSERT INTO record_revisions (
               user_id, device_id, entity_type, entity_id, revision_number,
               operation, payload_checksum, client_updated_at
             ) VALUES ($1, $2, $3, $4, 1, 'create', $5, $6)
             ON CONFLICT (user_id, entity_type, entity_id, revision_number) DO NOTHING`,
            [
              userId,
              deviceId,
              op.storeName,
              op.recordId,
              payloadHash,
              clientTs,
            ],
          );

          accepted.push({
            storeName: op.storeName,
            recordId: op.recordId,
            operation: "upsert",
            serverVersion: 1,
            serverSeq: nextSeq,
            payloadHash,
            deletedAt: null,
          });
          continue;
        }

        const existingVersion = Number(existing.server_version);
        const existingSeq = Number(existing.server_seq);
        const existingDeletedAt = toNullableIso(existing.deleted_at);

        // Idempotent deduplication checks before raising conflict
        if (
          op.operation === "upsert" &&
          !existingDeletedAt &&
          existing.payload_hash === op.payloadHash
        ) {
          accepted.push({
            storeName: op.storeName,
            recordId: op.recordId,
            operation: "upsert",
            serverVersion: existingVersion,
            serverSeq: existingSeq,
            payloadHash: existing.payload_hash,
            deletedAt: null,
            deduplicated: true,
          });
          continue;
        }

        if (op.operation === "delete" && existingDeletedAt !== null) {
          accepted.push({
            storeName: op.storeName,
            recordId: op.recordId,
            operation: "delete",
            serverVersion: existingVersion,
            serverSeq: existingSeq,
            payloadHash: existing.payload_hash,
            deletedAt: existingDeletedAt,
            deduplicated: true,
          });
          continue;
        }

        // Optimistic concurrency check: reject silent overwrite if another device modified it
        if (existingVersion !== expectedVersion) {
          conflicts.push({
            storeName: op.storeName,
            recordId: op.recordId,
            conflictType: existingDeletedAt
              ? "remote-deleted"
              : op.operation === "delete"
                ? "delete-vs-edit"
                : "edit-vs-edit",
            baseVersion: op.expectedBaseVersion,
            remoteVersion: existingVersion,
            remoteSeq: existingSeq,
            remotePayload: existingDeletedAt ? null : existing.payload_json,
            remotePayloadHash: existing.payload_hash,
            remoteDeletedAt: existingDeletedAt,
            remoteUpdatedAt: toIso(
              existing.client_updated_at || existing.updated_at,
            ),
            remoteDeviceId: existing.origin_device_id,
          });
          continue;
        }

        const nextVersion = existingVersion + 1;
        nextSeq += 1;
        const clientTs = toNullableIso(op.clientUpdatedAt);
        const deletedIso =
          op.operation === "delete" ? new Date().toISOString() : null;
        const payloadJson = op.operation === "delete" ? {} : op.payload || {};
        const payloadHash =
          op.operation === "delete"
            ? op.payloadHash || "deleted"
            : op.payloadHash || stableJsonHash(op.storeName, payloadJson);

        await tx.query(
          `UPDATE sync_entities
           SET payload_json = $4::jsonb,
               payload_hash = $5,
               server_version = $6,
               server_seq = $7,
               origin_device_id = $8,
               client_updated_at = $9,
               deleted_at = $10,
               updated_at = NOW()
           WHERE user_id = $1 AND store_name = $2 AND record_id = $3`,
          [
            userId,
            op.storeName,
            op.recordId,
            JSON.stringify(payloadJson),
            payloadHash,
            nextVersion,
            nextSeq,
            deviceId,
            clientTs,
            deletedIso,
          ],
        );

        await applyTypedTableMutation(tx, {
          userId,
          deviceId,
          storeName: op.storeName,
          recordId: op.recordId,
          operation: op.operation,
          payload: payloadJson,
          serverVersion: nextVersion,
          clientUpdatedAt: clientTs,
          deletedAt: deletedIso,
          payloadHash,
        });

        await tx.query(
          `INSERT INTO record_revisions (
             user_id, device_id, entity_type, entity_id, revision_number,
             operation, payload_checksum, client_updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (user_id, entity_type, entity_id, revision_number) DO NOTHING`,
          [
            userId,
            deviceId,
            op.storeName,
            op.recordId,
            nextVersion,
            op.operation === "delete" ? "delete" : "update",
            payloadHash,
            clientTs,
          ],
        );

        accepted.push({
          storeName: op.storeName,
          recordId: op.recordId,
          operation: op.operation,
          serverVersion: nextVersion,
          serverSeq: nextSeq,
          payloadHash,
          deletedAt: deletedIso,
        });
      }

      const metaId = `sync_${userId}_${deviceId || "default"}_all`;
      await tx.query(
        `INSERT INTO sync_metadata (
           id, user_id, device_id, entity_type, last_cursor, last_synced_at, checkpoint_payload
         ) VALUES ($1, $2, $3, 'all', $4, NOW(), $5::jsonb)
         ON CONFLICT (user_id, COALESCE(device_id, ''), entity_type) DO UPDATE SET
           last_cursor = EXCLUDED.last_cursor,
           last_synced_at = NOW(),
           checkpoint_payload = EXCLUDED.checkpoint_payload,
           updated_at = NOW()`,
        [
          metaId,
          userId,
          deviceId,
          nextSeq,
          JSON.stringify({
            accepted: accepted.length,
            conflicts: conflicts.length,
          }),
        ],
      );

      return {
        accepted,
        conflicts,
        latestSeq: nextSeq,
      };
    });
  }

  async findMediaBySha256(
    userId: string,
    sha256Checksum: string,
    category: "audio-files" | "speaking-recordings",
  ): Promise<StoredMediaMetadata | null> {
    const res = await this.db.query<{
      id: string;
      user_id: string;
      sha256_checksum: string;
      category: "audio-files" | "speaking-recordings";
      file_name: string;
      mime_type: string;
      size_bytes: string | number;
      storage_provider: "cloudflare-r2" | "local-preview";
      r2_bucket: string | null;
      r2_object_key: string;
      etag: string | null;
      upload_status: "uploaded" | "deleted";
      created_at: Date;
    }>(
      `SELECT id, user_id, sha256_checksum, category, file_name, mime_type, size_bytes,
              storage_provider, r2_bucket, r2_object_key, etag, upload_status, created_at
       FROM sync_media_objects
       WHERE user_id = $1 AND sha256_checksum = $2 AND category = $3 AND upload_status = 'uploaded'
       LIMIT 1`,
      [userId, sha256Checksum, category],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      sha256Checksum: row.sha256_checksum,
      category: row.category,
      fileName: row.file_name,
      mimeType: row.mime_type,
      sizeBytes: Number(row.size_bytes),
      storageProvider: row.storage_provider,
      r2Bucket: row.r2_bucket,
      r2ObjectKey: row.r2_object_key,
      etag: row.etag,
      uploadStatus: row.upload_status,
      createdAt: toIso(row.created_at),
    };
  }

  async findMediaByKeyOrSha256(
    userId: string,
    params: { objectKey?: string; sha256Checksum?: string },
  ): Promise<StoredMediaMetadata | null> {
    if (!params.objectKey && !params.sha256Checksum) return null;
    const res = await this.db.query<{
      id: string;
      user_id: string;
      sha256_checksum: string;
      category: "audio-files" | "speaking-recordings";
      file_name: string;
      mime_type: string;
      size_bytes: string | number;
      storage_provider: "cloudflare-r2" | "local-preview";
      r2_bucket: string | null;
      r2_object_key: string;
      etag: string | null;
      upload_status: "uploaded" | "deleted";
      created_at: Date;
    }>(
      `SELECT id, user_id, sha256_checksum, category, file_name, mime_type, size_bytes,
              storage_provider, r2_bucket, r2_object_key, etag, upload_status, created_at
       FROM sync_media_objects
       WHERE user_id = $1
         AND upload_status = 'uploaded'
         AND (($2::text IS NOT NULL AND r2_object_key = $2)
              OR ($3::text IS NOT NULL AND sha256_checksum = $3))
       ORDER BY created_at DESC
       LIMIT 1`,
      [userId, params.objectKey || null, params.sha256Checksum || null],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      sha256Checksum: row.sha256_checksum,
      category: row.category,
      fileName: row.file_name,
      mimeType: row.mime_type,
      sizeBytes: Number(row.size_bytes),
      storageProvider: row.storage_provider,
      r2Bucket: row.r2_bucket,
      r2ObjectKey: row.r2_object_key,
      etag: row.etag,
      uploadStatus: row.upload_status,
      createdAt: toIso(row.created_at),
    };
  }

  async registerMediaObject(
    input: Omit<StoredMediaMetadata, "id" | "uploadStatus" | "createdAt">,
  ): Promise<StoredMediaMetadata> {
    const id = `med_${crypto.randomUUID()}`;
    const res = await this.db.query<{
      id: string;
      user_id: string;
      sha256_checksum: string;
      category: "audio-files" | "speaking-recordings";
      file_name: string;
      mime_type: string;
      size_bytes: string | number;
      storage_provider: "cloudflare-r2" | "local-preview";
      r2_bucket: string | null;
      r2_object_key: string;
      etag: string | null;
      upload_status: "uploaded" | "deleted";
      created_at: Date;
    }>(
      `INSERT INTO sync_media_objects (
         id, user_id, sha256_checksum, category, file_name, mime_type, size_bytes,
         storage_provider, r2_bucket, r2_object_key, etag, upload_status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'uploaded')
       ON CONFLICT (user_id, sha256_checksum, category) WHERE upload_status = 'uploaded'
       DO UPDATE SET
         file_name = EXCLUDED.file_name,
         updated_at = NOW()
       RETURNING id, user_id, sha256_checksum, category, file_name, mime_type,
                 size_bytes, storage_provider, r2_bucket, r2_object_key, etag,
                 upload_status, created_at`,
      [
        id,
        input.userId,
        input.sha256Checksum,
        input.category,
        input.fileName,
        input.mimeType,
        input.sizeBytes,
        input.storageProvider,
        input.r2Bucket,
        input.r2ObjectKey,
        input.etag,
      ],
    );
    const row = res.rows[0];
    return {
      userId: row.user_id,
      sha256Checksum: row.sha256_checksum,
      category: row.category,
      fileName: row.file_name,
      mimeType: row.mime_type,
      sizeBytes: Number(row.size_bytes),
      storageProvider: row.storage_provider,
      r2Bucket: row.r2_bucket,
      r2ObjectKey: row.r2_object_key,
      etag: row.etag,
      id: row.id,
      uploadStatus: row.upload_status,
      createdAt: toIso(row.created_at),
    };
  }

  async recordMediaReconciliation(input: Omit<MediaReconciliationRecord, 'id' | 'createdAt'>): Promise<void> {
    await this.db.query(
      `INSERT INTO media_reconciliation (id, user_id, object_key, sha256_checksum, category, storage_provider, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (object_key) DO NOTHING`,
      [`rec_${crypto.randomUUID()}`, input.userId, input.objectKey, input.sha256Checksum, input.category, input.storageProvider, input.reason.slice(0, 240)],
    );
  }

  async checkSyncIntegrity(
    userId: string,
    mediaManager?: SyncMediaBlobManager,
  ): Promise<ServerSyncIntegritySummary> {
    const perStoreCounts = emptyStoreCounts();
    const res = await this.db.query<{
      store_name: string;
      record_id: string;
      payload_json: Record<string, unknown> | null;
      payload_hash: string;
      server_version: string | number;
      server_seq: string | number;
      deleted_at: Date | null;
    }>(
      `SELECT store_name, record_id, payload_json, payload_hash, server_version, server_seq, deleted_at
       FROM sync_entities
       WHERE user_id = $1`,
      [userId],
    );

    const mediaRes = await this.db.query<{
      id: string;
      user_id: string;
      sha256_checksum: string;
      category: "audio-files" | "speaking-recordings";
      file_name: string;
      mime_type: string;
      size_bytes: string | number;
      storage_provider: "cloudflare-r2" | "local-preview";
      r2_bucket: string | null;
      r2_object_key: string;
      etag: string | null;
      upload_status: "uploaded" | "deleted";
      created_at: Date;
    }>(
      `SELECT id, user_id, sha256_checksum, category, file_name, mime_type, size_bytes,
              storage_provider, r2_bucket, r2_object_key, etag, upload_status, created_at
       FROM sync_media_objects
       WHERE user_id = $1 AND upload_status = 'uploaded'`,
      [userId],
    );

    const rows = res.rows.map((r) => ({
      storeName: r.store_name as SyncStoreName,
      recordId: r.record_id,
      payloadJson: r.payload_json,
      payloadHash: r.payload_hash,
      serverVersion: Number(r.server_version),
      serverSeq: Number(r.server_seq),
      deletedAt: toNullableIso(r.deleted_at),
    }));

    const mediaList: StoredMediaMetadata[] = mediaRes.rows.map((m) => ({
      id: m.id,
      userId: m.user_id,
      sha256Checksum: m.sha256_checksum,
      category: m.category,
      fileName: m.file_name,
      mimeType: m.mime_type,
      sizeBytes: Number(m.size_bytes),
      storageProvider: m.storage_provider,
      r2Bucket: m.r2_bucket,
      r2ObjectKey: m.r2_object_key,
      etag: m.etag,
      uploadStatus: m.upload_status,
      createdAt: toIso(m.created_at),
    }));

    return evaluateServerSyncIntegrity({
      userId,
      backend: this.backendName,
      perStoreCounts,
      rows,
      mediaList,
      mediaManager,
    });
  }

  async inspectMigrationState(
    userId: string,
    mediaManager?: SyncMediaBlobManager,
  ): Promise<ServerMigrationInspectDigest> {
    const seqRes = await this.db.query<{ latest_seq: string | number | null }>(
      `SELECT COALESCE(MAX(server_seq), 0) AS latest_seq FROM sync_entities WHERE user_id = $1`,
      [userId],
    );
    const latestSeq = Number(seqRes.rows[0]?.latest_seq ?? 0);

    const entRes = await this.db.query<{
      store_name: string;
      record_id: string;
      payload_json: Record<string, unknown> | null;
      payload_hash: string;
      server_version: string | number;
      server_seq: string | number;
      client_updated_at: Date | null;
      updated_at: Date;
    }>(
      `SELECT store_name, record_id, payload_json, payload_hash, server_version, server_seq, client_updated_at, updated_at
       FROM sync_entities
       WHERE user_id = $1 AND deleted_at IS NULL
       ORDER BY server_seq ASC`,
      [userId],
    );

    const mediaRes = await this.db.query<{
      id: string;
      user_id: string;
      sha256_checksum: string;
      category: "audio-files" | "speaking-recordings";
      file_name: string;
      mime_type: string;
      size_bytes: string | number;
      storage_provider: "cloudflare-r2" | "local-preview";
      r2_bucket: string | null;
      r2_object_key: string;
      etag: string | null;
      upload_status: "uploaded" | "deleted";
      created_at: Date;
    }>(
      `SELECT id, user_id, sha256_checksum, category, file_name, mime_type, size_bytes,
              storage_provider, r2_bucket, r2_object_key, etag, upload_status, created_at
       FROM sync_media_objects
       WHERE user_id = $1 AND upload_status = 'uploaded'`,
      [userId],
    );

    const mediaObjects = await Promise.all(
      mediaRes.rows.map(async (m) => {
        const meta: StoredMediaMetadata = {
          id: m.id,
          userId: m.user_id,
          sha256Checksum: m.sha256_checksum,
          category: m.category,
          fileName: m.file_name,
          mimeType: m.mime_type,
          sizeBytes: Number(m.size_bytes),
          storageProvider: m.storage_provider,
          r2Bucket: m.r2_bucket,
          r2ObjectKey: m.r2_object_key,
          etag: m.etag,
          uploadStatus: m.upload_status,
          createdAt: toIso(m.created_at),
        };
        const existsInStorage = mediaManager
          ? (await mediaManager.headMediaObject(meta)).exists
          : true;
        return {
          id: meta.id,
          userId: meta.userId,
          category: meta.category,
          sha256Checksum: meta.sha256Checksum,
          r2ObjectKey: meta.r2ObjectKey,
          sizeBytes: meta.sizeBytes,
          mimeType: meta.mimeType,
          uploadStatus: meta.uploadStatus,
          existsInStorage,
        };
      }),
    );

    const mediaBackendStatus = mediaManager
      ? mediaManager.getBackendStatus().mediaBackend
      : "unconfigured";

    return {
      userId,
      backend: this.backendName,
      mediaBackend: mediaBackendStatus,
      latestSeq,
      entities: entRes.rows
        .filter((r) => isValidSyncStoreName(r.store_name))
        .map((r) => ({
          storeName: r.store_name as SyncStoreName,
          recordId: r.record_id,
          payload: r.payload_json,
          payloadHash: r.payload_hash,
          serverVersion: Number(r.server_version),
          serverSeq: Number(r.server_seq),
          clientUpdatedAt: toNullableIso(r.client_updated_at),
          updatedAt: toIso(r.updated_at),
        })),
      mediaObjects,
      inspectedAt: new Date().toISOString(),
    };
  }
}

interface StoredMemoryEntity {
  userId: string;
  storeName: SyncStoreName;
  recordId: string;
  payloadJson: Record<string, unknown>;
  payloadHash: string;
  serverVersion: number;
  serverSeq: number;
  originDeviceId: string | null;
  clientUpdatedAt: string | null;
  deletedAt: string | null;
  updatedAt: string;
}

/**
 * Ephemeral in-memory sync repository used strictly in non-production local preview
 * and unit tests when PostgreSQL DATABASE_URL is not configured.
 */
export class InMemorySyncRepository implements SyncRepository {
  readonly backendName = "memory-preview" as const;
  private readonly entitiesByUser = new Map<
    string,
    Map<string, StoredMemoryEntity>
  >();
  private readonly seqByUser = new Map<string, number>();
  private readonly lastSyncedByUser = new Map<string, string>();
  private readonly mediaByUser = new Map<string, StoredMediaMetadata[]>();
  readonly mediaReconciliation: MediaReconciliationRecord[] = [];
  private readonly getMediaBackendStatus: () => {
    mediaBackend: "cloudflare-r2" | "local-preview" | "unconfigured";
    r2Configured: boolean;
  };

  constructor(
    getMediaBackendStatus: () => {
      mediaBackend: "cloudflare-r2" | "local-preview" | "unconfigured";
      r2Configured: boolean;
    } = () => ({ mediaBackend: "local-preview", r2Configured: false }),
  ) {
    this.getMediaBackendStatus = getMediaBackendStatus;
  }

  private getUserMap(userId: string): Map<string, StoredMemoryEntity> {
    let map = this.entitiesByUser.get(userId);
    if (!map) {
      map = new Map<string, StoredMemoryEntity>();
      this.entitiesByUser.set(userId, map);
    }
    return map;
  }

  private entityKey(storeName: SyncStoreName, recordId: string): string {
    return `${storeName}::${recordId}`;
  }

  async getStatusSummary(userId: string): Promise<SyncStatusSummary> {
    const map = this.getUserMap(userId);
    const perStoreCounts = emptyStoreCounts();
    let totalSyncedRecords = 0;

    for (const ent of map.values()) {
      if (!ent.deletedAt) {
        perStoreCounts[ent.storeName] += 1;
        totalSyncedRecords += 1;
      }
    }

    const media = this.getMediaBackendStatus();
    return {
      userId,
      backend: this.backendName,
      latestSeq: this.seqByUser.get(userId) ?? 0,
      totalSyncedRecords,
      perStoreCounts,
      lastSyncedAt: this.lastSyncedByUser.get(userId) ?? null,
      mediaBackend: media.mediaBackend,
      r2Configured: media.r2Configured,
    };
  }

  async pullChanges(
    userId: string,
    sinceSeq: number,
    limit: number,
  ): Promise<SyncPullResult> {
    const map = this.getUserMap(userId);
    const safeSince = Math.max(0, Math.floor(sinceSeq));
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const matching = Array.from(map.values())
      .filter((e) => e.serverSeq > safeSince)
      .sort((a, b) => a.serverSeq - b.serverSeq);

    const hasMore = matching.length > safeLimit;
    const changes: SyncEntityChange[] = matching
      .slice(0, safeLimit)
      .map((e) => ({
        storeName: e.storeName,
        recordId: e.recordId,
        payload: e.deletedAt ? null : structuredClone(e.payloadJson),
        payloadHash: e.payloadHash,
        serverVersion: e.serverVersion,
        serverSeq: e.serverSeq,
        originDeviceId: e.originDeviceId,
        clientUpdatedAt: e.clientUpdatedAt,
        deletedAt: e.deletedAt,
        updatedAt: e.updatedAt,
      }));

    return {
      changes,
      latestSeq: this.seqByUser.get(userId) ?? 0,
      hasMore,
    };
  }

  async pushBatch(
    userId: string,
    deviceId: string | null,
    operations: SyncPushOperation[],
  ): Promise<SyncPushResult> {
    assertSyncPayloadHashes(operations);
    const map = this.getUserMap(userId);
    const ordered = sortOperationsTopologically(operations);
    let currentSeq = this.seqByUser.get(userId) ?? 0;

    const accepted: SyncAcceptedItem[] = [];
    const conflicts: SyncConflictItem[] = [];
    const nowIso = new Date().toISOString();

    for (const op of ordered) {
      const key = this.entityKey(op.storeName, op.recordId);
      const existing = map.get(key);
      const expectedVersion = op.expectedBaseVersion ?? 0;

      if (!existing) {
        currentSeq += 1;
        const deletedAt = op.operation === "delete" ? nowIso : null;
        const payloadJson =
          op.operation === "delete" ? {} : structuredClone(op.payload || {});
        const payloadHash =
          op.operation === "delete"
            ? op.payloadHash || "deleted"
            : op.payloadHash || stableJsonHash(op.storeName, payloadJson);

        map.set(key, {
          userId,
          storeName: op.storeName,
          recordId: op.recordId,
          payloadJson,
          payloadHash,
          serverVersion: 1,
          serverSeq: currentSeq,
          originDeviceId: deviceId,
          clientUpdatedAt: op.clientUpdatedAt ?? null,
          deletedAt,
          updatedAt: nowIso,
        });

        accepted.push({
          storeName: op.storeName,
          recordId: op.recordId,
          operation: op.operation,
          serverVersion: 1,
          serverSeq: currentSeq,
          payloadHash,
          deletedAt,
        });
        continue;
      }

      if (
        op.operation === "upsert" &&
        !existing.deletedAt &&
        existing.payloadHash === op.payloadHash
      ) {
        accepted.push({
          storeName: op.storeName,
          recordId: op.recordId,
          operation: "upsert",
          serverVersion: existing.serverVersion,
          serverSeq: existing.serverSeq,
          payloadHash: existing.payloadHash,
          deletedAt: null,
          deduplicated: true,
        });
        continue;
      }

      if (op.operation === "delete" && existing.deletedAt !== null) {
        accepted.push({
          storeName: op.storeName,
          recordId: op.recordId,
          operation: "delete",
          serverVersion: existing.serverVersion,
          serverSeq: existing.serverSeq,
          payloadHash: existing.payloadHash,
          deletedAt: existing.deletedAt,
          deduplicated: true,
        });
        continue;
      }

      if (existing.serverVersion !== expectedVersion) {
        conflicts.push({
          storeName: op.storeName,
          recordId: op.recordId,
          conflictType: existing.deletedAt
            ? "remote-deleted"
            : op.operation === "delete"
              ? "delete-vs-edit"
              : "edit-vs-edit",
          baseVersion: op.expectedBaseVersion,
          remoteVersion: existing.serverVersion,
          remoteSeq: existing.serverSeq,
          remotePayload: existing.deletedAt
            ? null
            : structuredClone(existing.payloadJson),
          remotePayloadHash: existing.payloadHash,
          remoteDeletedAt: existing.deletedAt,
          remoteUpdatedAt: existing.clientUpdatedAt || existing.updatedAt,
          remoteDeviceId: existing.originDeviceId,
        });
        continue;
      }

      currentSeq += 1;
      const nextVersion = existing.serverVersion + 1;
      const deletedAt = op.operation === "delete" ? nowIso : null;
      const payloadJson =
        op.operation === "delete" ? {} : structuredClone(op.payload || {});
      const payloadHash =
        op.operation === "delete"
          ? op.payloadHash || "deleted"
          : op.payloadHash || stableJsonHash(op.storeName, payloadJson);

      map.set(key, {
        userId,
        storeName: op.storeName,
        recordId: op.recordId,
        payloadJson,
        payloadHash,
        serverVersion: nextVersion,
        serverSeq: currentSeq,
        originDeviceId: deviceId,
        clientUpdatedAt: op.clientUpdatedAt ?? null,
        deletedAt,
        updatedAt: nowIso,
      });

      accepted.push({
        storeName: op.storeName,
        recordId: op.recordId,
        operation: op.operation,
        serverVersion: nextVersion,
        serverSeq: currentSeq,
        payloadHash,
        deletedAt,
      });
    }

    this.seqByUser.set(userId, currentSeq);
    this.lastSyncedByUser.set(userId, nowIso);
    return { accepted, conflicts, latestSeq: currentSeq };
  }

  async findMediaBySha256(
    userId: string,
    sha256Checksum: string,
    category: "audio-files" | "speaking-recordings",
  ): Promise<StoredMediaMetadata | null> {
    const list = this.mediaByUser.get(userId) ?? [];
    const found = list.find(
      (m) =>
        m.sha256Checksum === sha256Checksum &&
        m.category === category &&
        m.uploadStatus === "uploaded",
    );
    return found ? { ...found } : null;
  }

  async findMediaByKeyOrSha256(
    userId: string,
    params: { objectKey?: string; sha256Checksum?: string },
  ): Promise<StoredMediaMetadata | null> {
    const list = this.mediaByUser.get(userId) ?? [];
    const found = list.find(
      (m) =>
        m.uploadStatus === "uploaded" &&
        ((params.objectKey && m.r2ObjectKey === params.objectKey) ||
          (params.sha256Checksum &&
            m.sha256Checksum === params.sha256Checksum)),
    );
    return found ? { ...found } : null;
  }

  async registerMediaObject(
    input: Omit<StoredMediaMetadata, "id" | "uploadStatus" | "createdAt">,
  ): Promise<StoredMediaMetadata> {
    const list = this.mediaByUser.get(input.userId) ?? [];
    const existing = list.find(
      (m) =>
        m.sha256Checksum === input.sha256Checksum &&
        m.category === input.category &&
        m.uploadStatus === "uploaded",
    );
    if (existing) return { ...existing };

    const item: StoredMediaMetadata = {
      ...input,
      id: `med_${crypto.randomUUID()}`,
      uploadStatus: "uploaded",
      createdAt: new Date().toISOString(),
    };
    list.push(item);
    this.mediaByUser.set(input.userId, list);
    return { ...item };
  }

  async recordMediaReconciliation(input: Omit<MediaReconciliationRecord, 'id' | 'createdAt'>): Promise<void> {
    this.mediaReconciliation.push({ ...input, id: `rec_${crypto.randomUUID()}`, createdAt: new Date().toISOString() });
  }

  async checkSyncIntegrity(
    userId: string,
    mediaManager?: SyncMediaBlobManager,
  ): Promise<ServerSyncIntegritySummary> {
    const perStoreCounts = emptyStoreCounts();
    const map = this.getUserMap(userId);
    const rows = Array.from(map.values()).map((ent) => ({
      storeName: ent.storeName,
      recordId: ent.recordId,
      payloadJson: ent.payloadJson,
      payloadHash: ent.payloadHash,
      serverVersion: ent.serverVersion,
      serverSeq: ent.serverSeq,
      deletedAt: ent.deletedAt,
    }));
    const mediaList = (this.mediaByUser.get(userId) ?? []).filter(
      (m) => m.uploadStatus === "uploaded",
    );

    return evaluateServerSyncIntegrity({
      userId,
      backend: this.backendName,
      perStoreCounts,
      rows,
      mediaList,
      mediaManager,
    });
  }

  async inspectMigrationState(
    userId: string,
    mediaManager?: SyncMediaBlobManager,
  ): Promise<ServerMigrationInspectDigest> {
    const map = this.getUserMap(userId);
    const activeEntities = Array.from(map.values())
      .filter((ent) => ent.deletedAt === null)
      .sort((a, b) => a.serverSeq - b.serverSeq)
      .map((ent) => ({
        storeName: ent.storeName,
        recordId: ent.recordId,
        payload: structuredClone(ent.payloadJson),
        payloadHash: ent.payloadHash,
        serverVersion: ent.serverVersion,
        serverSeq: ent.serverSeq,
        updatedAt: ent.updatedAt,
        clientUpdatedAt: ent.clientUpdatedAt,
      }));

    const mediaList = (this.mediaByUser.get(userId) ?? []).filter(
      (m) => m.uploadStatus === "uploaded",
    );
    const mediaObjects = await Promise.all(
      mediaList.map(async (meta) => {
        const existsInStorage = mediaManager
          ? (await mediaManager.headMediaObject(meta)).exists
          : true;
        return {
          id: meta.id,
          userId: meta.userId,
          category: meta.category,
          sha256Checksum: meta.sha256Checksum,
          r2ObjectKey: meta.r2ObjectKey,
          sizeBytes: meta.sizeBytes,
          mimeType: meta.mimeType,
          uploadStatus: meta.uploadStatus,
          existsInStorage,
        };
      }),
    );

    const mediaStatus = this.getMediaBackendStatus();
    return {
      userId,
      backend: this.backendName,
      mediaBackend: mediaStatus.mediaBackend,
      latestSeq: this.seqByUser.get(userId) ?? 0,
      entities: activeEntities,
      mediaObjects,
      inspectedAt: new Date().toISOString(),
    };
  }
}

/**
 * Coordinates authenticated binary media uploads/downloads for `audioFiles` and
 * `speakingRecordings`, preferring Cloudflare R2 when configured and providing
 * a strictly path-confined local temp preview fallback ONLY in non-production preview.
 */
export class SyncMediaBlobManager {
  private readonly r2Storage: R2StorageService;
  private readonly isProduction: boolean;
  private readonly previewBaseDir: string;

  constructor(options: {
    r2Storage: R2StorageService;
    isProduction: boolean;
    mediaTempDir: string;
  }) {
    this.r2Storage = options.r2Storage;
    this.isProduction = options.isProduction;
    this.previewBaseDir = path.resolve(
      options.mediaTempDir,
      "cloud-sync-preview",
    );
  }

  getBackendStatus(): {
    mediaBackend: "cloudflare-r2" | "local-preview" | "unconfigured";
    r2Configured: boolean;
  } {
    if (this.r2Storage.isConfigured()) {
      return { mediaBackend: "cloudflare-r2", r2Configured: true };
    }
    if (!this.isProduction) {
      return { mediaBackend: "local-preview", r2Configured: false };
    }
    return { mediaBackend: "unconfigured", r2Configured: false };
  }

  isAvailable(): boolean {
    return this.r2Storage.isConfigured() || !this.isProduction;
  }

  /** Remove only the exact freshly generated key returned by this upload. */
  async deleteUploadedMediaObject(storageProvider: 'cloudflare-r2' | 'local-preview', objectKey: string): Promise<void> {
    assertSafeObjectKey(objectKey);
    if (storageProvider === 'cloudflare-r2') {
      await this.r2Storage.deleteObject(objectKey);
      return;
    }
    if (this.isProduction) throw new Error('Refusing local-preview cleanup in production.');
    const filePath = this.resolvePreviewFilePath(objectKey);
    try {
      await fs.promises.unlink(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private resolvePreviewFilePath(objectKey: string): string {
    assertSafeObjectKey(objectKey);
    const resolved = path.resolve(this.previewBaseDir, objectKey);
    if (!resolved.startsWith(this.previewBaseDir + path.sep)) {
      throw new Error("Preview media object path escaped storage boundary.");
    }
    return resolved;
  }

  async uploadMediaBuffer(input: {
    userId: string;
    category: "audio-files" | "speaking-recordings";
    recordId: string;
    fileName: string;
    mimeType: string;
    buffer: Buffer;
  }): Promise<{
    storageProvider: "cloudflare-r2" | "local-preview";
    r2Bucket: string | null;
    r2ObjectKey: string;
    sha256Checksum: string;
    etag: string | null;
    sizeBytes: number;
    mimeType: string;
  }> {
    const normalizedMime = validateR2UploadInput({
      category: input.category as R2StorageCategory,
      mimeType: input.mimeType,
      sizeBytes: input.buffer.byteLength,
    });

    const objectKey = buildUniqueR2ObjectKey({
      userId: input.userId,
      category: input.category,
      recordId: input.recordId,
      fileName: input.fileName,
      mimeType: normalizedMime,
    });

    if (this.r2Storage.isConfigured()) {
      const uploaded = await this.r2Storage.uploadObject({
        objectKey,
        category: input.category,
        body: input.buffer,
        mimeType: normalizedMime,
        metadata: {
          userId: input.userId,
          recordId: input.recordId,
        },
      });
      return {
        storageProvider: "cloudflare-r2",
        r2Bucket: uploaded.bucket,
        r2ObjectKey: uploaded.objectKey,
        sha256Checksum: uploaded.sha256Checksum,
        etag: uploaded.etag,
        sizeBytes: uploaded.sizeBytes,
        mimeType: uploaded.mimeType,
      };
    }

    if (this.isProduction) {
      throw new Error("Cloudflare R2 storage is not configured in production.");
    }

    const sha256Checksum = crypto
      .createHash("sha256")
      .update(input.buffer)
      .digest("hex");
    const filePath = this.resolvePreviewFilePath(objectKey);
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, input.buffer);

    return {
      storageProvider: "local-preview",
      r2Bucket: null,
      r2ObjectKey: objectKey,
      sha256Checksum,
      etag: sha256Checksum.slice(0, 32),
      sizeBytes: input.buffer.byteLength,
      mimeType: normalizedMime,
    };
  }

  async downloadMediaBuffer(meta: StoredMediaMetadata): Promise<{
    buffer: Buffer;
    mimeType: string;
    sha256Checksum: string;
  }> {
    if (meta.storageProvider === "cloudflare-r2") {
      const downloaded = await this.r2Storage.downloadObjectBuffer(
        meta.r2ObjectKey,
      );
      const actualHash = crypto
        .createHash("sha256")
        .update(downloaded.buffer)
        .digest("hex");
      if (meta.sha256Checksum && actualHash !== meta.sha256Checksum) {
        throw new Error("Media SHA-256 checksum mismatch after R2 download.");
      }
      return {
        buffer: downloaded.buffer,
        mimeType: downloaded.mimeType || meta.mimeType,
        sha256Checksum: actualHash,
      };
    }

    const filePath = this.resolvePreviewFilePath(meta.r2ObjectKey);
    const buffer = await fs.promises.readFile(filePath);
    const actualHash = crypto.createHash("sha256").update(buffer).digest("hex");
    if (meta.sha256Checksum && actualHash !== meta.sha256Checksum) {
      throw new Error("Media SHA-256 checksum mismatch after preview read.");
    }
    return {
      buffer,
      mimeType: meta.mimeType,
      sha256Checksum: actualHash,
    };
  }

  async headMediaObject(meta: StoredMediaMetadata): Promise<{
    exists: boolean;
    sizeBytes: number | null;
    error?: string;
  }> {
    try {
      if (meta.storageProvider === "cloudflare-r2") {
        const head = await this.r2Storage.headObject(meta.r2ObjectKey);
        return { exists: head.exists, sizeBytes: head.sizeBytes };
      }
      const filePath = this.resolvePreviewFilePath(meta.r2ObjectKey);
      const stat = await fs.promises.stat(filePath);
      return { exists: stat.isFile() && stat.size > 0, sizeBytes: stat.size };
    } catch (err) {
      return {
        exists: false,
        sizeBytes: null,
        error: err instanceof Error ? err.message : "Media object check failed",
      };
    }
  }
}

async function evaluateServerSyncIntegrity(params: {
  userId: string;
  backend: "postgresql" | "memory-preview";
  perStoreCounts: Record<SyncStoreName, number>;
  rows: Array<{
    storeName: SyncStoreName;
    recordId: string;
    payloadJson: Record<string, unknown> | null;
    payloadHash: string;
    serverVersion: number;
    serverSeq: number;
    deletedAt: string | null;
  }>;
  mediaList: StoredMediaMetadata[];
  mediaManager?: SyncMediaBlobManager;
}): Promise<ServerSyncIntegritySummary> {
  const { userId, backend, perStoreCounts, rows, mediaList, mediaManager } =
    params;
  let totalActiveEntities = 0;
  let totalDeletedEntities = 0;
  let latestSeq = 0;
  let checksumValidCount = 0;
  let invalidChecksumCount = 0;
  const invalidChecksumRecords: Array<{
    storeName: SyncStoreName;
    recordId: string;
  }> = [];
  let duplicateSeqCount = 0;
  const seenSeq = new Set<number>();

  const activeMaterials = new Set<string>();
  const activeTranscripts = new Set<string>();
  const transcriptMaterialMap = new Map<string, string[]>();
  const warnings: string[] = [];
  const errors: string[] = [];
  const orphanReferences: string[] = [];
  const duplicateTranscriptMaterials: string[] = [];
  const missingMediaRecords: string[] = [];

  for (const row of rows) {
    if (!isValidSyncStoreName(row.storeName)) continue;
    if (row.serverSeq > latestSeq) latestSeq = row.serverSeq;
    if (row.serverSeq <= 0 || seenSeq.has(row.serverSeq)) {
      duplicateSeqCount += 1;
    } else {
      seenSeq.add(row.serverSeq);
    }

    if (row.deletedAt !== null) {
      totalDeletedEntities += 1;
      continue;
    }

    totalActiveEntities += 1;
    perStoreCounts[row.storeName] += 1;

    if (
      row.payloadJson !== null &&
      row.serverVersion >= 1 &&
      isSyncPayloadHashValid(
        row.storeName,
        row.payloadJson,
        row.payloadHash || "",
      )
    ) {
      checksumValidCount += 1;
    } else {
      invalidChecksumCount += 1;
      invalidChecksumRecords.push({
        storeName: row.storeName,
        recordId: row.recordId,
      });
    }

    if (row.storeName === "learningMaterials") {
      activeMaterials.add(row.recordId);
    } else if (row.storeName === "transcripts") {
      activeTranscripts.add(row.recordId);
      const matId =
        row.payloadJson && typeof row.payloadJson.materialId === "string"
          ? row.payloadJson.materialId
          : "";
      if (matId) {
        const list = transcriptMaterialMap.get(matId) ?? [];
        list.push(row.recordId);
        transcriptMaterialMap.set(matId, list);
      }
    }
  }

  for (const [matId, ids] of transcriptMaterialMap.entries()) {
    if (ids.length > 1) {
      duplicateTranscriptMaterials.push(
        `material:${matId} -> ${ids.join(",")}`,
      );
    }
  }

  const mediaByKey = new Map<string, StoredMediaMetadata>();
  const mediaBySha = new Map<string, StoredMediaMetadata>();
  for (const m of mediaList) {
    if (m.userId !== userId) continue;
    mediaByKey.set(m.r2ObjectKey, m);
    mediaBySha.set(`${m.category}::${m.sha256Checksum}`, m);
  }

  let verifiedMediaObjects = 0;
  for (const row of rows) {
    if (row.deletedAt !== null) continue;
    const p = row.payloadJson || {};

    if (row.storeName === "transcripts") {
      const matId = typeof p.materialId === "string" ? p.materialId : "";
      const isSample = Boolean(p.isSample);
      if (matId && !isSample && !activeMaterials.has(matId)) {
        orphanReferences.push(
          `transcript:${row.recordId} -> missing material:${matId}`,
        );
      }
    } else if (row.storeName === "transcriptSentences") {
      const tId = typeof p.transcriptId === "string" ? p.transcriptId : "";
      if (tId && !activeTranscripts.has(tId)) {
        orphanReferences.push(
          `transcriptSentence:${row.recordId} -> missing transcript:${tId}`,
        );
      }
    } else if (row.storeName === "audioFiles") {
      const matId = typeof p.materialId === "string" ? p.materialId : "";
      if (matId && !activeMaterials.has(matId)) {
        orphanReferences.push(
          `audioFile:${row.recordId} -> missing material:${matId}`,
        );
      }
    }

    if (
      row.storeName === "audioFiles" ||
      row.storeName === "speakingRecordings"
    ) {
      const category =
        row.storeName === "audioFiles" ? "audio-files" : "speaking-recordings";
      const sha =
        typeof p.sha256Checksum === "string"
          ? p.sha256Checksum.toLowerCase()
          : "";
      const objectKey = typeof p.r2ObjectKey === "string" ? p.r2ObjectKey : "";
      const sizeBytes = Number(p.sizeBytes || 0);
      if (sizeBytes > 0 || sha || objectKey) {
        const meta =
          (objectKey ? mediaByKey.get(objectKey) : undefined) ||
          (sha ? mediaBySha.get(`${category}::${sha}`) : undefined);
        if (!meta) {
          missingMediaRecords.push(
            `${row.storeName}:${row.recordId} (metadata missing)`,
          );
        } else if (mediaManager) {
          const head = await mediaManager.headMediaObject(meta);
          if (head.exists) {
            verifiedMediaObjects += 1;
          } else {
            missingMediaRecords.push(
              `${row.storeName}:${row.recordId} (${head.error || "binary missing in storage"})`,
            );
          }
        } else {
          verifiedMediaObjects += 1;
        }
      }
    }
  }

  if (invalidChecksumCount > 0) {
    errors.push(
      `${invalidChecksumCount} active cloud record(s) failed payload SHA-256 verification.`,
    );
  }
  if (duplicateSeqCount > 0) {
    errors.push(
      `${duplicateSeqCount} cloud record(s) have duplicate or non-positive server_seq.`,
    );
  }
  if (duplicateTranscriptMaterials.length > 0) {
    warnings.push(
      `${duplicateTranscriptMaterials.length} material(s) reference multiple active transcripts.`,
    );
  }
  if (orphanReferences.length > 0) {
    warnings.push(
      `${orphanReferences.length} cloud entity reference(s) point to missing parents.`,
    );
  }
  if (missingMediaRecords.length > 0) {
    errors.push(
      `${missingMediaRecords.length} cloud media binary reference(s) failed verification.`,
    );
  }

  return {
    userId,
    backend,
    latestSeq,
    totalActiveEntities,
    totalDeletedEntities,
    perStoreCounts,
    checksumValidCount,
    invalidChecksumCount,
    invalidChecksumRecords,
    duplicateSeqCount,
    orphanReferences,
    duplicateTranscriptMaterials,
    missingMediaRecords,
    verifiedMediaObjects,
    warnings,
    errors,
    checkedAt: new Date().toISOString(),
  };
}
