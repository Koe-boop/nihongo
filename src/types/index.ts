export type NavTab =
  | "home"
  | "listening"
  | "practice"
  | "vocabulary"
  | "kaiwa"
  | "subtitles"
  | "settings"
  | "account";
export type PracticeMode = "speaking" | "shadowing";

export type AuthMode = "login" | "register";
export type AuthStorageBackend = "postgresql" | "memory-preview";

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuthSession {
  id: string;
  userId: string;
  deviceId: string | null;
  deviceName: string;
  platform: string;
  expiresAt: string;
  lastActiveAt: string;
  createdAt: string;
}

export interface UserCloudOverview {
  userId: string;
  storageBackend: AuthStorageBackend;
  counts: {
    learningMaterials: number;
    vocabulary: number;
    audioFiles: number;
    speakingRecordings: number;
    activeSessions: number;
  };
}

export type JapaneseLevel =
  | "Beginner"
  | "JLPT N5"
  | "JLPT N4"
  | "JLPT N3"
  | "JLPT N2"
  | "JLPT N1";
export type JLPTLevel = "N5" | "N4" | "N3" | "N2" | "N1";
export type ThemeMode = "light" | "dark";
export type MaterialSourceType =
  | "audio-file"
  | "video-file"
  | "youtube"
  | "tiktok"
  | "sample";

export type TranscriptProcessingStage =
  | "idle"
  | "initializing"
  | "loading_video"
  | "validating"
  | "connecting"
  | "analyzing"
  | "importing_video"
  | "extracting_audio"
  | "processing_audio"
  | "splitting_audio"
  | "transcribing_japanese"
  | "translating_burmese"
  | "merging_transcript"
  | "synchronizing_timestamps"
  | "saving_transcript"
  | "saving_material"
  | "uploading"
  | "extracting"
  | "transcribing"
  | "romanizing"
  | "translating"
  | "saving"
  | "synchronizing"
  | "completed"
  | "cancelled"
  | "failed";

export type ChunkJobStatus = "pending" | "processing" | "completed" | "failed";

export interface ChunkStatusSummary {
  index: number;
  startOffset: number;
  endOffset: number;
  status: ChunkJobStatus;
  error?: string;
  sentenceCount?: number;
}

export interface ChunkProgressStats {
  current: number;
  total: number;
  completed: number;
  failed: number;
}

export type ShadowingPracticeMode =
  | "listen-first"
  | "listen-repeat"
  | "record-compare"
  | "sentence-loop"
  | "full-shadowing";

export interface DailyGoals {
  listeningMinutes: number;
  speakingCount: number;
  shadowingCount: number;
  vocabularyCount: number;
}

export interface DisplayLayers {
  showJapanese: boolean;
  showHiragana: boolean;
  showRomaji: boolean;
  showBurmese: boolean;
}

export interface UserSettings {
  id: "default";
  learnerName: string;
  japaneseLevel: JapaneseLevel;
  preferredTranslationLanguage: "Burmese" | "English" | "Burmese & English";
  theme: ThemeMode;
  defaultPlaybackSpeed: number;
  autoAdvanceTranscript: boolean;
  microphoneInputGainHint: "standard" | "boosted";
  displayLayers: DisplayLayers;
  dailyGoals: DailyGoals;
  updatedAt: string;
}

export interface LearningMaterial {
  id: string;
  title: string;
  sourceType: MaterialSourceType;
  sourceLabel: string;
  sourceUrl?: string;
  embedUrl?: string;
  videoId?: string;
  videoTitle?: string;
  audioFileId?: string;
  serverMediaKey?: string;
  transcriptionJobId?: string;
  transcriptId?: string;
  transcriptStatus?: TranscriptProcessingStage;
  transcriptStatusMessage?: string;
  transcriptError?: string;
  processingPercent?: number;
  processingLogs?: string[];
  chunkProgress?: ChunkProgressStats;
  chunks?: ChunkStatusSummary[];
  storageWarning?: string;
  fileName?: string;
  fileSizeBytes?: number;
  durationSeconds: number;
  level: JLPTLevel;
  isSample: boolean;
  lastPlayedPosition: number;
  lastPracticedAt?: string;
  createdAt: string;
  lastAccessedAt: string;
}

