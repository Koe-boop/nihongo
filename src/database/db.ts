import {
  AudioFileRecord,
  ConversationHistorySession,
  LearningMaterial,
  LearningProgress,
  PracticeSession,
  ShadowingSession,
  SpeakingRecording,
  SubtitleProject,
  Transcript,
  TranscriptSentence,
  UserSettings,
  VocabularyEntry,
} from "../types";
import {
  createDefaultProgress,
  DEFAULT_USER_SETTINGS,
  SAMPLE_MATERIALS,
  SAMPLE_TRANSCRIPTS,
} from "./seed";
import {
  ALL_STORE_NAMES,
  BackupExportResult,
  BackupInspectionResult,
  BackupProgressEvent,
  BackupStoreName,
  buildFullBackupFromSnapshot,
  computeSafeMergePlan,
  formatSafetyBackupFileName,
  inspectAndValidateBackup,
  RestoreMode,
  RestoreVerificationReport,
  StoreRecordMap,
  verifyRestoredSnapshotIntegrity,
} from "./backupEngine";

const DB_NAME = "nihongo_studio_db";
const DB_VERSION = 4;

export const STORES = {
  USER_SETTINGS: "userSettings",
  LEARNING_MATERIALS: "learningMaterials",
  AUDIO_FILES: "audioFiles",
  TRANSCRIPTS: "transcripts",
  TRANSCRIPT_SENTENCES: "transcriptSentences",
  VOCABULARY: "vocabulary",
  PRACTICE_SESSIONS: "practiceSessions",
  SHADOWING_SESSIONS: "shadowingSessions",
  SPEAKING_RECORDINGS: "speakingRecordings",
  LEARNING_PROGRESS: "learningProgress",
  CONVERSATION_HISTORY: "conversationHistory",
  SUBTITLE_PROJECTS: "subtitleProjects",
} as const;

export interface StorageStats {
  estimatedUsageBytes: number;
  estimatedQuotaBytes: number;
  materialsCount: number;
  audioFilesCount: number;
  audioBytesTotal: number;
  vocabularyCount: number;
  recordingsCount: number;
  recordingsBytesTotal: number;
  sessionsCount: number;
}

export interface LocalDbMutationEvent {
  storeName: BackupStoreName | "all";
  operation: "put" | "delete" | "clear" | "restore";
  timestamp: string;
}

export interface RemoteSyncLocalWrite {
  storeName: BackupStoreName;
  operation: "upsert" | "delete";
  recordId: string;
  record?: Record<string, unknown> | null;
}

