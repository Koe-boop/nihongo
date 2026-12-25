import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import {
  BackupExportResult,
  BackupInspectionResult,
  BackupProgressEvent,
  RestoreMode,
  RestoreVerificationReport,
} from '../database/backupEngine';
import { db, StorageStats } from '../database/db';
import { createDefaultProgress, DEFAULT_USER_SETTINGS } from '../database/seed';
import {
  checkServerMediaExists,
  deleteServerMedia,
  fetchYouTubeMetadata,
  YouTubeMetadataRequestError,
  mergeVideoJobTranscript,
  prepareVideoTranscriptionJob,
  processVideoJobChunk,
  transcribeMediaFile,
  uploadLargeMediaStream,
} from '../services/aiArchitecture';
import { createSampleStudyWavBlob, probeAudioDuration } from '../services/audioEngine';
import { getApiUrl } from '../utils/apiConfig';
import {
  AudioFileRecord,
  ConversationHistorySession,
  ConversationMessage,
  JLPTLevel,
  KaiwaLevel,
  KaiwaMode,
  LearningMaterial,
  LearningProgress,
  NavTab,
  PracticeMode,
  PracticeSession,
  ShadowingPracticeMode,
  ShadowingSession,
  SpeakingRecording,
  SubtitleProject,
  Transcript,
  TranscriptProcessingStage,
  TranscriptSentence,
  UserSettings,
  VocabularyEntry,
} from '../types';
import {
  formatBytes,
  generateId,
  getTodayDateString,
  parseTikTokUrl,
  parseYouTubeUrl,
  validateAudioFile,
} from '../utils/format';
import { parseTranscriptImportFile } from '../utils/subtitleParser';
import { addMissingTranscriptHiragana } from '../services/transcriptHiragana';
import { useToast } from './useToast';

interface SubtitleTransferVideo {
  sourceType: 'youtube';
  url: string;
  videoId: string;
  title?: string;
}

interface SubtitleTransferPayload {
  id?: string;
  content: string;
  fileName: string;
  language?: 'auto' | 'ja' | 'en';
  video?: SubtitleTransferVideo | null;
}

type StoredSubtitleTransfer = SubtitleTransferPayload & {
  id: string;
  language: 'auto' | 'ja' | 'en';
  createdAt: string;
};

interface NihongoStoreValue {
  isReady: boolean;
  loadError: string | null;
  activeTab: NavTab;
  setActiveTab: (tab: NavTab) => void;
  practiceMode: PracticeMode;
  setPracticeMode: (mode: PracticeMode) => void;
  selectedMaterialId: string | null;
  subtitleTransfer: StoredSubtitleTransfer | null;
  sendSubtitleToListening: (payload: SubtitleTransferPayload) => void;
  clearSubtitleTransfer: () => void;
  setSelectedMaterialId: (id: string | null) => void;
  shadowingMaterialSelected: boolean;
  setShadowingMaterialSelected: (selected: boolean) => void;

  settings: UserSettings;
  updateSettings: (partial: Partial<UserSettings>) => Promise<void>;
  toggleTheme: () => Promise<void>;

  materials: LearningMaterial[];
  transcripts: Transcript[];
  vocabulary: VocabularyEntry[];
  recordings: SpeakingRecording[];
  practiceSessions: PracticeSession[];
  shadowingSessions: ShadowingSession[];
  progress: LearningProgress;
  conversations: ConversationHistorySession[];
  subtitleProjects: SubtitleProject[];

  getMaterialAudioUrl: (material: LearningMaterial) => Promise<string | null>;
  importAudioFile: (file: File, customTitle: string, level: JLPTLevel) => Promise<LearningMaterial | null>;
  retryTranscription: (
    materialId: string,
    options?: { retryFailedOnly?: boolean }
  ) => Promise<void>;
  cancelTranscription: (materialId: string) => void;
  relinkMediaFile: (materialId: string, file: File) => Promise<boolean>;
  importSubtitleFileForMaterial: (materialId: string, file: Pick<File, 'name' | 'size' | 'text'>, language?: 'auto' | 'ja' | 'en', transferId?: string, options?: { generateHiragana?: boolean }) => Promise<boolean>;
  savePasteTranscript: (
    materialId: string,
    sentences: Array<{
      sentenceId: string;
      japanese: string;
      hiragana: string;
      burmese: string;
      english?: string;
      startTime: number | null;
      endTime: number | null;
      timestampsAvailable: boolean;
      confidence?: number;
    }>,
    language: "ja" | "en" | "my" | "mixed",
  ) => Promise<boolean>;
  createTranscriptMaterial: (title: string) => Promise<LearningMaterial>;
  importExternalLink: (
    platform: 'youtube' | 'tiktok',
    url: string,
    customTitle: string,
    level: JLPTLevel,
    options?: { suppressSuccessToast?: boolean; videoTitle?: string | null; allowDuplicate?: boolean }
  ) => Promise<LearningMaterial | null>;
  updateMaterialPosition: (materialId: string, positionSeconds: number) => Promise<void>;
  deleteMaterial: (materialId: string) => Promise<void>;

  addListeningTime: (seconds: number, materialId?: string) => Promise<void>;
  recordPracticeCount: (mode: 'speaking' | 'shadowing', durationSeconds?: number, materialId?: string) => Promise<void>;
  recordShadowingSession: (
    materialId: string,
    practiceMode: ShadowingPracticeMode,
    sentencesPracticed: number,
    durationSeconds: number,
    lastSentenceIndex: number
  ) => Promise<void>;
  saveRecording: (rec: Omit<SpeakingRecording, 'id' | 'createdAt'>) => Promise<SpeakingRecording>;
  deleteRecording: (id: string) => Promise<void>;

  saveVocabulary: (
    entry: Omit<VocabularyEntry, 'id' | 'dateAdded' | 'reviewCount' | 'isSample'> & {
      id?: string;
      reviewCount?: number;
      isSample?: boolean;
      dateAdded?: string;
    }
  ) => Promise<void>;
  toggleVocabLearned: (id: string) => Promise<void>;
  markVocabReviewed: (id: string) => Promise<void>;
  deleteVocabulary: (id: string) => Promise<void>;

  appendKaiwaMessage: (
    mode: KaiwaMode,
    level: KaiwaLevel,
    message: Omit<ConversationMessage, 'id' | 'createdAt'>
  ) => Promise<{ sessionId: string; messageId: string }>;
  updateKaiwaMessage: (
    sessionId: string,
    messageId: string,
    patch: Partial<ConversationMessage>
  ) => Promise<void>;
  clearKaiwaSession: (sessionId: string) => Promise<void>;
  saveSubtitleProject: (project: SubtitleProject) => Promise<void>;
  deleteSubtitleProject: (id: string) => Promise<void>;

  getStorageStats: () => Promise<StorageStats>;
  exportBackup: () => Promise<string>;
  exportFullBackup: (
    onProgress?: (evt: BackupProgressEvent) => void
  ) => Promise<BackupExportResult>;
  inspectFullBackup: (
    file: File,
    onProgress?: (evt: BackupProgressEvent) => void
  ) => Promise<BackupInspectionResult>;
  restoreFullBackup: (
    inspection: BackupInspectionResult,
    mode: RestoreMode,
    options?: {
      onSafetyBackupReady?: (safetyBackup: BackupExportResult) => void;
      onProgress?: (evt: BackupProgressEvent) => void;
    }
  ) => Promise<RestoreVerificationReport>;
  clearRecordings: () => Promise<void>;
  resetSettings: () => Promise<void>;
  resetAllData: () => Promise<void>;
  reloadFromDatabase: () => Promise<void>;
  openMaterialInStudio: (materialId: string, destination: 'listening' | 'shadowing') => void;
}

const NihongoStoreContext = createContext<NihongoStoreValue | null>(null);

export function preservePreviousTranscriptFields(
  item: { hiragana?: string; burmese?: string },
  previous: { hiragana?: string; burmese?: string } | undefined,
): void {
  if (!previous) return;
  if (!item.hiragana?.trim()) item.hiragana = previous.hiragana;
  if (!item.burmese?.trim()) item.burmese = previous.burmese;
}