export interface AudioFileRecord {
  id: string;
  materialId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  durationSeconds: number;
  blob: Blob;
  createdAt: string;
}

export interface TranscriptSentence {
  id: string;
  sentenceId: string;
  transcriptId: string;
  index: number;
  startTime: number | null;
  endTime: number | null;
  timestampsAvailable?: boolean;
  japanese: string;
  hiragana: string;
  romaji: string;
  burmese: string;
  english?: string;
  confidence?: number;
}

export interface Transcript {
  id: string;
  materialId: string;
  videoId?: string;
  language: "ja" | "en" | "my" | "mixed";
  sourceTransferId?: string;
  timestampsAvailable?: boolean;
  isSample: boolean;
  sentences: TranscriptSentence[];
  createdAt: string;
  expiresAt?: string;
}

export interface VocabularyEntry {
  id: string;
  word: string;
  hiragana: string;
  kanji: string;
  romaji: string;
  burmeseMeaning: string;
  englishMeaning?: string;
  exampleSentence: string;
  exampleTranslation: string;
  jlptLevel: JLPTLevel;
  tags: string[];
  sourceMaterialId?: string;
  sourceMaterialTitle?: string;
  sourceSentenceId?: string;
  learned: boolean;
  reviewCount: number;
  nextReviewDate?: string;
  isSample: boolean;
  dateAdded: string;
}

export interface PracticeSession {
  id: string;
  type: "listening" | "speaking" | "shadowing" | "vocabulary";
  materialId?: string;
  durationSeconds: number;
  itemsCompleted: number;
  notes?: string;
  date: string; // YYYY-MM-DD
  createdAt: string;
}

export interface ShadowingSession {
  id: string;
  materialId: string;
  practiceMode: ShadowingPracticeMode;
  sentencesPracticed: number;
  durationSeconds: number;
  lastSentenceIndex: number;
  createdAt: string;
}

export interface SpeakingRecording {
  id: string;
  sentenceId?: string;
  materialId?: string;
  targetJapanese: string;
  recognizedTranscript?: string;
  durationSeconds: number;
  mimeType: string;
  blob: Blob;
  mode: "speaking" | "shadowing";
  createdAt: string;
}

export interface LearningProgress {
  id: "default";
  totalListeningSeconds: number;
  speakingPracticeCount: number;
  shadowingPracticeCount: number;
  vocabularyLearnedCount: number;
  streakDays: number;
  lastActiveDate: string;
  todayDate: string;
  todayListeningSeconds: number;
  todaySpeakingCount: number;
  todayShadowingCount: number;
  todayVocabularyCount: number;
}

export type KaiwaMode =
  | "Free Conversation"
  | "Daily Life"
  | "Convenience Store"
  | "Restaurant"
  | "Job Interview"
  | "Workplace"
  | "Travel"
  | "Shopping";

export type KaiwaLevel =
  | "Beginner"
  | "Intermediate"
  | "Advanced"
  | "JLPT N2"
  | "JLPT N1";

export interface ConversationMessage {
  id: string;
  role: "user" | "assistant" | "system-notice";
  japanese: string;
  hiragana?: string;
  romaji?: string;
  burmese?: string;
  grammarNote?: string;
  naturalSuggestion?: string;
  hasVoiceMemo?: boolean;
  isSample?: boolean;
  createdAt: string;
}

export interface ConversationHistorySession {
  id: string;
  mode: KaiwaMode;
  level: KaiwaLevel;
  messages: ConversationMessage[];
  updatedAt: string;
}

export interface ToastMessage {
  id: string;
  type: "success" | "info" | "warning" | "error";
  title: string;
  description?: string;
}

export interface SubtitleEncodingInfo {
  encoding: string;
  hasBom: boolean;
  warning?: string;
}

export interface RawSubtitleCue {
  id: string;
  index: number;
  startTime: number;
  endTime: number;
  text: string;
}

export type SubtitleAlignmentStatus =
  | "matched"
  | "unmatched-jp"
  | "unmatched-mm"
  | "manual";

export interface SubtitleTokenReading {
  surface: string;
  hiragana: string;
  pos: string;
  isKanji: boolean;
}

export interface SubtitleSegment {
  id: string;
  index: number;
  startTime: number;
  endTime: number;
  japanese: string;
  hiragana: string;
  burmese: string;
  alignmentStatus: SubtitleAlignmentStatus;
  matchedBurmeseCueIds?: string[];
  tokens?: SubtitleTokenReading[];
}