const SYNC_APPLY_PRIORITY: Record<BackupStoreName, number> = {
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

class NihongoIndexedDB {
  private dbPromise: Promise<IDBDatabase> | null = null;
  private mutationListeners = new Set<(event: LocalDbMutationEvent) => void>();

  subscribeMutations(
    listener: (event: LocalDbMutationEvent) => void,
  ): () => void {
    this.mutationListeners.add(listener);
    return () => {
      this.mutationListeners.delete(listener);
    };
  }

  private notifyMutation(
    storeName: BackupStoreName | "all",
    operation: LocalDbMutationEvent["operation"],
  ): void {
    const evt: LocalDbMutationEvent = {
      storeName,
      operation,
      timestamp: new Date().toISOString(),
    };
    for (const listener of this.mutationListeners) {
      try {
        listener(evt);
      } catch {
        // Ignore subscriber error
      }
    }
  }

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;

    this.dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB is unavailable in this environment."));
        return;
      }

      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = request.result;
        const tx = request.transaction;
        const oldVersion = event.oldVersion;

        if (!db.objectStoreNames.contains(STORES.USER_SETTINGS)) {
          db.createObjectStore(STORES.USER_SETTINGS, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(STORES.LEARNING_MATERIALS)) {
          const store = db.createObjectStore(STORES.LEARNING_MATERIALS, {
            keyPath: "id",
          });
          store.createIndex("lastAccessedAt", "lastAccessedAt", {
            unique: false,
          });
        }
        if (!db.objectStoreNames.contains(STORES.AUDIO_FILES)) {
          const store = db.createObjectStore(STORES.AUDIO_FILES, {
            keyPath: "id",
          });
          store.createIndex("materialId", "materialId", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORES.TRANSCRIPTS)) {
          const store = db.createObjectStore(STORES.TRANSCRIPTS, {
            keyPath: "id",
          });
          store.createIndex("materialId", "materialId", { unique: true });
          store.createIndex("expiresAt", "expiresAt", { unique: false });
        } else {
          const store = tx?.objectStore(STORES.TRANSCRIPTS);
          if (store && !Array.from(store.indexNames).includes("expiresAt")) {
            store.createIndex("expiresAt", "expiresAt", { unique: false });
          }
        }
        if (!db.objectStoreNames.contains(STORES.TRANSCRIPT_SENTENCES)) {
          const store = db.createObjectStore(STORES.TRANSCRIPT_SENTENCES, {
            keyPath: "id",
          });
          store.createIndex("transcriptId", "transcriptId", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORES.VOCABULARY)) {
          const store = db.createObjectStore(STORES.VOCABULARY, {
            keyPath: "id",
          });
          store.createIndex("jlptLevel", "jlptLevel", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORES.PRACTICE_SESSIONS)) {
          const store = db.createObjectStore(STORES.PRACTICE_SESSIONS, {
            keyPath: "id",
          });
          store.createIndex("date", "date", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORES.SHADOWING_SESSIONS)) {
          const store = db.createObjectStore(STORES.SHADOWING_SESSIONS, {
            keyPath: "id",
          });
          store.createIndex("materialId", "materialId", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORES.SPEAKING_RECORDINGS)) {
          db.createObjectStore(STORES.SPEAKING_RECORDINGS, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(STORES.LEARNING_PROGRESS)) {
          db.createObjectStore(STORES.LEARNING_PROGRESS, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(STORES.CONVERSATION_HISTORY)) {
          db.createObjectStore(STORES.CONVERSATION_HISTORY, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(STORES.SUBTITLE_PROJECTS)) {
          const store = db.createObjectStore(STORES.SUBTITLE_PROJECTS, {
            keyPath: "id",
          });
          store.createIndex("updatedAt", "updatedAt", { unique: false });
        }

        // Non-destructive v1 -> v2 migration:
        // Remove Phase 1 sample-only vocabulary entries while preserving ALL user vocabulary & files.
        if (oldVersion > 0 && oldVersion < 2 && tx) {
          if (db.objectStoreNames.contains(STORES.VOCABULARY)) {
            const vocabStore = tx.objectStore(STORES.VOCABULARY);
            const getAllReq = vocabStore.getAll();
            getAllReq.onsuccess = () => {
              const rows = (getAllReq.result as VocabularyEntry[]) ?? [];
              for (const row of rows) {
                if (row.isSample) {
                  vocabStore.delete(row.id);
                }
              }
            };
          }

          if (db.objectStoreNames.contains(STORES.CONVERSATION_HISTORY)) {
            const kaiwaStore = tx.objectStore(STORES.CONVERSATION_HISTORY);
            kaiwaStore.delete("sample_kaiwa_daily");
          }

          if (db.objectStoreNames.contains(STORES.LEARNING_MATERIALS)) {
            const matStore = tx.objectStore(STORES.LEARNING_MATERIALS);
            const matReq = matStore.getAll();
            matReq.onsuccess = () => {
              const mats = (matReq.result as LearningMaterial[]) ?? [];
              for (const m of mats) {
                if (m.isSample && !m.transcriptStatus) {
                  matStore.put({ ...m, transcriptStatus: "completed" });
                }
              }
            };
          }
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          this.dbPromise = null;
        };
        db.onclose = () => {
          this.dbPromise = null;
        };
        resolve(db);
      };
      request.onblocked = () => {
        this.dbPromise = null;
        reject(
          new Error(
            "Database access is blocked by another open Nihongo Studio tab. Close other tabs and try again.",
          ),
        );
      };
      request.onerror = () => {
        this.dbPromise = null;
        reject(
          request.error ??
            new Error("Failed to open local IndexedDB database."),
        );
      };
    });

    return this.dbPromise;
  }

  private async getAll<T>(storeName: string): Promise<T[]> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const store = tx.objectStore(storeName);
      const req = store.getAll();
      req.onsuccess = () => resolve((req.result as T[]) ?? []);
      req.onerror = () => reject(req.error);
    });
  }

  private async getByKey<T>(
    storeName: string,
    key: IDBValidKey,
  ): Promise<T | undefined> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const store = tx.objectStore(storeName);
      const req = store.get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => reject(req.error);
    });
  }

  private async put<T>(
    storeName: string,
    value: T,
    options?: { silent?: boolean },
  ): Promise<void> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      const store = tx.objectStore(storeName);
      store.put(value);
      tx.oncomplete = () => {
        if (!options?.silent) {
          this.notifyMutation(storeName as BackupStoreName, "put");
        }
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    });
  }

  private async remove(
    storeName: string,
    key: IDBValidKey,
    options?: { silent?: boolean },
  ): Promise<void> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      const store = tx.objectStore(storeName);
      store.delete(key);
      tx.oncomplete = () => {
        if (!options?.silent) {
          this.notifyMutation(storeName as BackupStoreName, "delete");
        }
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    });
  }

  private async clearStore(
    storeName: string,
    options?: { silent?: boolean },
  ): Promise<void> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).clear();
      tx.oncomplete = () => {
        if (!options?.silent) {
          this.notifyMutation(storeName as BackupStoreName, "clear");
        }
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    });
  }

  async ensureSeeded(): Promise<void> {
    const settings = await this.getByKey<UserSettings>(
      STORES.USER_SETTINGS,
      "default",
    );
    if (!settings) {
      await this.put(STORES.USER_SETTINGS, DEFAULT_USER_SETTINGS, {
        silent: true,
      });
    }

    const progress = await this.getByKey<LearningProgress>(
      STORES.LEARNING_PROGRESS,
      "default",
    );
    if (!progress) {
      await this.put(STORES.LEARNING_PROGRESS, createDefaultProgress(), {
        silent: true,
      });
    }

    const existingMaterials = await this.getAll<LearningMaterial>(
      STORES.LEARNING_MATERIALS,
    );
    if (existingMaterials.length === 0) {
      for (const mat of SAMPLE_MATERIALS) {
        await this.put(STORES.LEARNING_MATERIALS, mat, { silent: true });
      }
      for (const tr of SAMPLE_TRANSCRIPTS) {
        await this.put(STORES.TRANSCRIPTS, tr, { silent: true });
        for (const s of tr.sentences) {
          await this.put(STORES.TRANSCRIPT_SENTENCES, s, { silent: true });
        }
      }
    }
    // Vocabulary and ConversationHistory remain intentionally empty for a fresh user.
  }

  // Settings
  async getSettings(): Promise<UserSettings> {
    const found = await this.getByKey<UserSettings>(
      STORES.USER_SETTINGS,
      "default",
    );
    return found ?? DEFAULT_USER_SETTINGS;
  }

  async saveSettings(settings: UserSettings): Promise<void> {
    await this.put(STORES.USER_SETTINGS, {
      ...settings,
      updatedAt: new Date().toISOString(),
    });
  }

  async resetSettingsOnly(): Promise<UserSettings> {
    const fresh = {
      ...DEFAULT_USER_SETTINGS,
      updatedAt: new Date().toISOString(),
    };
    await this.put(STORES.USER_SETTINGS, fresh);
    return fresh;
  }

  // Materials & Audio
  async getMaterials(): Promise<LearningMaterial[]> {
    const items = await this.getAll<LearningMaterial>(
      STORES.LEARNING_MATERIALS,
    );
    return items.sort((a, b) =>
      b.lastAccessedAt.localeCompare(a.lastAccessedAt),
    );
  }

  async findDuplicateMaterial(
    fileName: string,
    fileSizeBytes: number,
  ): Promise<LearningMaterial | undefined> {
    const items = await this.getAll<LearningMaterial>(
      STORES.LEARNING_MATERIALS,
    );
    return items.find(
      (m) =>
        !m.isSample &&
        m.fileName === fileName &&
        m.fileSizeBytes === fileSizeBytes,
    );
  }

  async saveMaterial(material: LearningMaterial): Promise<void> {
    await this.put(STORES.LEARNING_MATERIALS, material);
  }

  async deleteMaterial(
    materialId: string,
  ): Promise<{ serverMediaKey?: string }> {
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(
        [
          STORES.LEARNING_MATERIALS,
          STORES.AUDIO_FILES,
          STORES.TRANSCRIPTS,
          STORES.TRANSCRIPT_SENTENCES,
        ],
        "readwrite",
      );
      let settled = false;
      let hasFailure = false;
      let failure: unknown;
      let serverMediaKey: string | undefined;
      const changedStores = new Map<BackupStoreName, "put" | "delete">();

      const rejectOnce = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const abortTransaction = (error: unknown) => {
        if (!hasFailure) {
          hasFailure = true;
          failure = error;
        }
        try {
          tx.abort();
        } catch {
          // If abort is no longer possible, avoid leaving the returned promise pending.
          rejectOnce(failure);
        }
      };

      tx.oncomplete = () => {
        if (settled) return;
        settled = true;
        for (const [storeName, operation] of changedStores) {
          this.notifyMutation(storeName, operation);
        }
        resolve({ serverMediaKey });
      };
      tx.onerror = () =>
        abortTransaction(
          tx.error ?? new Error("Failed deleting learning material in IndexedDB."),
        );
      tx.onabort = () =>
        rejectOnce(
          failure ??
            tx.error ??
            new Error("Learning material deletion transaction aborted."),
        );

      try {
        const materialStore = tx.objectStore(STORES.LEARNING_MATERIALS);
        const audioStore = tx.objectStore(STORES.AUDIO_FILES);
        const transcriptStore = tx.objectStore(STORES.TRANSCRIPTS);
        const sentenceStore = tx.objectStore(STORES.TRANSCRIPT_SENTENCES);

        const queueDelete = (
          store: IDBObjectStore,
          storeName: BackupStoreName,
          key: IDBValidKey,
        ): boolean => {
          try {
            const request = store.delete(key);
            changedStores.set(storeName, "delete");
            request.onerror = () =>
              abortTransaction(
                request.error ?? new Error(`Failed deleting ${storeName} record.`),
              );
            return true;
          } catch (error) {
            abortTransaction(error);
            return false;
          }
        };

        const queueTranscriptCleanup = (transcripts: Transcript[]) => {
          for (const transcript of transcripts) {
            const sentenceRequest = sentenceStore
              .index("transcriptId")
              .getAll(transcript.id);
            sentenceRequest.onerror = () =>
              abortTransaction(
                sentenceRequest.error ??
                  new Error("Failed reading transcript sentences for deletion."),
              );
            sentenceRequest.onsuccess = () => {
              try {
                const sentences =
                  (sentenceRequest.result as TranscriptSentence[]) ?? [];
                for (const sentence of sentences) {
                  if (
                    !queueDelete(
                      sentenceStore,
                      STORES.TRANSCRIPT_SENTENCES,
                      sentence.id,
                    )
                  ) {
                    return;
                  }
                }
                queueDelete(
                  transcriptStore,
                  STORES.TRANSCRIPTS,
                  transcript.id,
                );
              } catch (error) {
                abortTransaction(error);
              }
            };
          }
        };

        let materials: LearningMaterial[] | undefined;
        let transcripts: Transcript[] | undefined;
        let cleanupStarted = false;
        const startCleanupWhenReady = () => {
          if (!materials || !transcripts || cleanupStarted) return;
          cleanupStarted = true;

          const material = materials.find((row) => row.id === materialId);
          serverMediaKey = material?.serverMediaKey;
          queueTranscriptCleanup(transcripts);

          const queueMaterialDelete = () => {
            if (material) {
              queueDelete(materialStore, STORES.LEARNING_MATERIALS, materialId);
            }
          };

          const audioFileId = material?.audioFileId;
          if (!material || !audioFileId) {
            queueMaterialDelete();
            return;
          }

          const audioRequest = audioStore.get(audioFileId);
          audioRequest.onerror = () =>
            abortTransaction(
              audioRequest.error ?? new Error("Failed reading material audio record."),
            );
          audioRequest.onsuccess = () => {
            try {
              const audioRecord = audioRequest.result as
                | AudioFileRecord
                | undefined;
              const otherReferences = materials!.filter(
                (row) =>
                  row.id !== materialId &&
                  row.audioFileId === audioFileId,
              );

              if (audioRecord && otherReferences.length > 0) {
                // Keep shared audio and move its owning relationship to a surviving
                // material when the deleted material was the recorded owner.
                if (audioRecord.materialId === materialId) {
                  const audioPutRequest = audioStore.put({
                    ...audioRecord,
                    materialId: otherReferences[0].id,
                  });
                  changedStores.set(STORES.AUDIO_FILES, "put");
                  audioPutRequest.onerror = () =>
                    abortTransaction(
                      audioPutRequest.error ??
                        new Error("Failed preserving shared audio record."),
                    );
                }
              } else if (audioRecord?.materialId === materialId) {
                if (
                  !queueDelete(
                    audioStore,
                    STORES.AUDIO_FILES,
                    audioFileId,
                  )
                ) {
                  return;
                }
              }

              queueMaterialDelete();
            } catch (error) {
              abortTransaction(error);
            }
          };
        };

        const materialsRequest = materialStore.getAll();
        materialsRequest.onerror = () =>
          abortTransaction(
            materialsRequest.error ??
              new Error("Failed reading materials for deletion."),
          );
        materialsRequest.onsuccess = () => {
          materials = (materialsRequest.result as LearningMaterial[]) ?? [];
          startCleanupWhenReady();
        };

        const transcriptsRequest = transcriptStore
          .index("materialId")
          .getAll(materialId);
        transcriptsRequest.onerror = () =>
          abortTransaction(
            transcriptsRequest.error ??
              new Error("Failed reading transcripts for deletion."),
          );
        transcriptsRequest.onsuccess = () => {
          transcripts = (transcriptsRequest.result as Transcript[]) ?? [];
          startCleanupWhenReady();
        };
      } catch (error) {
        abortTransaction(error);
      }
    });
  }

  async checkBrowserStorageHeadroom(neededBytes: number): Promise<{
    canStore: boolean;
    availableBytes: number | null;
    quotaBytes: number | null;
  }> {
    if (typeof navigator === "undefined" || !navigator.storage?.estimate) {
      return { canStore: true, availableBytes: null, quotaBytes: null };
    }
    try {
      const est = await navigator.storage.estimate();
      const quota = typeof est.quota === "number" ? est.quota : null;
      const usage = typeof est.usage === "number" ? est.usage : 0;
      if (quota === null) {
        return { canStore: true, availableBytes: null, quotaBytes: null };
      }
      const availableBytes = Math.max(0, quota - usage);
      const canStore = availableBytes >= neededBytes * 1.15;
      return { canStore, availableBytes, quotaBytes: quota };
    } catch {
      return { canStore: true, availableBytes: null, quotaBytes: null };
    }
  }

  async saveAudioFile(record: AudioFileRecord): Promise<void> {
    await this.put(STORES.AUDIO_FILES, record);
  }

  async getAudioFile(
    audioFileId: string,
  ): Promise<AudioFileRecord | undefined> {
    return this.getByKey<AudioFileRecord>(STORES.AUDIO_FILES, audioFileId);
  }

  // Transcripts
  async getTranscripts(): Promise<Transcript[]> {
    const transcripts = await this.getAll<Transcript>(STORES.TRANSCRIPTS);
    const now = Date.now();
    const expired = transcripts.filter(
      (transcript) =>
        typeof transcript.expiresAt === "string" &&
        Date.parse(transcript.expiresAt) <= now,
    );
    if (expired.length > 0) {
      await this.deleteExpiredTranscripts(expired);
    }
    return transcripts.filter((transcript) => !expired.includes(transcript));
  }

  async getTranscriptSentences(
    transcriptId: string,
  ): Promise<TranscriptSentence[]> {
    const all = await this.getAll<TranscriptSentence>(
      STORES.TRANSCRIPT_SENTENCES,
    );
    return all
      .filter((s) => s.transcriptId === transcriptId)
      .sort((a, b) => a.index - b.index);
  }

  private async deleteExpiredTranscripts(
    transcripts: Transcript[],
  ): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(
        [STORES.TRANSCRIPTS, STORES.TRANSCRIPT_SENTENCES],
        "readwrite",
      );
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);

      const transcriptStore = tx.objectStore(STORES.TRANSCRIPTS);
      const sentenceStore = tx.objectStore(STORES.TRANSCRIPT_SENTENCES);
      for (const transcript of transcripts) {
        transcriptStore.delete(transcript.id);
        const sentenceRequest = sentenceStore
          .index("transcriptId")
          .getAllKeys(transcript.id);
        sentenceRequest.onsuccess = () => {
          for (const key of sentenceRequest.result) sentenceStore.delete(key);
        };
      }
    });
  }

  async saveTranscript(transcript: Transcript): Promise<void> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(
        [STORES.TRANSCRIPTS, STORES.TRANSCRIPT_SENTENCES],
        "readwrite",
      );
      let settled = false;
      let sentenceRecordsChanged = transcript.sentences.length > 0;
      const rejectOnce = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const abortTransaction = (error: unknown) => {
        try {
          tx.abort();
        } catch {
          // The transaction may already have completed or aborted.
        }
        rejectOnce(error);
      };

      tx.oncomplete = () => {
        if (settled) return;
        settled = true;
        this.notifyMutation(STORES.TRANSCRIPTS, "put");
        if (sentenceRecordsChanged) {
          this.notifyMutation(STORES.TRANSCRIPT_SENTENCES, "put");
        }
        resolve();
      };
      tx.onerror = () =>
        abortTransaction(
          tx.error ?? new Error("Failed replacing transcript in IndexedDB."),
        );
      tx.onabort = () =>
        rejectOnce(
          tx.error ?? new Error("Transcript replacement transaction aborted."),
        );

      try {
        const transcriptStore = tx.objectStore(STORES.TRANSCRIPTS);
        const sentenceStore = tx.objectStore(STORES.TRANSCRIPT_SENTENCES);
        const ownerRequest = transcriptStore
          .index("materialId")
          .get(transcript.materialId);

        ownerRequest.onerror = () => abortTransaction(ownerRequest.error);
        ownerRequest.onsuccess = () => {
          const existing = ownerRequest.result as Transcript | undefined;
          const writeReplacement = () => {
            try {
              const transcriptRequest = transcriptStore.put(transcript);
              transcriptRequest.onerror = () =>
                abortTransaction(transcriptRequest.error);

              for (const sentence of transcript.sentences) {
                const sentenceRequest = sentenceStore.put(sentence);
                sentenceRequest.onerror = () =>
                  abortTransaction(sentenceRequest.error);
              }
            } catch (error) {
              abortTransaction(error);
            }
          };

          if (!existing) {
            writeReplacement();
            return;
          }

          const oldSentencesRequest = sentenceStore
            .index("transcriptId")
            .getAll(existing.id);
          oldSentencesRequest.onerror = () =>
            abortTransaction(oldSentencesRequest.error);
          oldSentencesRequest.onsuccess = () => {
            const oldSentences =
              (oldSentencesRequest.result as TranscriptSentence[]) ?? [];
            sentenceRecordsChanged ||= oldSentences.length > 0;
            try {
              for (const oldSentence of oldSentences) {
                const deleteSentenceRequest = sentenceStore.delete(
                  oldSentence.id,
                );
                deleteSentenceRequest.onerror = () =>
                  abortTransaction(deleteSentenceRequest.error);
              }

              if (existing.id !== transcript.id) {
                const deleteTranscriptRequest = transcriptStore.delete(
                  existing.id,
                );
                deleteTranscriptRequest.onerror = () =>
                  abortTransaction(deleteTranscriptRequest.error);
              }

              writeReplacement();
            } catch (error) {
              abortTransaction(error);
            }
          };
        };
      } catch (error) {
        abortTransaction(error);
      }
    });
  }

  // Vocabulary
  async getVocabulary(): Promise<VocabularyEntry[]> {
    const items = await this.getAll<VocabularyEntry>(STORES.VOCABULARY);
    return items.sort((a, b) => b.dateAdded.localeCompare(a.dateAdded));
  }

  async saveVocabularyEntry(entry: VocabularyEntry): Promise<void> {
    await this.put(STORES.VOCABULARY, entry);
  }

  async deleteVocabularyEntry(id: string): Promise<void> {
    await this.remove(STORES.VOCABULARY, id);
  }

  // Practice & Shadowing Sessions
  async getPracticeSessions(): Promise<PracticeSession[]> {
    const sessions = await this.getAll<PracticeSession>(
      STORES.PRACTICE_SESSIONS,
    );
    return sessions.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async savePracticeSession(session: PracticeSession): Promise<void> {
    await this.put(STORES.PRACTICE_SESSIONS, session);
  }

  async getShadowingSessions(): Promise<ShadowingSession[]> {
    const sessions = await this.getAll<ShadowingSession>(
      STORES.SHADOWING_SESSIONS,
    );
    return sessions.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async saveShadowingSession(session: ShadowingSession): Promise<void> {
    await this.put(STORES.SHADOWING_SESSIONS, session);
  }

  async getSpeakingRecordings(): Promise<SpeakingRecording[]> {
    const items = await this.getAll<SpeakingRecording>(
      STORES.SPEAKING_RECORDINGS,
    );
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async saveSpeakingRecording(rec: SpeakingRecording): Promise<void> {
    await this.put(STORES.SPEAKING_RECORDINGS, rec);
  }

  async deleteSpeakingRecording(id: string): Promise<void> {
    await this.remove(STORES.SPEAKING_RECORDINGS, id);
  }

  // Progress
  async getProgress(): Promise<LearningProgress> {
    const found = await this.getByKey<LearningProgress>(
      STORES.LEARNING_PROGRESS,
      "default",
    );
    return found ?? createDefaultProgress();
  }

  async saveProgress(progress: LearningProgress): Promise<void> {
    await this.put(STORES.LEARNING_PROGRESS, progress);
  }

  // Conversation History
  async getConversationSessions(): Promise<ConversationHistorySession[]> {
    const sessions = await this.getAll<ConversationHistorySession>(
      STORES.CONVERSATION_HISTORY,
    );
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async saveConversationSession(
    session: ConversationHistorySession,
  ): Promise<void> {
    await this.put(STORES.CONVERSATION_HISTORY, session);
  }

  async deleteConversationSession(id: string): Promise<void> {
    await this.remove(STORES.CONVERSATION_HISTORY, id);
  }

  // 3-Layer Smart Subtitle Studio Projects
  async getSubtitleProjects(): Promise<SubtitleProject[]> {
    const projects = await this.getAll<SubtitleProject>(
      STORES.SUBTITLE_PROJECTS,
    );
    return projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async saveSubtitleProject(project: SubtitleProject): Promise<void> {
    await this.put(STORES.SUBTITLE_PROJECTS, project);
  }

  async deleteSubtitleProject(id: string): Promise<void> {
    await this.remove(STORES.SUBTITLE_PROJECTS, id);
  }

  // Storage Stats & Management
  async getStorageStats(): Promise<StorageStats> {
    const [materials, audioFiles, vocabulary, recordings, sessions] =
      await Promise.all([
        this.getAll<LearningMaterial>(STORES.LEARNING_MATERIALS),
        this.getAll<AudioFileRecord>(STORES.AUDIO_FILES),
        this.getAll<VocabularyEntry>(STORES.VOCABULARY),
        this.getAll<SpeakingRecording>(STORES.SPEAKING_RECORDINGS),
        this.getAll<PracticeSession>(STORES.PRACTICE_SESSIONS),
      ]);

    const audioBytesTotal = audioFiles.reduce(
      (acc, f) => acc + (f.sizeBytes || 0),
      0,
    );
    const recordingsBytesTotal = recordings.reduce(
      (acc, r) => acc + (r.blob?.size || 0),
      0,
    );

    let estimatedUsageBytes = audioBytesTotal + recordingsBytesTotal;
    let estimatedQuotaBytes = 0;

    if (typeof navigator !== "undefined" && navigator.storage?.estimate) {
      try {
        const est = await navigator.storage.estimate();
        estimatedUsageBytes = est.usage ?? estimatedUsageBytes;
        estimatedQuotaBytes = est.quota ?? 0;
      } catch {
        // Ignore storage estimate permission issues
      }
    }

    return {
      estimatedUsageBytes,
      estimatedQuotaBytes,
      materialsCount: materials.length,
      audioFilesCount: audioFiles.length,
      audioBytesTotal,
      vocabularyCount: vocabulary.length,
      recordingsCount: recordings.length,
      recordingsBytesTotal,
      sessionsCount: sessions.length,
    };
  }

  async exportMetadataBackup(): Promise<string> {
    const [
      settings,
      materials,
      transcripts,
      vocabulary,
      progress,
      sessions,
      shadowingSessions,
      conversations,
      subtitleProjects,
    ] = await Promise.all([
      this.getSettings(),
      this.getMaterials(),
      this.getTranscripts(),
      this.getVocabulary(),
      this.getProgress(),
      this.getPracticeSessions(),
      this.getShadowingSessions(),
      this.getConversationSessions(),
      this.getSubtitleProjects(),
    ]);

    return JSON.stringify(
      {
        app: "Nihongo Studio",
        exportedAt: new Date().toISOString(),
        note: "Binary audio blobs are stored locally in IndexedDB and omitted from JSON text export.",
        settings,
        progress,
        materials,
        transcripts,
        vocabulary,
        sessions,
        shadowingSessions,
        conversations,
        subtitleProjects,
      },
      null,
      2,
    );
  }

  async clearSpeakingRecordings(): Promise<void> {
    await this.clearStore(STORES.SPEAKING_RECORDINGS);
  }

  async resetAllDataAndReseed(): Promise<void> {
    await Promise.all(
      Object.values(STORES).map((store) => this.clearStore(store)),
    );
    await this.ensureSeeded();
  }

  // ---------------------------------------------------------------------------
  // Full Database Backup & Safe Restore (All 12 IndexedDB Object Stores)
  // ---------------------------------------------------------------------------

  async readAllStoresSnapshot(): Promise<StoreRecordMap> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([...ALL_STORE_NAMES], "readonly");
      const snapshot = {} as Record<BackupStoreName, unknown[]>;

      tx.oncomplete = () => resolve(snapshot as unknown as StoreRecordMap);
      tx.onerror = () =>
        reject(
          tx.error ?? new Error("Failed to read IndexedDB stores snapshot."),
        );
      tx.onabort = () =>
        reject(
          tx.error ?? new Error("IndexedDB snapshot read transaction aborted."),
        );

      for (const storeName of ALL_STORE_NAMES) {
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => {
          snapshot[storeName] = (req.result as unknown[]) ?? [];
        };
        req.onerror = () => {
          reject(
            req.error ??
              new Error(`Failed reading object store "${storeName}".`),
          );
        };
      }
    });
  }

  async readRecordsByKey(
    keys: Array<{ storeName: BackupStoreName; recordId: string }>,
  ): Promise<Map<string, Record<string, unknown> | undefined>> {
    if (keys.length === 0) return new Map();
    const db = await this.open();
    const storeNames = [...new Set(keys.map((key) => key.storeName))];
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeNames, "readonly");
      const records = new Map<string, Record<string, unknown> | undefined>();
      tx.oncomplete = () => resolve(records);
      tx.onerror = () =>
        reject(tx.error ?? new Error("Failed to read local sync records."));
      tx.onabort = () =>
        reject(
          tx.error ?? new Error("Local sync record read transaction aborted."),
        );

      for (const key of keys) {
        const request = tx.objectStore(key.storeName).get(key.recordId);
        request.onsuccess = () => {
          records.set(
            `${key.storeName}::${key.recordId}`,
            request.result as Record<string, unknown> | undefined,
          );
        };
        request.onerror = () => {
          reject(
            request.error ?? new Error("Failed to read a local sync record."),
          );
        };
      }
    });
  }

  private async writeSnapshotTransactional(
    mode: "replace" | "merge-insert",
    recordsByStore: StoreRecordMap,
  ): Promise<void> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([...ALL_STORE_NAMES], "readwrite");

      tx.oncomplete = () => resolve();
      tx.onerror = () =>
        reject(tx.error ?? new Error("IndexedDB restore transaction failed."));
      tx.onabort = () =>
        reject(
          tx.error ??
            new Error(
              "IndexedDB restore transaction was aborted and rolled back.",
            ),
        );

      for (const storeName of ALL_STORE_NAMES) {
        const store = tx.objectStore(storeName);
        if (mode === "replace") {
          store.clear();
        }
        const rows = (recordsByStore[storeName] ?? []) as unknown[];
        for (const row of rows) {
          if (mode === "merge-insert") {
            store.add(row);
          } else {
            store.put(row);
          }
        }
      }
    });
  }

  async exportFullBackup(
    onProgress?: (evt: BackupProgressEvent) => void,
  ): Promise<BackupExportResult> {
    onProgress?.({
      phase: "reading_stores",
      percent: 2,
      message: "Reading all 12 IndexedDB object stores...",
      recordsProcessed: 0,
      totalRecords: 0,
      binaryFilesProcessed: 0,
    });
    const snapshot = await this.readAllStoresSnapshot();
    return buildFullBackupFromSnapshot(snapshot, { onProgress });
  }

  async inspectFullBackupFile(
    file: File,
    onProgress?: (evt: BackupProgressEvent) => void,
  ): Promise<BackupInspectionResult> {
    onProgress?.({
      phase: "validating_file",
      percent: 5,
      message: `Reading "${file.name}"...`,
      recordsProcessed: 0,
      totalRecords: 0,
      binaryFilesProcessed: 0,
    });

    if (file.size === 0) {
      return {
        valid: false,
        errors: ["Selected backup file is empty (0 bytes)."],
        warnings: [],
        fileName: file.name,
        fileSizeBytes: 0,
        perStore: [],
      };
    }

    let rawJsonText: string;
    try {
      rawJsonText = await file.text();
    } catch (err) {
      return {
        valid: false,
        errors: [
          `Could not read backup file: ${err instanceof Error ? err.message : "File read error."}`,
        ],
        warnings: [],
        fileName: file.name,
        fileSizeBytes: file.size,
        perStore: [],
      };
    }

    const existingSnapshot = await this.readAllStoresSnapshot();
    return inspectAndValidateBackup(
      rawJsonText,
      { fileName: file.name, fileSizeBytes: file.size },
      existingSnapshot,
      onProgress,
    );
  }

  async restoreFromValidatedBackup(
    inspection: BackupInspectionResult,
    mode: RestoreMode,
    options: {
      onSafetyBackupReady?: (safetyBackup: BackupExportResult) => void;
      onProgress?: (evt: BackupProgressEvent) => void;
    } = {},
  ): Promise<RestoreVerificationReport> {
    if (!inspection.valid || !inspection.reconstructedStores) {
      throw new Error("Cannot restore: backup has not passed validation.");
    }

    const { onSafetyBackupReady, onProgress } = options;
    const incoming = inspection.reconstructedStores;

    if (mode === "safe-merge") {
      onProgress?.({
        phase: "writing_stores",
        percent: 30,
        message: "Checking existing records and planning Safe Merge...",
        recordsProcessed: 0,
        totalRecords: inspection.metadata?.totalRecords ?? 0,
        binaryFilesProcessed: 0,
      });

      const existingSnapshot = await this.readAllStoresSnapshot();
      const plan = computeSafeMergePlan(incoming, existingSnapshot);

      const totalToInsert = ALL_STORE_NAMES.reduce(
        (sum, s) => sum + plan.insertedByStore[s],
        0,
      );

      onProgress?.({
        phase: "writing_stores",
        percent: 65,
        message: `Inserting ${totalToInsert} non-conflicting record(s) atomically...`,
        recordsProcessed: totalToInsert,
        totalRecords: totalToInsert,
        binaryFilesProcessed: inspection.metadata?.totalBinaryFiles ?? 0,
      });

      if (totalToInsert > 0) {
        await this.writeSnapshotTransactional("merge-insert", plan.toInsert);
        this.notifyMutation("all", "restore");
      }

      onProgress?.({
        phase: "verifying_restore",
        percent: 90,
        message:
          "Verifying restored records and binary Blobs across all 12 stores...",
        recordsProcessed: totalToInsert,
        totalRecords: totalToInsert,
        binaryFilesProcessed: inspection.metadata?.totalBinaryFiles ?? 0,
      });

      const actualSnapshot = await this.readAllStoresSnapshot();
      const report = verifyRestoredSnapshotIntegrity({
        actualSnapshot,
        expectedCounts: plan.expectedFinalCounts,
        insertedByStore: plan.insertedByStore,
        skippedByStore: plan.skippedByStore,
        mode: "safe-merge",
      });

      onProgress?.({
        phase: "completed",
        percent: 100,
        message: report.verified
          ? "Safe Merge restore completed and verified."
          : "Safe Merge verification detected discrepancies.",
        recordsProcessed: totalToInsert,
        totalRecords: totalToInsert,
        binaryFilesProcessed:
          report.blobChecks.audioFilesValid +
          report.blobChecks.speakingRecordingsValid,
      });

      return report;
    }

    // FULL REPLACE MODE:
    // 1. Always capture pre-restore snapshot & generate safety backup BEFORE touching IndexedDB.
    onProgress?.({
      phase: "creating_safety_backup",
      percent: 15,
      message:
        "Creating mandatory pre-restore safety backup of existing data...",
      recordsProcessed: 0,
      totalRecords: inspection.metadata?.totalRecords ?? 0,
      binaryFilesProcessed: 0,
    });

    const preRestoreSnapshot = await this.readAllStoresSnapshot();
    const safetyFileName = formatSafetyBackupFileName();
    const safetyBackup = await buildFullBackupFromSnapshot(preRestoreSnapshot, {
      fileName: safetyFileName,
    });
    onSafetyBackupReady?.(safetyBackup);

    const expectedCounts = {} as Record<BackupStoreName, number>;
    const insertedByStore = {} as Record<BackupStoreName, number>;
    const skippedByStore = {} as Record<BackupStoreName, number>;
    for (const storeName of ALL_STORE_NAMES) {
      const count = incoming[storeName].length;
      expectedCounts[storeName] = count;
      insertedByStore[storeName] = count;
      skippedByStore[storeName] = 0;
    }

    const totalIncoming = inspection.metadata?.totalRecords ?? 0;

    onProgress?.({
      phase: "writing_stores",
      percent: 55,
      message: `Replacing all 12 stores with ${totalIncoming} validated record(s)...`,
      recordsProcessed: totalIncoming,
      totalRecords: totalIncoming,
      binaryFilesProcessed: inspection.metadata?.totalBinaryFiles ?? 0,
    });

    try {
      await this.writeSnapshotTransactional("replace", incoming);
    } catch (writeErr) {
      // Attempt explicit rollback to pre-restore snapshot in case of unexpected partial failure
      try {
        await this.writeSnapshotTransactional("replace", preRestoreSnapshot);
      } catch {
        // Ignore secondary rollback error; safety backup was already created & handed to UI
      }
      throw new Error(
        `Full Replace aborted and rolled back to previous state (${safetyFileName} created): ${
          writeErr instanceof Error ? writeErr.message : "Transaction failed."
        }`,
      );
    }

    onProgress?.({
      phase: "verifying_restore",
      percent: 88,
      message:
        "Verifying all 12 stores and reconstructed Blobs after restore...",
      recordsProcessed: totalIncoming,
      totalRecords: totalIncoming,
      binaryFilesProcessed: inspection.metadata?.totalBinaryFiles ?? 0,
    });

    const actualSnapshot = await this.readAllStoresSnapshot();
    const report = verifyRestoredSnapshotIntegrity({
      actualSnapshot,
      expectedCounts,
      insertedByStore,
      skippedByStore,
      mode: "full-replace",
      safetyBackupFileName: safetyFileName,
    });

    if (!report.verified) {
      await this.writeSnapshotTransactional("replace", preRestoreSnapshot);
      throw new Error(
        `Post-restore verification failed (${report.errors.join("; ")}). Rolled back safely to previous database state.`,
      );
    }

    onProgress?.({
      phase: "completed",
      percent: 100,
      message: "Full Replace restore completed and verified.",
      recordsProcessed: totalIncoming,
      totalRecords: totalIncoming,
      binaryFilesProcessed:
        report.blobChecks.audioFilesValid +
        report.blobChecks.speakingRecordingsValid,
    });

    this.notifyMutation("all", "restore");
    return report;
  }

  /**
   * Atomically applies remote Cloud Sync writes without firing user-mutation
   * notifications, preventing infinite auto-sync loops while preserving
   * `nihongo_studio_db` v3 schema and unique indexes.
   */
  async applyRemoteSyncWrites(writes: RemoteSyncLocalWrite[]): Promise<void> {
    await this.applyRemoteSyncWritesConditionally(
      writes,
      new Map(),
      new Map(),
      () => true,
    );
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
    if (writes.length === 0 && expectedHashes.size === 0) return new Map();

    const ordered = [...writes].sort((a, b) => {
      if (a.operation !== b.operation) {
        return a.operation === "delete" ? -1 : 1;
      }
      const pa = SYNC_APPLY_PRIORITY[a.storeName] ?? 99;
      const pb = SYNC_APPLY_PRIORITY[b.storeName] ?? 99;
      return a.operation === "delete" ? pb - pa : pa - pb;
    });

    const writeByKey = new Map<string, RemoteSyncLocalWrite>();
    for (const write of ordered) {
      writeByKey.set(`${write.storeName}::${write.recordId}`, write);
    }
    const orderedKeys = [...writeByKey.keys()];
    for (const key of expectedHashes.keys()) {
      if (!writeByKey.has(key)) orderedKeys.push(key);
    }

    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([...ALL_STORE_NAMES], "readwrite");
      const skipped = new Map<string, Record<string, unknown> | undefined>();
      const abortTransaction = (error: unknown) => {
        try {
          tx.abort();
        } catch {
          // The transaction may already have completed or aborted.
        }
        reject(error);
      };
      tx.oncomplete = () => resolve(skipped);
      tx.onerror = () =>
        abortTransaction(
          tx.error ??
            new Error("Failed applying remote sync updates to IndexedDB."),
        );
      tx.onabort = () =>
        reject(tx.error ?? new Error("Remote sync write transaction aborted."));

      const processAt = (index: number) => {
        if (index >= orderedKeys.length) return;
        const key = orderedKeys[index];
        const write = writeByKey.get(key);
        const separator = key.indexOf("::");
        const storeName = (write?.storeName ??
          key.slice(0, separator)) as BackupStoreName;
        const recordId = write?.recordId ?? key.slice(separator + 2);
        const store = tx.objectStore(storeName);
        const getReq = store.get(recordId);

        getReq.onsuccess = () => {
          const currentRecord = getReq.result as
            | (Record<string, unknown> & { blob?: unknown })
            | undefined;
          if (expectedHashes.has(key)) {
            try {
              const accepted = isUnchanged(
                storeName,
                currentRecord,
                expectedHashes.get(key) ?? null,
                incomingHashes.get(key) ?? "",
              );
              if (!accepted) {
                skipped.set(key, currentRecord);
                processAt(index + 1);
                return;
              }
            } catch (err) {
              abortTransaction(err);
              return;
            }
          }

          if (!write) {
            processAt(index + 1);
            return;
          }

          if (write.operation === "delete") {
            const delReq = store.delete(write.recordId);
            delReq.onsuccess = () => processAt(index + 1);
            delReq.onerror = () => abortTransaction(delReq.error);
            return;
          }

          if (!write.record) {
            processAt(index + 1);
            return;
          }

          const record: Record<string, unknown> & { id: string } = {
            ...write.record,
            id:
              typeof write.record.id === "string"
                ? write.record.id
                : write.recordId,
          };

          const putRecord = () => {
            try {
              const putReq = store.put(record);
              putReq.onsuccess = () => processAt(index + 1);
              putReq.onerror = () => abortTransaction(putReq.error);
            } catch (err) {
              abortTransaction(err);
            }
          };

          if (
            storeName === "transcripts" &&
            typeof record.materialId === "string"
          ) {
            const idxReq = store.index("materialId").get(record.materialId);
            idxReq.onsuccess = () => {
              const existing = idxReq.result as { id?: string } | undefined;
              if (existing?.id && existing.id !== record.id) {
                // A remote transcript with a different id cannot replace the
                // local owner of this unique materialId. Return the owner as
                // a conditional skip so sync records the remote payload as a
                // resolvable conflict and leaves tracked state unchanged.
                skipped.set(key, existing as Record<string, unknown>);
                processAt(index + 1);
              } else {
                putRecord();
              }
            };
            idxReq.onerror = () => abortTransaction(idxReq.error);
            return;
          }

          if (
            (storeName === "audioFiles" ||
              storeName === "speakingRecordings") &&
            !(record.blob instanceof Blob) &&
            currentRecord?.blob instanceof Blob
          ) {
            record.blob = currentRecord.blob;
          }
          putRecord();
        };
        getReq.onerror = () => abortTransaction(getReq.error);
      };

      processAt(0);
    });
  }
}

export const db = new NihongoIndexedDB();