export function NihongoStoreProvider({ children }: { children: React.ReactNode }) {
  const { pushToast } = useToast();

  const [isReady, setIsReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<NavTab>('home');
  const [practiceMode, setPracticeMode] = useState<PracticeMode>('speaking');
  const [selectedMaterialId, setSelectedMaterialId] = useState<string | null>(null);
  const [shadowingMaterialSelected, setShadowingMaterialSelected] = useState(false);
  const [subtitleTransfer, setSubtitleTransfer] = useState<NihongoStoreValue['subtitleTransfer']>(null);
  const sendSubtitleToListening = useCallback((payload: SubtitleTransferPayload) => {
    setSubtitleTransfer({ ...payload, id: payload.id ?? generateId('subtitle-transfer'), language: payload.language ?? 'auto', createdAt: new Date().toISOString() });
    setActiveTab('listening');
  }, []);
  const clearSubtitleTransfer = useCallback(() => setSubtitleTransfer(null), []);

  const [settings, setSettings] = useState<UserSettings>(DEFAULT_USER_SETTINGS);
  const [materials, setMaterials] = useState<LearningMaterial[]>([]);
  const materialsRef = React.useRef<LearningMaterial[]>([]);
  useEffect(() => {
    materialsRef.current = materials;
  }, [materials]);
  const [transcripts, setTranscripts] = useState<Transcript[]>([]);
  const [vocabulary, setVocabulary] = useState<VocabularyEntry[]>([]);
  const [recordings, setRecordings] = useState<SpeakingRecording[]>([]);
  const [practiceSessions, setPracticeSessions] = useState<PracticeSession[]>([]);
  const [shadowingSessions, setShadowingSessions] = useState<ShadowingSession[]>([]);
  const [progress, setProgress] = useState<LearningProgress>(createDefaultProgress());
  const [conversations, setConversations] = useState<ConversationHistorySession[]>([]);
  const [subtitleProjects, setSubtitleProjects] = useState<SubtitleProject[]>([]);
  const conversationsRef = React.useRef<ConversationHistorySession[]>([]);
  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);
  const activeControllersRef = React.useRef<Map<string, AbortController>>(new Map());

  // Apply .dark class on <html>
  useEffect(() => {
    const root = document.documentElement;
    if (settings.theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }, [settings.theme]);

  const hydrateFromDb = useCallback(async (options?: { skipSeed?: boolean }) => {
    try {
      if (!options?.skipSeed) {
        await db.ensureSeeded();
      }
      const [
        loadedSettings,
        loadedMaterials,
        loadedTranscripts,
        loadedVocab,
        loadedRecordings,
        loadedSessions,
        loadedShadowing,
        loadedProgress,
        loadedConversations,
        loadedSubtitleProjects,
      ] = await Promise.all([
        db.getSettings(),
        db.getMaterials(),
        db.getTranscripts(),
        db.getVocabulary(),
        db.getSpeakingRecordings(),
        db.getPracticeSessions(),
        db.getShadowingSessions(),
        db.getProgress(),
        db.getConversationSessions(),
        db.getSubtitleProjects(),
      ]);

      const today = getTodayDateString();
      let syncedProgress = loadedProgress;
      if (!options?.skipSeed && loadedProgress.todayDate !== today) {
        syncedProgress = {
          ...loadedProgress,
          todayDate: today,
          todayListeningSeconds: 0,
          todaySpeakingCount: 0,
          todayShadowingCount: 0,
          todayVocabularyCount: 0,
        };
        await db.saveProgress(syncedProgress);
      }

      setSettings(loadedSettings);
      setMaterials(loadedMaterials);
      setTranscripts(loadedTranscripts);
      setVocabulary(loadedVocab);
      setRecordings(loadedRecordings);
      setPracticeSessions(loadedSessions);
      setShadowingSessions(loadedShadowing);
      setProgress(syncedProgress);
      setConversations(loadedConversations);
      setSubtitleProjects(loadedSubtitleProjects);
      setSelectedMaterialId((prev) =>
        prev && loadedMaterials.some((m) => m.id === prev)
          ? prev
          : loadedMaterials[0]?.id ?? null
      );
      setLoadError(null);
      setIsReady(true);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to initialize local storage.');
      setIsReady(true);
    }
  }, []);

  useEffect(() => {
    void hydrateFromDb();
  }, [hydrateFromDb]);

  const updateSettings = useCallback(
    async (partial: Partial<UserSettings>) => {
      const next: UserSettings = {
        ...settings,
        ...partial,
        displayLayers: {
          ...settings.displayLayers,
          ...(partial.displayLayers ?? {}),
        },
        dailyGoals: {
          ...settings.dailyGoals,
          ...(partial.dailyGoals ?? {}),
        },
        updatedAt: new Date().toISOString(),
      };
      setSettings(next);
      await db.saveSettings(next);
    },
    [settings]
  );

  const toggleTheme = useCallback(async () => {
    const nextTheme = settings.theme === 'dark' ? 'light' : 'dark';
    await updateSettings({ theme: nextTheme });
  }, [settings.theme, updateSettings]);

  const getMaterialAudioUrl = useCallback(
    async (material: LearningMaterial): Promise<string | null> => {
      if (material.isSample) {
        const tr = transcripts.find((t) => t.materialId === material.id);
        const markers = tr ? tr.sentences.map((s) => s.startTime ?? 0) : [0, 7, 14, 21];
        const wav = createSampleStudyWavBlob(material.durationSeconds || 28, markers);
        return URL.createObjectURL(wav);
      }
      if (material.audioFileId) {
        const record = await db.getAudioFile(material.audioFileId);
        if (record?.blob) {
          return URL.createObjectURL(record.blob);
        }
      }
      if (material.serverMediaKey) {
        return getApiUrl(`/api/media/${encodeURIComponent(material.serverMediaKey)}`);
      }
      return null;
    },
    [transcripts]
  );

  const patchMaterialStatus = useCallback(
    (
      materialId: string,
      patch: Partial<LearningMaterial>,
      logLine?: string
    ) => {
      setMaterials((prev) => {
        const next = prev.map((m) => {
          if (m.id !== materialId) return m;
          let nextLogs = m.processingLogs ?? [];
          if (logLine) {
            const now = new Date();
            const ts = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
            const formatted = `[${ts}] ${logLine}`;
            const last = nextLogs[nextLogs.length - 1];
            if (!last || !last.endsWith(`] ${logLine}`)) {
              nextLogs = [...nextLogs.slice(-59), formatted];
            }
          }
          return {
            ...m,
            ...patch,
            ...(logLine ? { processingLogs: nextLogs } : {}),
          };
        });
        materialsRef.current = next;
        const target = next.find((m) => m.id === materialId);
        if (target) {
          void db.saveMaterial(target);
        }
        return next;
      });
    },
    []
  );

  const startAbortController = useCallback((materialId: string): AbortController => {
    const prev = activeControllersRef.current.get(materialId);
    if (prev) {
      prev.abort();
    }
    const controller = new AbortController();
    activeControllersRef.current.set(materialId, controller);
    return controller;
  }, []);

  const clearAbortController = useCallback((materialId: string, controller: AbortController) => {
    if (activeControllersRef.current.get(materialId) === controller) {
      activeControllersRef.current.delete(materialId);
    }
  }, []);

  const cancelTranscription = useCallback(
    (materialId: string) => {
      const controller = activeControllersRef.current.get(materialId);
      if (controller) {
        controller.abort();
        activeControllersRef.current.delete(materialId);
      }
      patchMaterialStatus(
        materialId,
        {
          transcriptStatus: 'cancelled',
          transcriptStatusMessage: 'Transcription cancelled by user.',
          transcriptError: undefined,
        },
        'Cancelled by user.'
      );
      pushToast({
        type: 'info',
        title: 'Transcription cancelled',
        description: 'Completed chunks remain saved so you can resume anytime.',
      });
    },
    [patchMaterialStatus, pushToast]
  );

  const runMaterialTranscription = useCallback(
    async (
      material: LearningMaterial,
      blob: Blob,
      fileName: string,
      mimeType: string,
      existingController?: AbortController
    ) => {
      const controller = existingController ?? startAbortController(material.id);
      patchMaterialStatus(
        material.id,
        {
          transcriptStatus: 'uploading',
          transcriptStatusMessage: 'Uploading media to transcription pipeline...',
          transcriptError: undefined,
          processingLogs: [],
        },
        `Uploading ${fileName} (${formatBytes(blob.size)}) for transcription...`
      );

      try {
        const generated = await transcribeMediaFile(
          blob,
          fileName,
          mimeType,
          material.durationSeconds,
          (evt) => {
            patchMaterialStatus(
              material.id,
              {
                transcriptStatus: evt.stage,
                transcriptStatusMessage: evt.message,
                transcriptError: evt.error,
              },
              evt.message
            );
          },
          controller.signal
        );

        patchMaterialStatus(
          material.id,
          {
            transcriptStatus: 'saving_transcript',
            transcriptStatusMessage: 'Saving synchronized transcript to database...',
          },
          `Saving ${generated.length} synchronized sentences to library...`
        );

        const transcriptId = generateId('tr');
        const sentences: TranscriptSentence[] = generated.map((item, idx) => ({
          id: `${transcriptId}_${item.sentenceId || idx}`,
          sentenceId: item.sentenceId || `s${String(idx + 1).padStart(3, '0')}`,
          transcriptId,
          index: idx,
          startTime: item.startTime,
          endTime: item.endTime,
          japanese: item.japanese,
          hiragana: item.hiragana,
          romaji: item.romaji,
          burmese: item.burmese,
          confidence: item.confidence,
        }));

        const transcript: Transcript = {
          id: transcriptId,
          materialId: material.id,
          language: 'ja',
          isSample: false,
          sentences,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        };

        await db.saveTranscript(transcript);
        setTranscripts((prev) => [
          transcript,
          ...prev.filter((t) => t.materialId !== material.id),
        ]);

        const lastTimed = [...sentences].reverse().find((s) => typeof s.endTime === 'number');
        const computedDuration =
          material.durationSeconds > 0
            ? material.durationSeconds
            : Math.ceil(lastTimed?.endTime ?? 0);

        patchMaterialStatus(
          material.id,
          {
            transcriptId,
            durationSeconds: computedDuration,
            transcriptStatus: 'completed',
            transcriptStatusMessage: `${sentences.length} synchronized sentences ready`,
            transcriptError: undefined,
          },
          `Completed! ${sentences.length} synchronized sentences saved.`
        );

        pushToast({
          type: 'success',
          title: 'Transcription & Burmese translation ready',
          description: `${material.title} (${sentences.length} sentences synchronized)`,
        });
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          patchMaterialStatus(
            material.id,
            {
              transcriptStatus: 'cancelled',
              transcriptStatusMessage: 'Transcription cancelled by user.',
              transcriptError: undefined,
            },
            'Transcription cancelled.'
          );
          return;
        }
        const msg = err instanceof Error ? err.message : 'Transcription failed.';
        patchMaterialStatus(
          material.id,
          {
            transcriptStatus: 'failed' as TranscriptProcessingStage,
            transcriptStatusMessage: undefined,
            transcriptError: msg,
          },
          `Failed: ${msg}`
        );
        pushToast({
          type: 'error',
          title: 'Transcription failed',
          description: msg,
        });
      } finally {
        clearAbortController(material.id, controller);
      }
    },
    [clearAbortController, patchMaterialStatus, pushToast, startAbortController]
  );

  const executeVideoPipelineJob = useCallback(
    async (
      materialId: string,
      materialTitle: string,
      mediaKey: string,
      options: {
        jobId?: string;
        retryFailedOnly?: boolean;
        controller?: AbortController;
      } = {}
    ) => {
      const controller = options.controller ?? startAbortController(materialId);
      const isCancelled = () => controller.signal.aborted;

      try {
        patchMaterialStatus(
          materialId,
          {
            transcriptStatus: 'extracting_audio',
            transcriptStatusMessage: 'Preparing FFmpeg audio extraction...',
            transcriptError: undefined,
          },
          options.retryFailedOnly
            ? 'Checking existing audio chunks for failed-chunk retry...'
            : 'Extracting audio track via FFmpeg...'
        );

        const prepared = await prepareVideoTranscriptionJob(
          mediaKey,
          {
            jobId: options.jobId,
            reuseExisting: Boolean(options.retryFailedOnly),
          },
          (evt) => {
            patchMaterialStatus(
              materialId,
              {
                transcriptionJobId: evt.jobId || options.jobId,
                transcriptStatus: evt.stage,
                transcriptStatusMessage: evt.message,
                processingPercent:
                  typeof evt.processingPercent === 'number' ? evt.processingPercent : undefined,
                chunkProgress: evt.chunkProgress,
                chunks: evt.chunks,
              },
              evt.message
            );
          },
          controller.signal
        );

        let latestChunks = prepared.chunks;
        let latestProgress = prepared.chunkProgress ?? {
          current: 1,
          total: latestChunks.length,
          completed: latestChunks.filter((c) => c.status === 'completed').length,
          failed: latestChunks.filter((c) => c.status === 'failed').length,
        };

        patchMaterialStatus(
          materialId,
          {
            transcriptionJobId: prepared.jobId,
            durationSeconds:
              prepared.durationSeconds > 0
                ? Math.round(prepared.durationSeconds)
                : materialsRef.current.find((m) => m.id === materialId)?.durationSeconds ?? 0,
            transcriptStatus: 'transcribing_japanese',
            processingPercent: undefined,
            chunks: latestChunks,
            chunkProgress: latestProgress,
            transcriptStatusMessage: `Prepared ${latestChunks.length} audio chunk${latestChunks.length === 1 ? '' : 's'} for transcription`,
          },
          `Prepared ${latestChunks.length} audio chunk${latestChunks.length === 1 ? '' : 's'} (${Math.round(prepared.durationSeconds)}s total).`
        );

        for (let i = 0; i < latestChunks.length; i++) {
          if (isCancelled()) {
            throw new DOMException('Cancelled by user.', 'AbortError');
          }

          const chunk = latestChunks[i];
          if (options.retryFailedOnly && chunk.status === 'completed') {
            patchMaterialStatus(
              materialId,
              {},
              `Skipping completed Chunk ${i + 1}/${latestChunks.length}.`
            );
            continue;
          }

          latestChunks = latestChunks.map((c) =>
            c.index === chunk.index ? { ...c, status: 'processing', error: undefined } : c
          );
          latestProgress = {
            current: i + 1,
            total: latestChunks.length,
            completed: latestChunks.filter((c) => c.status === 'completed').length,
            failed: latestChunks.filter((c) => c.status === 'failed').length,
          };

          const rangeText = `${Math.floor(chunk.startOffset / 60)}m${String(Math.floor(chunk.startOffset % 60)).padStart(2, '0')}s – ${Math.floor(chunk.endOffset / 60)}m${String(Math.floor(chunk.endOffset % 60)).padStart(2, '0')}s`;
          patchMaterialStatus(
            materialId,
            {
              transcriptStatus: 'transcribing_japanese',
              chunks: latestChunks,
              chunkProgress: latestProgress,
              transcriptStatusMessage: `Transcribing Chunk ${i + 1}/${latestChunks.length} (${rangeText}) & translating to Burmese...`,
            },
            `Transcribing Chunk ${i + 1}/${latestChunks.length} (${rangeText})...`
          );

          try {
            const chunkRes = await processVideoJobChunk(
              prepared.jobId,
              chunk.index,
              controller.signal
            );
            latestChunks = chunkRes.chunks;
            latestProgress = chunkRes.chunkProgress;

            patchMaterialStatus(
              materialId,
              {
                transcriptStatus: 'translating_burmese',
                chunks: latestChunks,
                chunkProgress: latestProgress,
                transcriptStatusMessage: `Chunk ${i + 1}/${latestChunks.length} completed (${chunkRes.sentenceCount} sentences translated)`,
              },
              `Chunk ${i + 1}/${latestChunks.length} done: ${chunkRes.sentenceCount} sentences with Japanese, Hiragana, Romaji & Burmese.`
            );
          } catch (chunkErr) {
            if (isCancelled() || (chunkErr instanceof DOMException && chunkErr.name === 'AbortError')) {
              throw new DOMException('Cancelled by user.', 'AbortError');
            }
            const errWithMeta = chunkErr as Error & {
              chunks?: typeof latestChunks;
              chunkProgress?: typeof latestProgress;
            };
            const msg = errWithMeta.message || 'Chunk transcription failed.';
            if (Array.isArray(errWithMeta.chunks)) {
              latestChunks = errWithMeta.chunks;
            } else {
              latestChunks = latestChunks.map((c) =>
                c.index === chunk.index ? { ...c, status: 'failed', error: msg } : c
              );
            }
            latestProgress = errWithMeta.chunkProgress ?? {
              current: i + 1,
              total: latestChunks.length,
              completed: latestChunks.filter((c) => c.status === 'completed').length,
              failed: latestChunks.filter((c) => c.status === 'failed').length,
            };

            patchMaterialStatus(
              materialId,
              {
                chunks: latestChunks,
                chunkProgress: latestProgress,
              },
              `Chunk ${i + 1}/${latestChunks.length} failed: ${msg}`
            );
          }
        }

        const failedChunks = latestChunks.filter((c) => c.status === 'failed');
        if (failedChunks.length > 0) {
          const firstErr = failedChunks[0].error || 'One or more audio chunks failed.';
          throw new Error(
            `${failedChunks.length} of ${latestChunks.length} audio chunk(s) failed: ${firstErr}`
          );
        }

        patchMaterialStatus(
          materialId,
          {
            transcriptStatus: 'synchronizing_timestamps',
            transcriptStatusMessage: 'Merging chunks, removing overlaps & synchronizing timestamps...',
          },
          'Synchronizing timestamps & deduplicating overlap boundaries...'
        );

        const result = await mergeVideoJobTranscript(prepared.jobId, controller.signal);

        patchMaterialStatus(
          materialId,
          {
            transcriptStatus: 'saving_transcript',
            transcriptStatusMessage: `Saving ${result.sentences.length} synchronized sentences to library...`,
          },
          `Saving ${result.sentences.length} synchronized sentences to database...`
        );

        const transcriptId = generateId('tr');
        const sentences: TranscriptSentence[] = result.sentences.map((item, idx) => ({
          id: `${transcriptId}_${item.sentenceId || idx}`,
          sentenceId: item.sentenceId || `s${String(idx + 1).padStart(3, '0')}`,
          transcriptId,
          index: idx,
          startTime: item.startTime,
          endTime: item.endTime,
          timestampsAvailable: item.timestampsAvailable,
          japanese: item.japanese,
          hiragana: item.hiragana,
          romaji: item.romaji,
          burmese: item.burmese,
          confidence: item.confidence,
        }));

        const transcript: Transcript = {
          id: transcriptId,
          materialId,
          language: 'ja',
          timestampsAvailable: result.timestampsAvailable,
          isSample: false,
          sentences,
          createdAt: new Date().toISOString(),
        };

        await db.saveTranscript(transcript);
        setTranscripts((prev) => [
          transcript,
          ...prev.filter((t) => t.materialId !== materialId),
        ]);

        const currentMat = materialsRef.current.find((m) => m.id === materialId);
        const lastTimed = [...sentences].reverse().find((s) => typeof s.endTime === 'number');
        const computedDuration =
          result.durationSeconds > 0
            ? Math.round(result.durationSeconds)
            : (currentMat?.durationSeconds ?? 0) > 0
              ? currentMat!.durationSeconds
              : Math.ceil(lastTimed?.endTime ?? 0);

        patchMaterialStatus(
          materialId,
          {
            transcriptId,
            transcriptionJobId: result.jobId,
            durationSeconds: computedDuration,
            transcriptStatus: 'completed',
            processingPercent: 100,
            chunkProgress: result.chunkProgress,
            chunks: result.chunks,
            transcriptStatusMessage: `${sentences.length} synchronized sentences ready`,
            transcriptError: undefined,
          },
          `Completed! ${sentences.length} synchronized Japanese & Burmese sentences ready.`
        );

        pushToast({
          type: 'success',
          title: 'Video transcription & Burmese translation ready',
          description: `${materialTitle} (${sentences.length} synchronized sentences)`,
        });
      } catch (err) {
        if (isCancelled() || (err instanceof DOMException && err.name === 'AbortError')) {
          patchMaterialStatus(
            materialId,
            {
              transcriptStatus: 'cancelled',
              transcriptStatusMessage: 'Transcription cancelled by user.',
              transcriptError: undefined,
            },
            'Transcription cancelled by user.'
          );
          return;
        }
        const msg = err instanceof Error ? err.message : 'Video transcription failed.';
        patchMaterialStatus(
          materialId,
          {
            transcriptStatus: 'failed' as TranscriptProcessingStage,
            transcriptStatusMessage: undefined,
            transcriptError: msg,
          },
          `Failed: ${msg}`
        );
        pushToast({
          type: 'error',
          title: 'Video transcription paused/failed',
          description: msg,
        });
      } finally {
        clearAbortController(materialId, controller);
      }
    },
    [clearAbortController, patchMaterialStatus, pushToast, startAbortController]
  );

  const importAudioFile = useCallback(
    async (file: File, customTitle: string, level: JLPTLevel): Promise<LearningMaterial | null> => {
      const validation = validateAudioFile(file);
      if (!validation.valid) {
        pushToast({ type: 'error', title: 'Invalid media file', description: validation.reason });
        return null;
      }

      // Duplicate upload detection
      const duplicate = await db.findDuplicateMaterial(file.name, file.size);
      if (duplicate) {
        setSelectedMaterialId(duplicate.id);
        pushToast({
          type: 'info',
          title: 'Duplicate file detected',
          description: `"${duplicate.title}" is already in your library and has been selected.`,
        });
        return duplicate;
      }

      const materialId = generateId('mat');
      const now = new Date().toISOString();
      const isVideo = validation.mediaKind === 'video';
      const useLargePipeline = isVideo || file.size > 10 * 1024 * 1024;
      const durationSeconds = useLargePipeline ? 0 : await probeAudioDuration(file);
      const title = customTitle.trim() || file.name.replace(/\.[^/.]+$/, '');
      const mimeType = file.type || (isVideo ? 'video/webm' : 'audio/mpeg');

      // Check browser storage headroom before caching large files in IndexedDB
      let savedAudioFileId: string | undefined;
      let storageWarning: string | undefined;

      const headroom = await db.checkBrowserStorageHeadroom(file.size);
      if (!headroom.canStore && headroom.availableBytes !== null) {
        storageWarning = `Browser offline storage (${formatBytes(headroom.availableBytes)} available) is smaller than ${formatBytes(file.size)} needed. Video streams directly from the media server without copying into browser memory.`;
      } else {
        const candidateAudioId = generateId('audio');
        const audioRecord: AudioFileRecord = {
          id: candidateAudioId,
          materialId,
          fileName: file.name,
          mimeType,
          sizeBytes: file.size,
          durationSeconds,
          blob: file,
          createdAt: now,
        };
        try {
          await db.saveAudioFile(audioRecord);
          savedAudioFileId = candidateAudioId;
        } catch (storageErr) {
          const availText =
            headroom.availableBytes !== null
              ? `${formatBytes(headroom.availableBytes)} available`
              : 'browser storage quota reached';
          storageWarning = `Could not cache ${formatBytes(file.size)} offline (${availText}). Playback streams from the server instead.`;
          console.warn('IndexedDB saveAudioFile skipped due to storage limit:', storageErr);
        }
      }

      const material: LearningMaterial = {
        id: materialId,
        title,
        sourceType: isVideo ? 'video-file' : 'audio-file',
        sourceLabel: `${isVideo ? 'Video' : 'Audio'} · ${file.name} (${formatBytes(file.size)})`,
        audioFileId: savedAudioFileId,
        transcriptStatus: useLargePipeline ? 'loading_video' : 'uploading',
        transcriptStatusMessage: useLargePipeline
          ? `Uploading ${formatBytes(file.size)} in 8 MB slices...`
          : 'Preparing audio for transcription...',
        processingPercent: 0,
        processingLogs: [],
        storageWarning,
        fileName: file.name,
        fileSizeBytes: file.size,
        durationSeconds,
        level,
        isSample: false,
        lastPlayedPosition: 0,
        createdAt: now,
        lastAccessedAt: now,
      };

      await db.saveMaterial(material);
      setMaterials((prev) => [material, ...prev]);
      setSelectedMaterialId(material.id);

      if (storageWarning) {
        pushToast({
          type: 'warning',
          title: 'Large media using server streaming',
          description: storageWarning,
        });
      } else {
        pushToast({
          type: 'info',
          title: isVideo ? 'Importing video...' : 'Media saved locally',
          description: `Processing "${title}" (${formatBytes(file.size)}) in the background...`,
        });
      }

      if (!useLargePipeline) {
        void runMaterialTranscription(material, file, file.name, mimeType);
        return material;
      }

      const controller = startAbortController(material.id);
      patchMaterialStatus(
        material.id,
        {
          transcriptStatus: 'loading_video',
          processingPercent: 0,
          transcriptStatusMessage: `Uploading ${file.name} (${formatBytes(file.size)}) in 8 MB chunks...`,
        },
        `Uploading ${file.name} (${formatBytes(file.size)}) to server in 8 MB slices...`
      );

      void (async () => {
        try {
          const uploaded = await uploadLargeMediaStream(
            file,
            (loaded, total, pct) => {
              patchMaterialStatus(material.id, {
                transcriptStatus: 'loading_video',
                processingPercent: pct,
                transcriptStatusMessage: `Uploading media (${formatBytes(loaded)} / ${formatBytes(total)} · ${pct}%)`,
              });
            },
            file.name,
            mimeType,
            controller.signal
          );

          patchMaterialStatus(
            material.id,
            {
              serverMediaKey: uploaded.mediaKey,
              durationSeconds: uploaded.durationSeconds || durationSeconds,
              transcriptStatus: 'extracting_audio',
              processingPercent: 0,
              transcriptStatusMessage: 'Preparing FFmpeg audio extraction...',
            },
            `Media uploaded (${uploaded.durationSeconds > 0 ? `${Math.round(uploaded.durationSeconds)}s` : formatBytes(uploaded.sizeBytes)}).`
          );

          await executeVideoPipelineJob(material.id, title, uploaded.mediaKey, {
            controller,
          });
        } catch (err) {
          if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
            patchMaterialStatus(
              material.id,
              {
                transcriptStatus: 'cancelled',
                transcriptStatusMessage: 'Import cancelled by user.',
                transcriptError: undefined,
              },
              'Import cancelled by user.'
            );
            clearAbortController(material.id, controller);
            return;
          }
          const msg = err instanceof Error ? err.message : 'Failed to import media file.';
          patchMaterialStatus(
            material.id,
            {
              transcriptStatus: 'failed',
              transcriptStatusMessage: undefined,
              transcriptError: msg,
            },
            `Upload failed: ${msg}`
          );
          clearAbortController(material.id, controller);
          pushToast({
            type: 'error',
            title: 'Media import failed',
            description: msg,
          });
        }
      })();

      return material;
    },
    [
      clearAbortController,
      executeVideoPipelineJob,
      patchMaterialStatus,
      pushToast,
      runMaterialTranscription,
      startAbortController,
    ]
  );

  const retryTranscription = useCallback(
    async (materialId: string, options?: { retryFailedOnly?: boolean }) => {
      const mat = materialsRef.current.find((m) => m.id === materialId);
      if (!mat) {
        pushToast({
          type: 'error',
          title: 'Material not found',
          description: 'Select an imported material first.',
        });
        return;
      }

      const controller = startAbortController(mat.id);
      patchMaterialStatus(
        mat.id,
        {
          transcriptStatus: 'initializing',
          transcriptStatusMessage: 'Initializing transcription job...',
          transcriptError: undefined,
          processingPercent: undefined,
          ...(options?.retryFailedOnly ? {} : { processingLogs: [] }),
        },
        options?.retryFailedOnly
          ? 'Initializing retry for failed chunks...'
          : `Initializing transcription for "${mat.title}"...`
      );

      try {
        // Verify server media availability first; if expired/missing on disk, fall back cleanly to IndexedDB blob!
        let verifiedServerKey = mat.serverMediaKey;
        if (verifiedServerKey) {
          patchMaterialStatus(
            mat.id,
            {
              transcriptStatus: 'loading_video',
              transcriptStatusMessage: 'Checking server media cache...',
            },
            'Checking server media availability...'
          );
          const existsOnServer = await checkServerMediaExists(verifiedServerKey);
          if (!existsOnServer) {
            verifiedServerKey = undefined;
            patchMaterialStatus(
              mat.id,
              {
                serverMediaKey: undefined,
                transcriptionJobId: undefined,
                chunks: undefined,
                chunkProgress: undefined,
              },
              'Server temp media expired; falling back to local browser video storage...'
            );
          }
        }

        if (verifiedServerKey) {
          await executeVideoPipelineJob(mat.id, mat.title, verifiedServerKey, {
            jobId: mat.transcriptionJobId,
            retryFailedOnly: options?.retryFailedOnly,
            controller,
          });
          return;
        }

        if (!mat.audioFileId) {
          throw new Error(
            'The original media file is unavailable on the server and not cached in browser storage. Use "Relink Original Video File" to restore it.'
          );
        }

        patchMaterialStatus(
          mat.id,
          {
            transcriptStatus: 'loading_video',
            transcriptStatusMessage: 'Loading original video from browser storage...',
          },
          'Loading original media from IndexedDB browser storage...'
        );

        const record = await db.getAudioFile(mat.audioFileId);
        if (!record?.blob) {
          throw new Error(
            'Local video blob could not be loaded from browser storage. Use "Relink Original Video File" to re-attach it.'
          );
        }

        if (mat.sourceType === 'video-file' || record.sizeBytes > 10 * 1024 * 1024) {
          patchMaterialStatus(
            mat.id,
            {
              transcriptStatus: 'loading_video',
              processingPercent: 0,
              transcriptStatusMessage: `Uploading ${formatBytes(record.sizeBytes)} video to server in 8 MB slices...`,
            },
            `Uploading ${record.fileName} (${formatBytes(record.sizeBytes)}) in 8 MB chunks...`
          );

          const uploaded = await uploadLargeMediaStream(
            record.blob,
            (loaded, total, pct) => {
              patchMaterialStatus(mat.id, {
                transcriptStatus: 'loading_video',
                processingPercent: pct,
                transcriptStatusMessage: `Uploading media (${formatBytes(loaded)} / ${formatBytes(total)} · ${pct}%)`,
              });
            },
            record.fileName,
            record.mimeType,
            controller.signal
          );

          patchMaterialStatus(
            mat.id,
            {
              serverMediaKey: uploaded.mediaKey,
              durationSeconds: uploaded.durationSeconds || mat.durationSeconds,
            },
            `Upload complete (${uploaded.durationSeconds > 0 ? `${Math.round(uploaded.durationSeconds)}s` : formatBytes(uploaded.sizeBytes)}).`
          );

          await executeVideoPipelineJob(mat.id, mat.title, uploaded.mediaKey, {
            controller,
          });
          return;
        }

        await runMaterialTranscription(
          mat,
          record.blob,
          record.fileName,
          record.mimeType,
          controller
        );
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          patchMaterialStatus(
            mat.id,
            {
              transcriptStatus: 'cancelled',
              transcriptStatusMessage: 'Transcription cancelled by user.',
              transcriptError: undefined,
            },
            'Cancelled by user.'
          );
        } else {
          const msg = err instanceof Error ? err.message : 'Unable to start transcription.';
          patchMaterialStatus(
            mat.id,
            {
              transcriptStatus: 'failed',
              transcriptStatusMessage: undefined,
              transcriptError: msg,
            },
            `Failed: ${msg}`
          );
          pushToast({
            type: 'error',
            title: 'Transcription failed',
            description: msg,
          });
        }
        clearAbortController(mat.id, controller);
      }
    },
    [
      clearAbortController,
      executeVideoPipelineJob,
      patchMaterialStatus,
      pushToast,
      runMaterialTranscription,
      startAbortController,
    ]
  );

  const relinkMediaFile = useCallback(
    async (materialId: string, file: File): Promise<boolean> => {
      const mat = materialsRef.current.find((m) => m.id === materialId);
      if (!mat) return false;
      const validation = validateAudioFile(file);
      if (!validation.valid) {
        pushToast({ type: 'error', title: 'Invalid media file', description: validation.reason });
        return false;
      }

      const controller = startAbortController(mat.id);
      const mimeType = file.type || (validation.mediaKind === 'video' ? 'video/webm' : 'audio/mpeg');
      let savedAudioFileId = mat.audioFileId;

      const headroom = await db.checkBrowserStorageHeadroom(file.size);
      if (headroom.canStore || headroom.availableBytes === null) {
        const candidateAudioId = mat.audioFileId || generateId('audio');
        try {
          await db.saveAudioFile({
            id: candidateAudioId,
            materialId: mat.id,
            fileName: file.name,
            mimeType,
            sizeBytes: file.size,
            durationSeconds: mat.durationSeconds,
            blob: file,
            createdAt: new Date().toISOString(),
          });
          savedAudioFileId = candidateAudioId;
        } catch {
          // Proceed via server streaming even if IndexedDB cache declines
        }
      }

      patchMaterialStatus(
        mat.id,
        {
          audioFileId: savedAudioFileId,
          fileName: file.name,
          fileSizeBytes: file.size,
          transcriptStatus: 'loading_video',
          processingPercent: 0,
          processingLogs: [],
          transcriptError: undefined,
          transcriptStatusMessage: `Uploading relinked file (${formatBytes(file.size)})...`,
        },
        `Relinked "${file.name}" (${formatBytes(file.size)}). Uploading in 8 MB slices...`
      );

      void (async () => {
        try {
          const uploaded = await uploadLargeMediaStream(
            file,
            (loaded, total, pct) => {
              patchMaterialStatus(mat.id, {
                transcriptStatus: 'loading_video',
                processingPercent: pct,
                transcriptStatusMessage: `Uploading media (${formatBytes(loaded)} / ${formatBytes(total)} · ${pct}%)`,
              });
            },
            file.name,
            mimeType,
            controller.signal
          );

          patchMaterialStatus(
            mat.id,
            {
              serverMediaKey: uploaded.mediaKey,
              durationSeconds: uploaded.durationSeconds || mat.durationSeconds,
            },
            'Upload complete. Starting FFmpeg extraction...'
          );

          await executeVideoPipelineJob(mat.id, mat.title, uploaded.mediaKey, {
            controller,
          });
        } catch (err) {
          if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
            patchMaterialStatus(
              mat.id,
              {
                transcriptStatus: 'cancelled',
                transcriptStatusMessage: 'Cancelled by user.',
                transcriptError: undefined,
              },
              'Cancelled by user.'
            );
          } else {
            const msg = err instanceof Error ? err.message : 'Failed to upload relinked video.';
            patchMaterialStatus(
              mat.id,
              {
                transcriptStatus: 'failed',
                transcriptStatusMessage: undefined,
                transcriptError: msg,
              },
              `Failed: ${msg}`
            );
            pushToast({ type: 'error', title: 'Relink failed', description: msg });
          }
          clearAbortController(mat.id, controller);
        }
      })();

      return true;
    },
    [
      clearAbortController,
      executeVideoPipelineJob,
      patchMaterialStatus,
      pushToast,
      startAbortController,
    ]
  );

  const importSubtitleFileForMaterial = useCallback(
    async (materialId: string, file: Pick<File, 'name' | 'size' | 'text'>, languageChoice: 'auto' | 'ja' | 'en' = 'auto', transferId?: string, options?: { generateHiragana?: boolean }): Promise<boolean> => {
      const mat = materialsRef.current.find((m) => m.id === materialId);
      if (!mat) return false;
      if (transferId && transcripts.some((transcript) => transcript.sourceTransferId === transferId)) {
        pushToast({ type: 'info', title: 'Subtitle already imported', description: 'This transfer has already been saved.' });
        return true;
      }

      if (file.size > 2 * 1024 * 1024) {
        pushToast({
          type: 'error',
          title: 'Transcript file too large',
          description: 'Please choose an .srt, .vtt, or .txt file under 2 MB.',
        });
        return false;
      }

      patchMaterialStatus(mat.id, {
        transcriptStatus: 'validating',
        transcriptStatusMessage: 'Parsing SRT/VTT/TXT transcript...',
        transcriptError: undefined,
      });

      try {
        const rawText = await file.text();
        const { format, items: parsedItems } = parseTranscriptImportFile(rawText, file.name);
        const detectedJapanese = /[\u3040-\u30ff\u4e00-\u9fff]/.test(rawText);
        const detectedEnglish = /[A-Za-z]/.test(rawText);
        const language: 'ja' | 'en' | 'mixed' = languageChoice === 'auto'
          ? (detectedJapanese && detectedEnglish ? 'mixed' : detectedJapanese ? 'ja' : 'en')
          : languageChoice;
        let items = parsedItems.flatMap((item) => {
          if (format !== 'txt' || item.structured || item.timestampsAvailable) return [item];
          const parts = item.text.match(language === 'ja' ? /[^。！？!?]+[。！？!?]?/g : /[^.!?]+[.!?]?/g) ?? [item.text];
          return parts.map((text, index) => ({ ...item, id: `${item.id}_${index + 1}`, text: text.trim(), japanese: text.trim() })).filter((part) => part.text);
        });
        let unresolvedHiraganaCount = 0;
        let hiraganaGenerationUnavailable = false;
        if (options?.generateHiragana !== false) {
          try {
            const hiraganaResult = await addMissingTranscriptHiragana(items);
            items = hiraganaResult.items;
            unresolvedHiraganaCount = hiraganaResult.unresolvedCount;
          } catch {
            // Keep importing the original transcript when the local dictionary is unavailable.
            hiraganaGenerationUnavailable = true;
          }
        }
        const previousTranscript = transcripts.find((transcript) => transcript.materialId === mat.id);
        const findPreviousSentence = (item: (typeof items)[number]) => {
          if (!previousTranscript) return undefined;
          const japanese = item.japanese ?? item.text;
          return previousTranscript.sentences.find((sentence) => sentence.sentenceId === item.id)
            ?? previousTranscript.sentences.find((sentence) => item.startTime !== null && item.endTime !== null && sentence.startTime === item.startTime && sentence.endTime === item.endTime)
            ?? (item.english ? previousTranscript.sentences.find((sentence) => sentence.english?.trim() === item.english!.trim()) : undefined)
            ?? (japanese.trim() ? previousTranscript.sentences.find((sentence) => sentence.japanese.trim() === japanese.trim()) : undefined);
        };
        if (previousTranscript) {
          items.forEach((item) => {
            const previous = findPreviousSentence(item);
            if (!previous) return;
            if (item.startTime === null && previous.startTime !== null && previous.endTime !== null) {
              item.startTime = previous.startTime;
              item.endTime = previous.endTime;
              item.timestampsAvailable = previous.timestampsAvailable ?? true;
            }
            preservePreviousTranscriptFields(item, previous);
          });
        }
        if (items.length === 0) {
          throw new Error(
            format === 'txt'
              ? 'No readable text lines were found in this .TXT file.'
              : 'No valid timed subtitle cues were found in this SRT/VTT file.'
          );
        }

        patchMaterialStatus(mat.id, {
          transcriptStatus: 'saving',
          transcriptStatusMessage: 'Saving transcript...',
        });

        const transcriptId = generateId('tr');
        const sentences: TranscriptSentence[] = items.map((item, idx) => {
          const previous = findPreviousSentence(item);
          return {
            id: previous?.id ?? `${transcriptId}_${item.id}`,
            sentenceId: previous?.sentenceId ?? item.id,
            transcriptId,
            index: idx,
            startTime: item.startTime,
            endTime: item.endTime,
            timestampsAvailable: item.timestampsAvailable,
            japanese: item.japanese ?? (language === 'en' ? '' : item.text),
            hiragana: item.hiragana ?? '',
            romaji: previous?.romaji ?? '',
            burmese: item.burmese ?? '',
            english: item.english ?? (language === 'en' ? item.text : undefined),
          };
        });

        const hasAnyTimestamp = sentences.some((s) => s.timestampsAvailable);
        const transcript: Transcript = {
          id: transcriptId,
          materialId: mat.id,
          videoId: mat.videoId,
          language,
          sourceTransferId: transferId,
          timestampsAvailable: hasAnyTimestamp,
          isSample: false,
          sentences,
          createdAt: new Date().toISOString(),
        };

        await db.saveTranscript(transcript);
        setTranscripts((prev) => [
          transcript,
          ...prev.filter((t) => t.materialId !== mat.id),
        ]);

        const lastTimed = [...sentences].reverse().find((s) => typeof s.endTime === 'number');
        const lastEnd = lastTimed?.endTime ?? 0;
        patchMaterialStatus(mat.id, {
          transcriptId,
          durationSeconds:
            mat.durationSeconds > 0
              ? mat.durationSeconds
              : lastEnd > 0
                ? Math.ceil(lastEnd)
                : 0,
          transcriptStatus: 'completed',
          transcriptStatusMessage: hasAnyTimestamp
              ? `${sentences.length} synchronized subtitle sentences ready`
              : `${sentences.length} text sentences ready (untimed .TXT)`,
          transcriptError: undefined,
        });

        pushToast({
          type: 'success',
          title: hasAnyTimestamp
              ? 'Subtitles synchronized'
              : 'Transcript imported',
          description:
            (hasAnyTimestamp
              ? `${sentences.length} timed lines ready for Listening & Shadowing.`
              : `${sentences.length} untimed .TXT sentences saved.`),
        });
        if (hiraganaGenerationUnavailable) {
          pushToast({ type: 'warning', title: 'Hiragana readings unavailable', description: 'The local Japanese dictionary could not be loaded. Japanese text was saved unchanged; readings can be regenerated when the dictionary is available.' });
        } else if (unresolvedHiraganaCount > 0) {
          pushToast({ type: 'warning', title: 'Some Hiragana readings were skipped', description: `${unresolvedHiraganaCount} sentence(s) contain Kanji the local dictionary could not read. Japanese text was preserved without guessing.` });
        }
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to parse transcript file.';
        patchMaterialStatus(mat.id, {
          transcriptStatus: 'failed',
          transcriptStatusMessage: undefined,
          transcriptError: msg,
        });
        pushToast({ type: 'error', title: 'Transcript import failed', description: msg });
        return false;
      }
    },
    [patchMaterialStatus, pushToast, transcripts]
  );

  const savePasteTranscript = useCallback(
    async (
      materialId: string,
      sentences: Array<{
        sentenceId: string;
        japanese: string;
        hiragana: string;
        burmese: string;
        english?: string;
        startTime: number | null;
        endTime: number | null;
        timestampsAvailable: boolean;
        confidence?: number;
      }>,
      language: "ja" | "en" | "my" | "mixed",
    ): Promise<boolean> => {
      const mat = materialsRef.current.find((m) => m.id === materialId);
      if (!mat) return false;

      patchMaterialStatus(mat.id, {
        transcriptStatus: "saving",
        transcriptStatusMessage: "Saving transcript...",
      });

      try {
        const transcriptId = generateId("tr");
        const stored: TranscriptSentence[] = sentences.map((item, idx) => ({
          id: `${transcriptId}_${item.sentenceId}`,
          sentenceId: item.sentenceId,
          transcriptId,
          index: idx,
          startTime: item.startTime ?? null,
          endTime: item.endTime ?? null,
          timestampsAvailable: item.timestampsAvailable ?? false,
          japanese: item.japanese,
          hiragana: item.hiragana ?? "",
          romaji: "",
          burmese: item.burmese ?? "",
          ...(item.english ? { english: item.english } : {}),
          confidence: item.confidence,
        }));

        const transcript: Transcript = {
          id: transcriptId,
          materialId: mat.id,
          videoId: mat.videoId,
          language,
          timestampsAvailable: stored.some((s) => s.timestampsAvailable),
          isSample: false,
          sentences: stored,
          createdAt: new Date().toISOString(),
        };

        await db.saveTranscript(transcript);
        setTranscripts((prev) => [
          transcript,
          ...prev.filter((t) => t.materialId !== materialId),
        ]);

        const lastEnd =
          stored
            .slice()
            .reverse()
            .find((s) => typeof s.endTime === "number")?.endTime ?? 0;

        patchMaterialStatus(mat.id, {
          transcriptId,
          durationSeconds:
            mat.durationSeconds > 0
              ? mat.durationSeconds
              : lastEnd > 0
                ? Math.ceil(lastEnd)
                : 0,
          transcriptStatus: "completed",
          transcriptStatusMessage: `${stored.length} text sentences ready`,
          transcriptError: undefined,
        });

        pushToast({
          type: "success",
          title: "Transcript saved",
          description: `${mat.title} (${stored.length} sentences)`,
        });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to save transcript.";
        patchMaterialStatus(mat.id, {
          transcriptStatus: "failed",
          transcriptStatusMessage: undefined,
          transcriptError: msg,
        });
        pushToast({ type: "error", title: "Transcript save failed", description: msg });
        return false;
      }
    },
    [db, generateId, patchMaterialStatus, pushToast, setTranscripts, transcripts]
  );

  const createTranscriptMaterial = useCallback(async (title: string): Promise<LearningMaterial> => {
    const now = new Date().toISOString();
    const material: LearningMaterial = {
      id: generateId('mat'), title, sourceType: 'sample', sourceLabel: 'Subtitle Studio transfer',
      durationSeconds: 0, level: 'N4', isSample: false, lastPlayedPosition: 0, createdAt: now, lastAccessedAt: now,
    };
    await db.saveMaterial(material);
    setMaterials((prev) => {
      const next = [material, ...prev];
      materialsRef.current = next;
      return next;
    });
    setSelectedMaterialId(material.id);
    return material;
  }, []);

  const importExternalLink = useCallback(
    async (
      platform: 'youtube' | 'tiktok',
      url: string,
      customTitle: string,
      level: JLPTLevel,
      options?: { suppressSuccessToast?: boolean; videoTitle?: string | null; allowDuplicate?: boolean }
    ): Promise<LearningMaterial | null> => {
      const parsed = platform === 'youtube' ? parseYouTubeUrl(url) : parseTikTokUrl(url);
      if (!parsed.valid || !parsed.embedUrl) {
        pushToast({
          type: 'error',
          title: `${platform === 'youtube' ? 'YouTube' : 'TikTok'} link not supported`,
          description: parsed.error,
        });
        return null;
      }

      const existing = platform === 'youtube' && !options?.allowDuplicate && parsed.videoId
        ? materialsRef.current.find((material) => {
            if (material.sourceType !== 'youtube') return false;
            if (material.videoId) return material.videoId === parsed.videoId;
            if (!material.sourceUrl) return false;
            return parseYouTubeUrl(material.sourceUrl).videoId === parsed.videoId;
          })
        : undefined;
      if (existing) {
        setSelectedMaterialId(existing.id);
        if (!options?.suppressSuccessToast) {
          pushToast({
            type: 'info',
            title: 'YouTube video already in library',
            description: 'Opened the existing video without creating a duplicate.',
          });
        }
        return existing;
      }

      let fetchedTitle: string | null = null;
      let metadataUnavailable = false;
      if (platform === 'youtube' && parsed.canonicalUrl) {
        if (options && 'videoTitle' in options) {
          fetchedTitle = options.videoTitle ?? null;
        } else {
          try {
            const meta = await fetchYouTubeMetadata(parsed.canonicalUrl);
            fetchedTitle = meta.title;
          } catch (error) {
            if (
              error instanceof YouTubeMetadataRequestError &&
              (error.code === 'YOUTUBE_METADATA_INVALID_RESPONSE' || error.code === 'INVALID_YOUTUBE_URL')
            ) {
              pushToast({
                type: 'error',
                title: 'YouTube metadata invalid',
                description: error.message,
              });
              return null;
            }
            metadataUnavailable = true;
            fetchedTitle = null;
          }
        }
      }

      const now = new Date().toISOString();
      const resolvedTitle =
        customTitle.trim() ||
        fetchedTitle ||
        (platform === 'youtube' ? 'YouTube video' : 'TikTok Japanese Study Clip');

      const material: LearningMaterial = {
        id: generateId('mat'),
        title: resolvedTitle,
        sourceType: platform,
        sourceLabel: `${platform === 'youtube' ? 'YouTube Official Player' : 'TikTok Official Embed'}`,
        sourceUrl: parsed.canonicalUrl,
        embedUrl: parsed.embedUrl,
        videoId: parsed.videoId,
        videoTitle: fetchedTitle ?? undefined,
        transcriptStatus: 'idle',
        durationSeconds: 0,
        level,
        isSample: false,
        lastPlayedPosition: 0,
        createdAt: now,
        lastAccessedAt: now,
      };

      await db.saveMaterial(material);
      setMaterials((prev) => {
        const next = [material, ...prev];
        materialsRef.current = next;
        return next;
      });
      setSelectedMaterialId(material.id);

      if (!options?.suppressSuccessToast) pushToast({
        type: platform === 'youtube' && metadataUnavailable ? 'warning' : 'success',
        title: platform === 'youtube'
          ? metadataUnavailable ? 'YouTube video saved without metadata' : 'YouTube video imported'
          : 'Embed added to library',
        description:
          platform === 'youtube'
            ? metadataUnavailable
              ? 'The validated video ID and URL were saved. Metadata can be retried later.'
              : 'Official YouTube player linked. Upload an .SRT, .VTT, or .TXT file for synced study.'
            : 'Official player linked.',
      });
      return material;
    },
    [pushToast]
  );

  const updateMaterialPosition = useCallback(async (materialId: string, positionSeconds: number) => {
    setMaterials((prev) => {
      const updated = prev.map((m) =>
        m.id === materialId
          ? { ...m, lastPlayedPosition: positionSeconds, lastAccessedAt: new Date().toISOString() }
          : m
      );
      const target = updated.find((m) => m.id === materialId);
      if (target) {
        void db.saveMaterial(target);
      }
      return updated;
    });
  }, []);

  const deleteMaterial = useCallback(
    async (materialId: string) => {
      const deleted = await db.deleteMaterial(materialId);
      if (deleted.serverMediaKey) {
        void deleteServerMedia(deleted.serverMediaKey);
      }
      setMaterials((prev) => {
        const next = prev.filter((m) => m.id !== materialId);
        if (selectedMaterialId === materialId) {
          setSelectedMaterialId(next[0]?.id ?? null);
        }
        return next;
      });
      setTranscripts((prev) => prev.filter((t) => t.materialId !== materialId));
      pushToast({ type: 'info', title: 'Material removed' });
    },
    [pushToast, selectedMaterialId]
  );

  const bumpStreakIfNeeded = (current: LearningProgress, today: string): LearningProgress => {
    if (current.lastActiveDate === today) return current;
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const yStr = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;
    const nextStreak = current.lastActiveDate === yStr ? current.streakDays + 1 : 1;
    return {
      ...current,
      streakDays: nextStreak,
      lastActiveDate: today,
    };
  };

  const addListeningTime = useCallback(async (seconds: number, materialId?: string) => {
    if (seconds <= 0) return;
    const today = getTodayDateString();
    setProgress((prev) => {
      const base = bumpStreakIfNeeded(prev, today);
      const next: LearningProgress = {
        ...base,
        todayDate: today,
        totalListeningSeconds: base.totalListeningSeconds + seconds,
        todayListeningSeconds:
          base.todayDate === today ? base.todayListeningSeconds + seconds : seconds,
      };
      void db.saveProgress(next);
      return next;
    });

    const session: PracticeSession = {
      id: generateId('sess'),
      type: 'listening',
      materialId,
      durationSeconds: seconds,
      itemsCompleted: 1,
      date: today,
      createdAt: new Date().toISOString(),
    };
    await db.savePracticeSession(session);
    setPracticeSessions((prev) => [session, ...prev]);
  }, []);

  const recordPracticeCount = useCallback(
    async (mode: 'speaking' | 'shadowing', durationSeconds = 10, materialId?: string) => {
      const today = getTodayDateString();
      setProgress((prev) => {
        const base = bumpStreakIfNeeded(prev, today);
        const next: LearningProgress = {
          ...base,
          todayDate: today,
          speakingPracticeCount:
            mode === 'speaking' ? base.speakingPracticeCount + 1 : base.speakingPracticeCount,
          shadowingPracticeCount:
            mode === 'shadowing' ? base.shadowingPracticeCount + 1 : base.shadowingPracticeCount,
          todaySpeakingCount:
            mode === 'speaking'
              ? (base.todayDate === today ? base.todaySpeakingCount : 0) + 1
              : base.todaySpeakingCount,
          todayShadowingCount:
            mode === 'shadowing'
              ? (base.todayDate === today ? base.todayShadowingCount : 0) + 1
              : base.todayShadowingCount,
        };
        void db.saveProgress(next);
        return next;
      });

      const session: PracticeSession = {
        id: generateId('sess'),
        type: mode,
        materialId,
        durationSeconds,
        itemsCompleted: 1,
        date: today,
        createdAt: new Date().toISOString(),
      };
      await db.savePracticeSession(session);
      setPracticeSessions((prev) => [session, ...prev]);
    },
    []
  );

  const recordShadowingSession = useCallback(
    async (
      materialId: string,
      mode: ShadowingPracticeMode,
      sentencesPracticed: number,
      durationSeconds: number,
      lastSentenceIndex: number
    ) => {
      const now = new Date().toISOString();
      const session: ShadowingSession = {
        id: generateId('shad'),
        materialId,
        practiceMode: mode,
        sentencesPracticed,
        durationSeconds,
        lastSentenceIndex,
        createdAt: now,
      };
      await db.saveShadowingSession(session);
      setShadowingSessions((prev) => [session, ...prev]);
      patchMaterialStatus(materialId, { lastPracticedAt: now });
    },
    [patchMaterialStatus]
  );

  const saveRecording = useCallback(
    async (rec: Omit<SpeakingRecording, 'id' | 'createdAt'>): Promise<SpeakingRecording> => {
      const full: SpeakingRecording = {
        ...rec,
        id: generateId('rec'),
        createdAt: new Date().toISOString(),
      };
      await db.saveSpeakingRecording(full);
      setRecordings((prev) => [full, ...prev]);
      return full;
    },
    []
  );

  const deleteRecording = useCallback(
    async (id: string) => {
      await db.deleteSpeakingRecording(id);
      setRecordings((prev) => prev.filter((r) => r.id !== id));
      pushToast({ type: 'info', title: 'Recording deleted' });
    },
    [pushToast]
  );

  const saveVocabulary = useCallback(
    async (
      entry: Omit<VocabularyEntry, 'id' | 'dateAdded' | 'reviewCount' | 'isSample'> & {
        id?: string;
        reviewCount?: number;
        isSample?: boolean;
        dateAdded?: string;
      }
    ) => {
      const isEdit = Boolean(entry.id);
      const full: VocabularyEntry = {
        ...entry,
        id: entry.id ?? generateId('vocab'),
        dateAdded: entry.dateAdded ?? getTodayDateString(),
        reviewCount: entry.reviewCount ?? 0,
        isSample: entry.isSample ?? false,
      };
      await db.saveVocabularyEntry(full);

      setVocabulary((prev) => {
        const nextList = isEdit
          ? prev.map((v) => (v.id === full.id ? full : v))
          : [full, ...prev];
        const learnedTotal = nextList.filter((v) => v.learned).length;
        const today = getTodayDateString();
        setProgress((p) => {
          const updated: LearningProgress = {
            ...bumpStreakIfNeeded(p, today),
            vocabularyLearnedCount: learnedTotal,
            todayVocabularyCount: isEdit ? p.todayVocabularyCount : p.todayVocabularyCount + 1,
          };
          void db.saveProgress(updated);
          return updated;
        });
        return nextList;
      });

      pushToast({
        type: 'success',
        title: isEdit ? 'Vocabulary updated' : 'Saved to Vocabulary Studio',
        description: full.word,
      });
    },
    [pushToast]
  );

  const toggleVocabLearned = useCallback(async (id: string) => {
    setVocabulary((prev) => {
      const nextList = prev.map((v) => (v.id === id ? { ...v, learned: !v.learned } : v));
      const changed = nextList.find((v) => v.id === id);
      if (changed) {
        void db.saveVocabularyEntry(changed);
      }
      const learnedTotal = nextList.filter((v) => v.learned).length;
      setProgress((p) => {
        const updated = { ...p, vocabularyLearnedCount: learnedTotal };
        void db.saveProgress(updated);
        return updated;
      });
      return nextList;
    });
  }, []);

  const markVocabReviewed = useCallback(async (id: string) => {
    const today = getTodayDateString();
    setVocabulary((prev) => {
      const nextList = prev.map((v) =>
        v.id === id ? { ...v, reviewCount: v.reviewCount + 1 } : v
      );
      const changed = nextList.find((v) => v.id === id);
      if (changed) {
        void db.saveVocabularyEntry(changed);
      }
      return nextList;
    });
    setProgress((p) => {
      const updated: LearningProgress = {
        ...bumpStreakIfNeeded(p, today),
        todayVocabularyCount: p.todayVocabularyCount + 1,
      };
      void db.saveProgress(updated);
      return updated;
    });
  }, []);

  const deleteVocabulary = useCallback(
    async (id: string) => {
      await db.deleteVocabularyEntry(id);
      setVocabulary((prev) => {
        const nextList = prev.filter((v) => v.id !== id);
        const learnedTotal = nextList.filter((v) => v.learned).length;
        setProgress((p) => {
          const updated = { ...p, vocabularyLearnedCount: learnedTotal };
          void db.saveProgress(updated);
          return updated;
        });
        return nextList;
      });
      pushToast({ type: 'info', title: 'Vocabulary entry deleted' });
    },
    [pushToast]
  );

  const appendKaiwaMessage = useCallback(
    async (
      mode: KaiwaMode,
      level: KaiwaLevel,
      message: Omit<ConversationMessage, 'id' | 'createdAt'>
    ): Promise<{ sessionId: string; messageId: string }> => {
      const now = new Date().toISOString();
      const fullMessage: ConversationMessage = {
        ...message,
        id: generateId('msg'),
        createdAt: now,
      };

      const existing = conversationsRef.current.find(
        (c) => c.mode === mode && c.level === level
      );
      const target: ConversationHistorySession = existing
        ? {
            ...existing,
            messages: [...existing.messages, fullMessage],
            updatedAt: now,
          }
        : {
            id: generateId('kaiwa'),
            mode,
            level,
            messages: [fullMessage],
            updatedAt: now,
          };

      const nextList = existing
        ? [target, ...conversationsRef.current.filter((c) => c.id !== existing.id)]
        : [target, ...conversationsRef.current];

      conversationsRef.current = nextList;
      setConversations(nextList);
      await db.saveConversationSession(target);

      return { sessionId: target.id, messageId: fullMessage.id };
    },
    []
  );

  const updateKaiwaMessage = useCallback(
    async (
      sessionId: string,
      messageId: string,
      patch: Partial<ConversationMessage>
    ) => {
      setConversations((prev) => {
        const target = prev.find((c) => c.id === sessionId);
        if (!target) return prev;
        const updatedSession: ConversationHistorySession = {
          ...target,
          messages: target.messages.map((m) =>
            m.id === messageId ? { ...m, ...patch } : m
          ),
        };
        void db.saveConversationSession(updatedSession);
        return prev.map((c) => (c.id === sessionId ? updatedSession : c));
      });
    },
    []
  );

  const clearKaiwaSession = useCallback(
    async (sessionId: string) => {
      await db.deleteConversationSession(sessionId);
      setConversations((prev) => prev.filter((c) => c.id !== sessionId));
      pushToast({ type: 'info', title: 'Conversation history cleared' });
    },
    [pushToast]
  );

  const saveSubtitleProject = useCallback(async (project: SubtitleProject) => {
    await db.saveSubtitleProject(project);
    setSubtitleProjects((prev) => {
      const exists = prev.some((p) => p.id === project.id);
      const next = exists
        ? prev.map((p) => (p.id === project.id ? project : p))
        : [project, ...prev];
      return [...next].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    });
  }, []);

  const deleteSubtitleProject = useCallback(
    async (id: string) => {
      await db.deleteSubtitleProject(id);
      setSubtitleProjects((prev) => prev.filter((p) => p.id !== id));
      pushToast({ type: 'info', title: 'Subtitle project removed' });
    },
    [pushToast]
  );

  const getStorageStats = useCallback(() => db.getStorageStats(), []);
  const exportBackup = useCallback(() => db.exportMetadataBackup(), []);
  const exportFullBackup = useCallback(
    (onProgress?: (evt: BackupProgressEvent) => void) => db.exportFullBackup(onProgress),
    []
  );
  const inspectFullBackup = useCallback(
    (file: File, onProgress?: (evt: BackupProgressEvent) => void) =>
      db.inspectFullBackupFile(file, onProgress),
    []
  );
  const restoreFullBackup = useCallback(
    async (
      inspection: BackupInspectionResult,
      mode: RestoreMode,
      options?: {
        onSafetyBackupReady?: (safetyBackup: BackupExportResult) => void;
        onProgress?: (evt: BackupProgressEvent) => void;
      }
    ): Promise<RestoreVerificationReport> => {
      const report = await db.restoreFromValidatedBackup(inspection, mode, options);
      await hydrateFromDb({ skipSeed: true });
      return report;
    },
    [hydrateFromDb]
  );

  const clearRecordings = useCallback(async () => {
    await db.clearSpeakingRecordings();
    setRecordings([]);
    pushToast({ type: 'info', title: 'Voice recordings cleared' });
  }, [pushToast]);

  const resetSettings = useCallback(async () => {
    const fresh = await db.resetSettingsOnly();
    setSettings(fresh);
    pushToast({ type: 'success', title: 'Settings restored to defaults' });
  }, [pushToast]);

  const resetAllData = useCallback(async () => {
    await db.resetAllDataAndReseed();
    await hydrateFromDb();
    pushToast({ type: 'info', title: 'Workspace reset to clean defaults' });
  }, [hydrateFromDb, pushToast]);

  const reloadFromDatabase = useCallback(async () => {
    await hydrateFromDb({ skipSeed: true });
  }, [hydrateFromDb]);

  const openMaterialInStudio = useCallback(
    (materialId: string, destination: 'listening' | 'shadowing') => {
      setSelectedMaterialId(materialId);
      if (destination === 'listening') {
        setActiveTab('listening');
      } else {
        setShadowingMaterialSelected(true);
        setPracticeMode('shadowing');
        setActiveTab('practice');
      }
    },
    []
  );

  return (
    <NihongoStoreContext.Provider
      value={{
        isReady,
        loadError,
        activeTab,
        setActiveTab,
        practiceMode,
        setPracticeMode,
        selectedMaterialId,
        setSelectedMaterialId,
        subtitleTransfer,
        sendSubtitleToListening,
        clearSubtitleTransfer,
        shadowingMaterialSelected,
        setShadowingMaterialSelected,
        settings,
        updateSettings,
        toggleTheme,
        materials,
        transcripts,
        vocabulary,
        recordings,
        practiceSessions,
        shadowingSessions,
        progress,
        conversations,
        subtitleProjects,
        getMaterialAudioUrl,
        importAudioFile,
        retryTranscription,
        cancelTranscription,
        relinkMediaFile,
        importSubtitleFileForMaterial,
        savePasteTranscript,
        createTranscriptMaterial,
        importExternalLink,
        updateMaterialPosition,
        deleteMaterial,
        addListeningTime,
        recordPracticeCount,
        recordShadowingSession,
        saveRecording,
        deleteRecording,
        saveVocabulary,
        toggleVocabLearned,
        markVocabReviewed,
        deleteVocabulary,
        appendKaiwaMessage,
        updateKaiwaMessage,
        clearKaiwaSession,
        saveSubtitleProject,
        deleteSubtitleProject,
        getStorageStats,
        exportBackup,
        exportFullBackup,
        inspectFullBackup,
        restoreFullBackup,
        clearRecordings,
        resetSettings,
        resetAllData,
        reloadFromDatabase,
        openMaterialInStudio,
      }}
    >
      {children}
    </NihongoStoreContext.Provider>
  );
}

export function useNihongoStore() {
  const ctx = useContext(NihongoStoreContext);
  if (!ctx) {
    throw new Error('useNihongoStore must be used within NihongoStoreProvider');
  }
  return ctx;
}