export interface UnmatchedSubtitleCue {
  id: string;
  source: "japanese" | "burmese";
  startTime: number;
  endTime: number;
  text: string;
}

export interface SubtitleDisplaySettings {
  showJapanese: boolean;
  showHiragana: boolean;
  showBurmese: boolean;
  fontSizePx: number;
  japaneseColor: string;
  hiraganaColor: string;
  burmeseColor: string;
  backgroundOpacity: number;
  position: "bottom" | "middle" | "top";
  lineSpacing: number;
}

export type SubtitleExportFormat =
  | "japanese.srt"
  | "hiragana.srt"
  | "burmese.srt"
  | "bilingual.srt"
  | "trilingual.srt"
  | "japanese-burmese.vtt"
  | "japanese-hiragana-burmese.vtt";

export interface SubtitleProject {
  id: string;
  title: string;
  videoSourceType: "none" | "youtube" | "local";
  youtubeUrl?: string;
  youtubeVideoId?: string;
  localVideoName?: string;
  segments: SubtitleSegment[];
  unmatchedBurmese: UnmatchedSubtitleCue[];
  displaySettings: SubtitleDisplaySettings;
  preserveKatakana: boolean;
  phoneticParticles: boolean;
  createdAt: string;
  updatedAt: string;
}

export type SyncStoreName =
  | "userSettings"
  | "learningMaterials"
  | "audioFiles"
  | "transcripts"
  | "transcriptSentences"
  | "vocabulary"
  | "practiceSessions"
  | "shadowingSessions"
  | "speakingRecordings"
  | "learningProgress"
  | "conversationHistory"
  | "subtitleProjects";

export type SyncStatusState =
  | "local-only"
  | "offline"
  | "pending"
  | "syncing"
  | "synced"
  | "conflict"
  | "failed";

export type SyncAutoIntervalMinutes = 0 | 1 | 5 | 15;

export type SyncConflictType =
  | "edit-vs-edit"
  | "remote-deleted"
  | "delete-vs-edit";
export type SyncConflictResolution = "keep-local" | "keep-remote" | "keep-both";

export interface SyncConflictRecord {
  id: string;
  userId: string;
  storeName: SyncStoreName;
  recordId: string;
  conflictType: SyncConflictType;
  baseVersion: number | null;
  remoteVersion: number;
  remoteSeq: number;
  localOperation: "upsert" | "delete";
  localPayload: Record<string, unknown> | null;
  localPayloadHash: string;
  remotePayload: Record<string, unknown> | null;
  remotePayloadHash: string;
  remoteDeletedAt: string | null;
  remoteUpdatedAt: string;
  remoteDeviceId: string | null;
  detectedAt: string;
  summaryLabel: string;
  localPreview: string;
  remotePreview: string;
}

export interface SyncStatusDiagnostics {
  status: SyncStatusState;
  lastSyncedAt: string | null;
  lastSyncedSeq: number;
  pendingChangesCount: number;
  conflictCount: number;
  lastError: string | null;
  retryCount: number;
  nextRetryAt: string | null;
  isOnline: boolean;
  backgroundSyncSupported: boolean;
  backend: "postgresql" | "memory-preview" | null;
  mediaBackend: "cloudflare-r2" | "local-preview" | "unconfigured" | null;
  totalCloudRecords: number;
  autoIntervalMinutes: SyncAutoIntervalMinutes;
}

export type SyncIntegrityStatus = "healthy" | "warnings" | "issues";

export interface SyncIntegrityCheckItem {
  id: string;
  label: string;
  status: "pass" | "warning" | "fail";
  detail: string;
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

export interface SyncIntegrityReport {
  checkedAt: string;
  status: SyncIntegrityStatus;
  localCounts: Record<SyncStoreName, number>;
  cloudCounts: Record<SyncStoreName, number> | null;
  pendingLocalChanges: number;
  unresolvedConflicts: number;
  checks: SyncIntegrityCheckItem[];
  warnings: string[];
  errors: string[];
  serverSummary: ServerSyncIntegritySummary | null;
  nonDestructiveNote: string;
}

export type MigrationStatus =
  | "idle"
  | "assessed"
  | "migrating"
  | "paused"
  | "awaiting-conflicts"
  | "completed"
  | "failed";

export type MigrationStage =
  | "idle"
  | "assessing"
  | "verifying-backup"
  | "planning"
  | "pulling-cloud"
  | "uploading-media"
  | "uploading-records"
  | "resolving-conflicts"
  | "verifying-migration"
  | "paused"
  | "completed"
  | "failed";

export type MigrationConflictChoice =
  | "pending"
  | "keep-local"
  | "keep-cloud"
  | "keep-both";

export interface MigrationBackupReceipt {
  verified: boolean;
  fileName: string;
  fileSizeBytes: number;
  overallChecksum: string;
  totalRecords: number;
  totalBinaryFiles: number;
  createdAt: string;
}

export interface MigrationStoreAssessment {
  storeName: SyncStoreName;
  localCount: number;
  cloudCount: number | null;
  localOnlyCount: number;
  alreadySyncedCount: number;
  cloudOnlyCount: number;
  conflictCount: number;
  defaultSeedCount: number;
  duplicateCount: number;
  missingRefCount: number;
  binaryFilesCount: number;
  binaryBytes: number;
}

export interface MigrationConflictItem {
  id: string;
  storeName: SyncStoreName;
  recordId: string;
  summaryLabel: string;
  localPreview: string;
  remotePreview: string;
  localPayloadHash: string;
  remotePayloadHash: string;
  remoteVersion: number;
  remoteSeq: number;
  remoteUpdatedAt: string;
  choice: MigrationConflictChoice;
}

export interface MigrationAssessment {
  assessedAt: string;
  dbName: "nihongo_studio_db";
  dbVersion: 3;
  isAuthenticated: boolean;
  userId: string | null;
  totalLocalRecords: number;
  totalCloudRecords: number | null;
  totalBinaryFiles: number;
  totalBinaryBytes: number;
  localOnlyTotal: number;
  alreadySyncedTotal: number;
  cloudOnlyTotal: number;
  conflictTotal: number;
  missingReferences: string[];
  duplicateIssues: string[];
  existingTrackedCount: number;
  existingPendingSyncCount: number;
  perStore: MigrationStoreAssessment[];
  conflicts: MigrationConflictItem[];
  warnings: string[];
  readOnlyNote: string;
}

export interface MigrationFailedItem {
  key: string;
  storeName: SyncStoreName;
  recordId: string;
  stage: "media" | "record";
  label: string;
  error: string;
  attempts: number;
  failedAt: string;
}

export interface MigrationProgressState {
  migrationId: string;
  userId: string;
  status: MigrationStatus;
  stage: MigrationStage;
  startedAt: string | null;
  updatedAt: string;
  completedAt: string | null;
  verifiedBackup: MigrationBackupReceipt | null;
  totalRecordsToProcess: number;
  processedRecords: number;
  migratedCount: number;
  skippedCount: number;
  failedCount: number;
  pulledCloudOnlyCount: number;
  mediaTotalCount: number;
  mediaUploadedCount: number;
  mediaDeduplicatedCount: number;
  mediaBytesTotal: number;
  mediaBytesUploaded: number;
  estimatedRemainingSeconds: number | null;
  processedKeys: string[];
  failedItems: MigrationFailedItem[];
  conflictDecisions: Record<
    string,
    Exclude<MigrationConflictChoice, "pending">
  >;
  lastError: string | null;
}

export interface MigrationVerificationStoreRow {
  storeName: SyncStoreName;
  localCount: number;
  cloudCount: number;
  missingInCloud: number;
  cloudOnly: number;
  hashMismatches: number;
}

export interface MigrationVerificationCheck {
  id: string;
  label: string;
  status: "pass" | "warning" | "fail";
  detail: string;
}

export interface MigrationVerificationReport {
  verifiedAt: string;
  verified: boolean;
  userId: string;
  ownerVerified: boolean;
  perStore: MigrationVerificationStoreRow[];
  totalLocalRecords: number;
  totalCloudRecords: number;
  missingInCloudCount: number;
  hashMismatchCount: number;
  mediaExpectedCount: number;
  mediaVerifiedCount: number;
  missingMediaKeys: string[];
  brokenRelationships: string[];
  checks: MigrationVerificationCheck[];
  warnings: string[];
  errors: string[];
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
