import {
  AlertCircle,
  CheckCircle2,
  Database,
  Download,
  FileCheck2,
  HardDriveDownload,
  Loader2,
  LogIn,
  LogOut,
  Moon,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Trash2,
  Upload,
  User,
  UserCheck,
  UserPlus,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { CloudSyncPanel } from '../../components/sync/CloudSyncPanel';
import { DataMigrationPanel } from '../../components/sync/DataMigrationPanel';
import { ConfirmDialog } from '../../components/ui/ConfirmDialog';
import { SectionHeader } from '../../components/ui/SectionHeader';
import { notifyMigrationBackupVerified } from '../../hooks/useDataMigration';
import {
  ALL_STORE_NAMES,
  BackupExportResult,
  BackupInspectionResult,
  BackupProgressEvent,
  RestoreMode,
  RestoreVerificationReport,
} from '../../database/backupEngine';
import { StorageStats } from '../../database/db';
import { useAuth } from '../../hooks/useAuth';
import { useNihongoStore } from '../../hooks/useNihongoStore';
import { useToast } from '../../hooks/useToast';
import { JapaneseLevel } from '../../types';
import { formatBytes } from '../../utils/format';

function downloadBackupBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const LEVELS: JapaneseLevel[] = [
  'Beginner',
  'JLPT N5',
  'JLPT N4',
  'JLPT N3',
  'JLPT N2',
  'JLPT N1',
];

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

export function SettingsPage() {
  const {
    settings,
    updateSettings,
    toggleTheme,
    getStorageStats,
    exportBackup,
    exportFullBackup,
    inspectFullBackup,
    restoreFullBackup,
    clearRecordings,
    resetSettings,
    resetAllData,
    setActiveTab,
  } = useNihongoStore();
  const {
    isAuthenticated,
    user: authUser,
    session: authSession,
    storageBackend,
    setAuthMode,
    logout: authLogout,
  } = useAuth();
  const { pushToast } = useToast();

  const [stats, setStats] = useState<StorageStats | null>(null);
  const [confirmAction, setConfirmAction] = useState<
    null | 'recordings' | 'settings' | 'all' | 'full-replace'
  >(null);

  // Full Database Backup state
  const [isExportingFull, setIsExportingFull] = useState(false);
  const [backupProgress, setBackupProgress] = useState<BackupProgressEvent | null>(null);
  const [lastBackupResult, setLastBackupResult] = useState<BackupExportResult | null>(null);
  const [backupNotice, setBackupNotice] = useState<{
    type: 'success' | 'error';
    title: string;
    detail: string;
  } | null>(null);

  // Restore Database state
  const restoreInputRef = useRef<HTMLInputElement | null>(null);
  const [isInspectingBackup, setIsInspectingBackup] = useState(false);
  const [isRestoringBackup, setIsRestoringBackup] = useState(false);
  const [restoreProgress, setRestoreProgress] = useState<BackupProgressEvent | null>(null);
  const [inspection, setInspection] = useState<BackupInspectionResult | null>(null);
  const [restoreMode, setRestoreMode] = useState<RestoreMode>('safe-merge');
  const [showStoreBreakdown, setShowStoreBreakdown] = useState(false);
  const [restoreReport, setRestoreReport] = useState<RestoreVerificationReport | null>(null);
  const [restoreNotice, setRestoreNotice] = useState<{
    type: 'success' | 'error';
    title: string;
    detail: string;
  } | null>(null);

  const loadStats = async () => {
    const s = await getStorageStats();
    setStats(s);
  };

  useEffect(() => {
    void loadStats();
  }, []);

  const handleExportBackup = async () => {
    const json = await exportBackup();
    const blob = new Blob([json], { type: 'application/json' });
    downloadBackupBlob(
      blob,
      `nihongo-studio-backup-${new Date().toISOString().slice(0, 10)}.json`
    );
    pushToast({
      type: 'success',
      title: 'Metadata backup exported',
      description: 'Vocabulary, transcripts, progress, and settings downloaded as JSON.',
    });
  };

  const handleDownloadFullBackup = async () => {
    if (isExportingFull || isRestoringBackup) return;
    setIsExportingFull(true);
    setBackupNotice(null);
    setBackupProgress({
      phase: 'reading_stores',
      percent: 0,
      message: 'Starting full database backup...',
      recordsProcessed: 0,
      totalRecords: 0,
      binaryFilesProcessed: 0,
    });

    try {
      const result = await exportFullBackup((evt) => {
        setBackupProgress(evt);
      });
      setLastBackupResult(result);
      notifyMigrationBackupVerified(result);
      downloadBackupBlob(result.blob, result.fileName);
      setBackupNotice({
        type: 'success',
        title: `Downloaded ${result.fileName}`,
        detail: `${result.totalRecords} records across 12 stores, ${result.totalBinaryFiles} binary file(s) (${formatBytes(
          result.fileSizeBytes
        )}), SHA-256 verified.`,
      });
      pushToast({
        type: 'success',
        title: 'Full database backup downloaded',
        description: `${result.fileName} (${formatBytes(result.fileSizeBytes)})`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to generate full database backup.';
      setBackupNotice({
        type: 'error',
        title: 'Full backup failed',
        detail: msg,
      });
      pushToast({
        type: 'error',
        title: 'Full backup failed',
        description: msg,
      });
    } finally {
      setIsExportingFull(false);
    }
  };

  const handleSelectRestoreFile = async (file: File | null) => {
    if (!file) return;
    setIsInspectingBackup(true);
    setRestoreNotice(null);
    setRestoreReport(null);
    // Always default safely back to Safe Merge whenever loading a new backup file
    setRestoreMode('safe-merge');
    setRestoreProgress({
      phase: 'validating_file',
      percent: 0,
      message: `Inspecting ${file.name}...`,
      recordsProcessed: 0,
      totalRecords: 0,
      binaryFilesProcessed: 0,
    });

    try {
      const res = await inspectFullBackup(file, (evt) => {
        setRestoreProgress(evt);
      });
      setInspection(res);
      if (!res.valid) {
        setRestoreNotice({
          type: 'error',
          title: 'Backup validation failed',
          detail: res.errors[0] || 'Backup file is incompatible or corrupted.',
        });
        pushToast({
          type: 'error',
          title: 'Backup validation failed',
          description: res.errors[0] || 'Please choose a valid Nihongo Studio full backup.',
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to inspect backup file.';
      setInspection(null);
      setRestoreNotice({
        type: 'error',
        title: 'Unable to inspect backup file',
        detail: msg,
      });
      pushToast({
        type: 'error',
        title: 'Backup inspection error',
        description: msg,
      });
    } finally {
      setIsInspectingBackup(false);
    }
  };

  const executeRestore = async (mode: RestoreMode) => {
    if (!inspection?.valid || isRestoringBackup) return;
    setIsRestoringBackup(true);
    setRestoreNotice(null);
    setRestoreReport(null);
    setRestoreProgress({
      phase: mode === 'full-replace' ? 'creating_safety_backup' : 'writing_stores',
      percent: 5,
      message:
        mode === 'full-replace'
          ? 'Creating mandatory pre-restore safety backup...'
          : 'Applying Safe Merge to IndexedDB...',
      recordsProcessed: 0,
      totalRecords: inspection.metadata?.totalRecords ?? 0,
      binaryFilesProcessed: 0,
    });

    try {
      const report = await restoreFullBackup(inspection, mode, {
        onSafetyBackupReady: (safetyBackup) => {
          downloadBackupBlob(safetyBackup.blob, safetyBackup.fileName);
        },
        onProgress: (evt) => {
          setRestoreProgress(evt);
        },
      });

      setRestoreReport(report);
      setInspection(null);
      setShowStoreBreakdown(false);
      await loadStats();
      // Reset mode back to safe-merge after any operation
      setRestoreMode('safe-merge');

      const totalInserted = ALL_STORE_NAMES.reduce(
        (sum, s) => sum + (report.perStoreCounts[s]?.inserted ?? 0),
        0
      );
      const totalSkipped = ALL_STORE_NAMES.reduce(
        (sum, s) => sum + (report.perStoreCounts[s]?.skipped ?? 0),
        0
      );

      setRestoreNotice({
        type: 'success',
        title:
          mode === 'safe-merge'
            ? 'Safe Merge completed & verified'
            : 'Full Replace completed & verified',
        detail:
          mode === 'safe-merge'
            ? `Inserted ${totalInserted} new record(s) and preserved ${totalSkipped} existing conflict(s). All 12 stores and binary Blobs verified.`
            : `All 12 stores restored (${totalInserted} records, ${
                report.blobChecks.audioFilesValid + report.blobChecks.speakingRecordingsValid
              } Blobs verified). Pre-restore safety backup saved as ${report.safetyBackupFileName}.`,
      });

      pushToast({
        type: 'success',
        title:
          mode === 'safe-merge' ? 'Safe Merge restore complete' : 'Full Replace restore complete',
        description: `${totalInserted} record${totalInserted === 1 ? '' : 's'} restored and verified across 12 IndexedDB stores.`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Restore failed.';
      setRestoreNotice({
        type: 'error',
        title: 'Restore failed safely',
        detail: msg,
      });
      pushToast({
        type: 'error',
        title: 'Restore aborted',
        description: msg,
      });
    } finally {
      setIsRestoringBackup(false);
    }
  };

  return (
    <div className="space-y-8 max-w-4xl">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-[#172033] dark:text-slate-100">
          Settings
        </h1>
        <p className="mt-1 text-sm text-[#64748B] dark:text-slate-400">
          Personalize your Japanese profile, display scripts, audio playback, daily goals, and local storage.
        </p>
      </div>

      {/* Cloud Account & Authentication */}
      <section className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-[#2563EB]/10 dark:bg-[#38BDF8]/15 text-[#2563EB] dark:text-[#38BDF8] flex items-center justify-center shrink-0">
              {isAuthenticated ? <UserCheck className="w-5 h-5" /> : <ShieldCheck className="w-5 h-5" />}
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-[#172033] dark:text-slate-100">
                Cloud Account &amp; Session
              </h2>
              <p className="text-xs text-[#64748B] dark:text-slate-400 truncate">
                {isAuthenticated && authUser
                  ? `Signed in as ${authUser.displayName} (${authUser.email}) · ${
                      storageBackend === 'postgresql' ? 'PostgreSQL' : 'Preview Session'
                    }`
                  : 'Not signed in — working safely in local IndexedDB mode'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isAuthenticated && authSession ? (
              <>
                <button
                  type="button"
                  onClick={() => setActiveTab('account')}
                  className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold whitespace-nowrap shrink-0"
                >
                  <UserCheck className="w-4 h-4" />
                  <span>Manage Account &amp; Devices</span>
                </button>
                <button
                  type="button"
                  onClick={() => void authLogout()}
                  className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold whitespace-nowrap shrink-0"
                >
                  <LogOut className="w-4 h-4" />
                  <span>Sign Out</span>
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setAuthMode('login');
                    setActiveTab('account');
                  }}
                  className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold whitespace-nowrap shrink-0"
                >
                  <LogIn className="w-4 h-4" />
                  <span>Sign In</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAuthMode('register');
                    setActiveTab('account');
                  }}
                  className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold whitespace-nowrap shrink-0"
                >
                  <UserPlus className="w-4 h-4" />
                  <span>Create Account</span>
                </button>
              </>
            )}
          </div>
        </div>
      </section>

      {/* Cloud Sync & Multi-Device Synchronization */}
      <CloudSyncPanel />

      {/* Existing Data Migration & Compatibility Dashboard */}
      <DataMigrationPanel />

      {/* Profile & Learning Level */}
      <section className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 sm:p-6 space-y-5">
        <div className="flex items-center gap-3">
          <img
            src="/src/assets/images/avatar_learner_1797070436793.jpg"
            alt="Learner avatar"
            referrerPolicy="no-referrer"
            className="w-12 h-12 rounded-full object-cover bg-blue-100 dark:bg-slate-800"
          />
          <div>
            <h2 className="text-base font-semibold text-[#172033] dark:text-slate-100 flex items-center gap-2">
              <User className="w-4 h-4 text-[#2563EB] dark:text-[#38BDF8]" />
              <span>Learner Profile</span>
            </h2>
            <p className="text-xs text-[#64748B] dark:text-slate-400">
              Stored locally on your device
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
              Display Name
            </span>
            <input
              type="text"
              value={settings.learnerName}
              onChange={(e) => void updateSettings({ learnerName: e.target.value })}
              className="w-full h-11 px-3.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm"
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
              Japanese Level
            </span>
            <select
              value={settings.japaneseLevel}
              onChange={(e) =>
                void updateSettings({ japaneseLevel: e.target.value as JapaneseLevel })
              }
              className="w-full h-11 px-3.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm"
            >
              {LEVELS.map((lvl) => (
                <option key={lvl} value={lvl}>
                  {lvl}
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
              Translation Language
            </span>
            <select
              value={settings.preferredTranslationLanguage}
              onChange={(e) =>
                void updateSettings({
                  preferredTranslationLanguage: e.target.value as
                    | 'Burmese'
                    | 'English'
                    | 'Burmese & English',
                })
              }
              className="w-full h-11 px-3.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm"
            >
              <option value="Burmese">Burmese (Default)</option>
              <option value="English">English</option>
              <option value="Burmese & English">Burmese &amp; English</option>
            </select>
          </label>
        </div>
      </section>

      {/* Appearance & Display Layers */}
      <section className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 sm:p-6 space-y-5">
        <SectionHeader
          title="Display & Theme"
          subtitle="Default scripts: Japanese + Hiragana + Romaji + Burmese"
        />

        <div className="flex items-center justify-between py-2 border-b border-slate-100 dark:border-slate-800/80">
          <div>
            <p className="text-sm font-medium text-[#172033] dark:text-slate-100">
              Theme Appearance
            </p>
            <p className="text-xs text-[#64748B] dark:text-slate-400">
              Switch between soft blue Light Mode and deep navy Dark Mode
            </p>
          </div>
          <button
            type="button"
            onClick={() => void toggleTheme()}
            className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-semibold"
          >
            {settings.theme === 'dark' ? (
              <>
                <Sun className="w-4 h-4 text-[#38BDF8]" />
                <span>Dark Mode</span>
              </>
            ) : (
              <>
                <Moon className="w-4 h-4 text-[#2563EB]" />
                <span>Light Mode</span>
              </>
            )}
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {(
            [
              { key: 'showJapanese', label: 'Japanese' },
              { key: 'showHiragana', label: 'Hiragana' },
              { key: 'showRomaji', label: 'Romaji' },
              { key: 'showBurmese', label: 'Burmese' },
            ] as const
          ).map((item) => {
            const active = settings.displayLayers[item.key];
            return (
              <button
                key={item.key}
                type="button"
                onClick={() =>
                  void updateSettings({
                    displayLayers: {
                      ...settings.displayLayers,
                      [item.key]: !active,
                    },
                  })
                }
                className={`min-h-[44px] px-3 py-2 rounded-xl text-xs font-semibold border transition-colors ${
                  active
                    ? 'bg-[#2563EB] text-white border-[#2563EB]'
                    : 'bg-[#F5F8FF] dark:bg-slate-800 text-[#64748B] dark:text-slate-400 border-slate-200 dark:border-slate-700'
                }`}
              >
                {item.label}: {active ? 'Shown' : 'Hidden'}
              </button>
            );
          })}
        </div>
      </section>

      {/* Audio & Daily Goals */}
      <section className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 sm:p-6 space-y-5">
        <SectionHeader
          title="Audio Preferences & Daily Goals"
          subtitle="Default playback speed and daily learning targets"
        />

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-2">
            <span className="block text-xs font-medium text-[#64748B] dark:text-slate-400">
              Default Playback Speed
            </span>
            <div className="flex flex-wrap gap-1.5">
              {SPEEDS.map((spd) => (
                <button
                  key={spd}
                  type="button"
                  onClick={() => void updateSettings({ defaultPlaybackSpeed: spd })}
                  className={`min-h-[38px] px-3 py-1.5 rounded-xl text-xs font-mono-tabular font-semibold ${
                    settings.defaultPlaybackSpeed === spd
                      ? 'bg-[#2563EB] text-white'
                      : 'bg-[#F5F8FF] dark:bg-slate-800 text-[#64748B] dark:text-slate-300'
                  }`}
                >
                  {spd}x
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <span className="block text-xs font-medium text-[#64748B] dark:text-slate-400">
              Transcript Auto-Scroll
            </span>
            <button
              type="button"
              onClick={() =>
                void updateSettings({ autoAdvanceTranscript: !settings.autoAdvanceTranscript })
              }
              className={`min-h-[38px] px-4 py-1.5 rounded-xl text-xs font-semibold border transition-colors ${
                settings.autoAdvanceTranscript
                  ? 'bg-[#2563EB] text-white border-[#2563EB]'
                  : 'bg-[#F5F8FF] dark:bg-slate-800 text-[#64748B] dark:text-slate-400 border-slate-200 dark:border-slate-700'
              }`}
            >
              {settings.autoAdvanceTranscript ? 'Follows Playback: On' : 'Follows Playback: Off'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
              Listen Goal (min)
            </span>
            <input
              type="number"
              min={1}
              max={300}
              value={settings.dailyGoals.listeningMinutes}
              onChange={(e) =>
                void updateSettings({
                  dailyGoals: {
                    ...settings.dailyGoals,
                    listeningMinutes: Math.max(1, Number(e.target.value) || 20),
                  },
                })
              }
              className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm tabular-nums"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
              Speaking Goal
            </span>
            <input
              type="number"
              min={1}
              max={200}
              value={settings.dailyGoals.speakingCount}
              onChange={(e) =>
                void updateSettings({
                  dailyGoals: {
                    ...settings.dailyGoals,
                    speakingCount: Math.max(1, Number(e.target.value) || 10),
                  },
                })
              }
              className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm tabular-nums"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
              Shadowing Goal
            </span>
            <input
              type="number"
              min={1}
              max={200}
              value={settings.dailyGoals.shadowingCount}
              onChange={(e) =>
                void updateSettings({
                  dailyGoals: {
                    ...settings.dailyGoals,
                    shadowingCount: Math.max(1, Number(e.target.value) || 8),
                  },
                })
              }
              className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm tabular-nums"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
              Vocabulary Goal
            </span>
            <input
              type="number"
              min={1}
              max={200}
              value={settings.dailyGoals.vocabularyCount}
              onChange={(e) =>
                void updateSettings({
                  dailyGoals: {
                    ...settings.dailyGoals,
                    vocabularyCount: Math.max(1, Number(e.target.value) || 12),
                  },
                })
              }
              className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm tabular-nums"
            />
          </label>
        </div>
      </section>

      {/* Full Database Backup & Safe Restore */}
      <section
        data-testid="full-backup-section"
        className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 sm:p-6 space-y-6"
      >
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-[#2563EB]/10 dark:bg-[#38BDF8]/15 text-[#2563EB] dark:text-[#38BDF8] flex items-center justify-center shrink-0">
              <HardDriveDownload className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-[#172033] dark:text-slate-100">
                Full Database Backup
              </h2>
              <p className="text-xs text-[#64748B] dark:text-slate-400">
                Complete portable snapshot of all 12 IndexedDB stores, audio &amp; voice Blobs, and SHA-256 checksums.
              </p>
            </div>
          </div>

          <button
            type="button"
            data-testid="download-full-backup-btn"
            disabled={isExportingFull || isRestoringBackup}
            onClick={() => void handleDownloadFullBackup()}
            className="min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-60 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
          >
            {isExportingFull ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Download className="w-4 h-4" />
            )}
            <span>{isExportingFull ? 'Building Backup...' : 'Download Full Backup'}</span>
          </button>
        </div>

        {(backupProgress || lastBackupResult) && (
          <div className="space-y-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 border border-slate-200/70 dark:border-slate-800 p-4">
            {backupProgress && (
              <div className="space-y-1.5" data-testid="full-backup-progress">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-[#172033] dark:text-slate-200">
                    {backupProgress.message}
                  </span>
                  <span className="font-mono-tabular font-semibold text-[#2563EB] dark:text-[#38BDF8]">
                    {backupProgress.percent}%
                  </span>
                </div>
                <div className="h-2 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                  <div
                    className="h-full bg-[#2563EB] dark:bg-[#38BDF8] transition-all duration-200"
                    style={{ width: `${backupProgress.percent}%` }}
                  />
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1">
              <div className="rounded-lg bg-white dark:bg-[#0F172A] border border-slate-200/70 dark:border-slate-800 p-3">
                <p className="text-[11px] font-medium text-[#64748B] dark:text-slate-400">
                  Records Processed
                </p>
                <p
                  data-testid="backup-records-count"
                  className="mt-1 text-sm font-bold tabular-nums text-[#172033] dark:text-slate-100"
                >
                  {lastBackupResult
                    ? `${lastBackupResult.totalRecords} / ${lastBackupResult.totalRecords}`
                    : `${backupProgress?.recordsProcessed ?? 0} / ${backupProgress?.totalRecords ?? 0}`}
                </p>
              </div>
              <div className="rounded-lg bg-white dark:bg-[#0F172A] border border-slate-200/70 dark:border-slate-800 p-3">
                <p className="text-[11px] font-medium text-[#64748B] dark:text-slate-400">
                  Binary Files Processed
                </p>
                <p
                  data-testid="backup-binary-count"
                  className="mt-1 text-sm font-bold tabular-nums text-[#172033] dark:text-slate-100"
                >
                  {lastBackupResult
                    ? `${lastBackupResult.totalBinaryFiles} (${formatBytes(
                        lastBackupResult.totalBinaryBytes
                      )})`
                    : `${backupProgress?.binaryFilesProcessed ?? 0}`}
                </p>
              </div>
              <div className="rounded-lg bg-white dark:bg-[#0F172A] border border-slate-200/70 dark:border-slate-800 p-3">
                <p className="text-[11px] font-medium text-[#64748B] dark:text-slate-400">
                  Backup File Size
                </p>
                <p
                  data-testid="backup-file-size"
                  className="mt-1 text-sm font-bold tabular-nums text-[#172033] dark:text-slate-100"
                >
                  {lastBackupResult ? formatBytes(lastBackupResult.fileSizeBytes) : 'Pending'}
                </p>
              </div>
              <div className="rounded-lg bg-white dark:bg-[#0F172A] border border-slate-200/70 dark:border-slate-800 p-3">
                <p className="text-[11px] font-medium text-[#64748B] dark:text-slate-400">
                  SHA-256 Digest
                </p>
                <p
                  data-testid="backup-checksum-preview"
                  className="mt-1 text-xs font-mono font-semibold text-[#172033] dark:text-slate-100 truncate"
                  title={lastBackupResult?.overallChecksum}
                >
                  {lastBackupResult ? `${lastBackupResult.overallChecksum.slice(0, 14)}…` : 'Pending'}
                </p>
              </div>
            </div>
          </div>
        )}

        {backupNotice && (
          <div
            role={backupNotice.type === 'error' ? 'alert' : 'status'}
            data-testid="full-backup-notice"
            className={`rounded-xl p-3.5 border flex items-start gap-2.5 text-xs ${
              backupNotice.type === 'success'
                ? 'bg-emerald-50/80 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900/60 text-emerald-900 dark:text-emerald-200'
                : 'bg-red-50/80 dark:bg-red-950/30 border-red-200 dark:border-red-900/60 text-red-900 dark:text-red-200'
            }`}
          >
            {backupNotice.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
            )}
            <div>
              <p className="font-semibold">{backupNotice.title}</p>
              <p className="mt-0.5 opacity-90">{backupNotice.detail}</p>
            </div>
          </div>
        )}

        {/* Safe Restore Subsection */}
        <div className="pt-5 border-t border-slate-100 dark:border-slate-800/80 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-[#172033] dark:text-slate-100">
                Restore Database
              </h3>
              <p className="text-xs text-[#64748B] dark:text-slate-400">
                Select a Nihongo Studio full backup (.json) to validate SHA-256 checksums, binary Blobs, and compatibility before restoring.
              </p>
            </div>

            <label className="min-h-[42px] inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 hover:bg-slate-200/70 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-xs font-semibold text-[#172033] dark:text-slate-100 cursor-pointer whitespace-nowrap shrink-0">
              {isInspectingBackup ? (
                <Loader2 className="w-4 h-4 animate-spin text-[#2563EB]" />
              ) : (
                <Upload className="w-4 h-4 text-[#2563EB] dark:text-[#38BDF8]" />
              )}
              <span>{isInspectingBackup ? 'Validating...' : 'Choose Backup File'}</span>
              <input
                ref={restoreInputRef}
                data-testid="restore-file-input"
                type="file"
                accept=".json,application/json"
                disabled={isInspectingBackup || isRestoringBackup}
                onClick={(e) => {
                  (e.currentTarget as HTMLInputElement).value = '';
                }}
                onChange={(e) => {
                  const f = e.currentTarget.files?.[0] ?? null;
                  void handleSelectRestoreFile(f);
                }}
                className="sr-only"
              />
            </label>
          </div>

          {restoreProgress && (isInspectingBackup || isRestoringBackup) && (
            <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 border border-slate-200/70 dark:border-slate-800 p-3.5 space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-[#172033] dark:text-slate-200">
                  {restoreProgress.message}
                </span>
                <span className="font-mono-tabular font-semibold text-[#2563EB] dark:text-[#38BDF8]">
                  {restoreProgress.percent}%
                </span>
              </div>
              <div className="h-2 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-[#2563EB] dark:bg-[#38BDF8] transition-all duration-200"
                  style={{ width: `${restoreProgress.percent}%` }}
                />
              </div>
            </div>
          )}

          {inspection && !inspection.valid && (
            <div
              role="alert"
              data-testid="restore-validation-errors"
              className="rounded-xl bg-red-50/80 dark:bg-red-950/30 border border-red-200 dark:border-red-900/60 p-4 space-y-2 text-xs text-red-900 dark:text-red-200"
            >
              <div className="flex items-center gap-2 font-semibold">
                <ShieldAlert className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                <span>Restore Blocked — Validation Failed ({inspection.fileName})</span>
              </div>
              <ul className="list-disc pl-5 space-y-1">
                {inspection.errors.map((err, idx) => (
                  <li key={idx}>{err}</li>
                ))}
              </ul>
            </div>
          )}

          {inspection?.valid && inspection.metadata && (
            <div
              data-testid="restore-inspection-summary"
              className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 border border-slate-200/80 dark:border-slate-800 p-4 space-y-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-start gap-2.5">
                  <ShieldCheck className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                  <div>
                    <p className="text-xs font-semibold text-[#172033] dark:text-slate-100">
                      Backup Verified · {inspection.fileName}
                    </p>
                    <p className="mt-0.5 text-[11px] text-[#64748B] dark:text-slate-400 tabular-nums">
                      {inspection.metadata.dbName} v{inspection.metadata.dbVersion} ·{' '}
                      {inspection.metadata.totalRecords} records ·{' '}
                      {inspection.metadata.totalBinaryFiles} binary files (
                      {formatBytes(inspection.metadata.totalBinaryBytes)}) · Exported{' '}
                      {new Date(inspection.metadata.exportedAt).toLocaleString()}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setShowStoreBreakdown((v) => !v)}
                  className="text-xs font-semibold text-[#2563EB] dark:text-[#38BDF8] hover:underline whitespace-nowrap shrink-0"
                >
                  {showStoreBreakdown ? 'Hide 12-Store Breakdown' : 'View 12-Store Breakdown'}
                </button>
              </div>

              {inspection.warnings.length > 0 && (
                <div className="rounded-lg bg-amber-50/90 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/60 p-3 text-xs text-amber-900 dark:text-amber-200 space-y-1">
                  {inspection.warnings.map((w, idx) => (
                    <p key={idx}>{w}</p>
                  ))}
                </div>
              )}

              {showStoreBreakdown && (
                <div className="overflow-x-auto rounded-lg border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-[#0F172A]">
                  <table className="w-full text-left text-xs tabular-nums">
                    <thead className="border-b border-slate-200/80 dark:border-slate-800 text-[#64748B] dark:text-slate-400">
                      <tr>
                        <th className="py-2 px-3 font-medium">Object Store</th>
                        <th className="py-2 px-3 font-medium text-right">Incoming</th>
                        <th className="py-2 px-3 font-medium text-right">Existing</th>
                        <th className="py-2 px-3 font-medium text-right">New</th>
                        <th className="py-2 px-3 font-medium text-right">Conflicts</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                      {inspection.perStore.map((row) => (
                        <tr key={row.store}>
                          <td className="py-1.5 px-3 font-mono text-[11px] text-[#172033] dark:text-slate-200">
                            {row.store}
                          </td>
                          <td className="py-1.5 px-3 text-right">{row.incomingCount}</td>
                          <td className="py-1.5 px-3 text-right">{row.existingCount}</td>
                          <td className="py-1.5 px-3 text-right font-semibold text-emerald-700 dark:text-emerald-400">
                            {row.newCount}
                          </td>
                          <td className="py-1.5 px-3 text-right text-amber-700 dark:text-amber-400">
                            {row.duplicateIdCount + row.materialIdConflictCount}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="space-y-2.5">
                <p className="text-xs font-semibold text-[#172033] dark:text-slate-100">
                  Choose Restore Mode
                </p>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label
                    className={`rounded-xl border p-3.5 cursor-pointer transition-colors flex items-start gap-2.5 ${
                      restoreMode === 'safe-merge'
                        ? 'bg-white dark:bg-[#0F172A] border-[#2563EB] dark:border-[#38BDF8]'
                        : 'bg-white/60 dark:bg-[#0F172A]/50 border-slate-200 dark:border-slate-800'
                    }`}
                  >
                    <input
                      type="radio"
                      name="restore-mode"
                      value="safe-merge"
                      data-testid="restore-mode-safe-merge"
                      checked={restoreMode === 'safe-merge'}
                      onChange={() => setRestoreMode('safe-merge')}
                      className="mt-0.5 accent-[#2563EB]"
                    />
                    <div className="text-xs">
                      <p className="font-semibold text-[#172033] dark:text-slate-100">
                        Safe Merge (Recommended)
                      </p>
                      <p className="mt-0.5 text-[#64748B] dark:text-slate-400 leading-relaxed">
                        Keeps all existing data intact. Skips duplicate primary keys and transcript materialId conflicts.
                      </p>
                    </div>
                  </label>

                  <label
                    className={`rounded-xl border p-3.5 cursor-pointer transition-colors flex items-start gap-2.5 ${
                      restoreMode === 'full-replace'
                        ? 'bg-red-50/70 dark:bg-red-950/30 border-red-500 dark:border-red-600'
                        : 'bg-white/60 dark:bg-[#0F172A]/50 border-slate-200 dark:border-slate-800'
                    }`}
                  >
                    <input
                      type="radio"
                      name="restore-mode"
                      value="full-replace"
                      data-testid="restore-mode-full-replace"
                      checked={restoreMode === 'full-replace'}
                      onChange={() => setRestoreMode('full-replace')}
                      className="mt-0.5 accent-red-600"
                    />
                    <div className="text-xs">
                      <p className="font-semibold text-[#172033] dark:text-slate-100">
                        Full Replace (Overwrite)
                      </p>
                      <p className="mt-0.5 text-[#64748B] dark:text-slate-400 leading-relaxed">
                        Replaces all 12 stores with backup contents after saving an automatic pre-restore safety backup.
                      </p>
                    </div>
                  </label>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setInspection(null);
                    setRestoreNotice(null);
                    setRestoreMode('safe-merge');
                  }}
                  disabled={isRestoringBackup}
                  className="min-h-[40px] px-3.5 py-2 rounded-xl bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-medium text-[#64748B] dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 whitespace-nowrap shrink-0"
                >
                  Clear Selection
                </button>

                {restoreMode === 'safe-merge' ? (
                  <button
                    type="button"
                    data-testid="execute-safe-merge-btn"
                    disabled={isRestoringBackup}
                    onClick={() => void executeRestore('safe-merge')}
                    className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-60 text-white text-xs font-semibold whitespace-nowrap shrink-0"
                  >
                    {isRestoringBackup ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <FileCheck2 className="w-4 h-4" />
                    )}
                    <span>Restore (Safe Merge)</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid="open-full-replace-confirm-btn"
                    disabled={isRestoringBackup}
                    onClick={() => setConfirmAction('full-replace')}
                    className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-60 text-white text-xs font-semibold whitespace-nowrap shrink-0"
                  >
                    <ShieldAlert className="w-4 h-4" />
                    <span>Replace All Data...</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {restoreNotice && (
            <div
              role={restoreNotice.type === 'error' ? 'alert' : 'status'}
              data-testid="restore-notice"
              className={`rounded-xl p-3.5 border flex items-start gap-2.5 text-xs ${
                restoreNotice.type === 'success'
                  ? 'bg-emerald-50/80 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900/60 text-emerald-900 dark:text-emerald-200'
                  : 'bg-red-50/80 dark:bg-red-950/30 border-red-200 dark:border-red-900/60 text-red-900 dark:text-red-200'
              }`}
            >
              {restoreNotice.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
              )}
              <div>
                <p className="font-semibold">{restoreNotice.title}</p>
                <p className="mt-0.5 opacity-90">{restoreNotice.detail}</p>
              </div>
            </div>
          )}

          {restoreReport && (
            <div
              data-testid="restore-verification-report"
              className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 border border-slate-200/80 dark:border-slate-800 p-4 space-y-3 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-[#172033] dark:text-slate-100">
                  Post-Restore Integrity Report ·{' '}
                  {restoreReport.mode === 'safe-merge' ? 'Safe Merge' : 'Full Replace'}
                </span>
                <span className="font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums">
                  {restoreReport.verified ? '12 / 12 Stores Verified' : 'Verification Failed'}
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div className="rounded-lg bg-white dark:bg-[#0F172A] border border-slate-200/70 dark:border-slate-800 p-2.5">
                  <p className="text-[11px] text-[#64748B] dark:text-slate-400">Audio Blobs Verified</p>
                  <p className="mt-0.5 font-bold tabular-nums">
                    {restoreReport.blobChecks.audioFilesValid} /{' '}
                    {restoreReport.blobChecks.audioFilesChecked}
                  </p>
                </div>
                <div className="rounded-lg bg-white dark:bg-[#0F172A] border border-slate-200/70 dark:border-slate-800 p-2.5">
                  <p className="text-[11px] text-[#64748B] dark:text-slate-400">
                    Voice Recordings Verified
                  </p>
                  <p className="mt-0.5 font-bold tabular-nums">
                    {restoreReport.blobChecks.speakingRecordingsValid} /{' '}
                    {restoreReport.blobChecks.speakingRecordingsChecked}
                  </p>
                </div>
                <div className="rounded-lg bg-white dark:bg-[#0F172A] border border-slate-200/70 dark:border-slate-800 p-2.5">
                  <p className="text-[11px] text-[#64748B] dark:text-slate-400">Verified Binary Size</p>
                  <p className="mt-0.5 font-bold tabular-nums">
                    {formatBytes(restoreReport.blobChecks.totalVerifiedBytes)}
                  </p>
                </div>
              </div>

              {restoreReport.safetyBackupFileName && (
                <p className="text-[11px] text-[#64748B] dark:text-slate-400">
                  Pre-restore safety backup downloaded:{' '}
                  <span className="font-mono text-[#172033] dark:text-slate-200">
                    {restoreReport.safetyBackupFileName}
                  </span>
                </p>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Data Management & IndexedDB Storage Info */}
      <section className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 sm:p-6 space-y-5">
        <div className="flex items-center gap-2.5">
          <Database className="w-5 h-5 text-[#2563EB] dark:text-[#38BDF8]" />
          <div>
            <h2 className="text-base font-semibold text-[#172033] dark:text-slate-100">
              Local Storage &amp; Data Management
            </h2>
            <p className="text-xs text-[#64748B] dark:text-slate-400">
              IndexedDB local-first storage ready for future Capacitor Android filesystem integration
            </p>
          </div>
        </div>

        {stats && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 p-3.5">
              <p className="text-xs text-[#64748B] dark:text-slate-400">Estimated Usage</p>
              <p className="mt-1 text-base font-bold tabular-nums">
                {formatBytes(stats.estimatedUsageBytes)}
              </p>
            </div>
            <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 p-3.5">
              <p className="text-xs text-[#64748B] dark:text-slate-400">Imported Audio</p>
              <p className="mt-1 text-base font-bold tabular-nums">
                {stats.audioFilesCount} ({formatBytes(stats.audioBytesTotal)})
              </p>
            </div>
            <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 p-3.5">
              <p className="text-xs text-[#64748B] dark:text-slate-400">Voice Takes</p>
              <p className="mt-1 text-base font-bold tabular-nums">
                {stats.recordingsCount} ({formatBytes(stats.recordingsBytesTotal)})
              </p>
            </div>
            <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 p-3.5">
              <p className="text-xs text-[#64748B] dark:text-slate-400">Vocabulary Saved</p>
              <p className="mt-1 text-base font-bold tabular-nums">
                {stats.vocabularyCount} words
              </p>
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3 pt-1">
          <button
            type="button"
            onClick={() => void handleExportBackup()}
            className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold whitespace-nowrap shrink-0"
          >
            <Download className="w-4 h-4" />
            <span>Export JSON Backup</span>
          </button>

          <button
            type="button"
            onClick={() => setConfirmAction('recordings')}
            className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold whitespace-nowrap shrink-0"
          >
            <Trash2 className="w-4 h-4" />
            <span>Clear Voice Recordings</span>
          </button>

          <button
            type="button"
            onClick={() => setConfirmAction('settings')}
            className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold whitespace-nowrap shrink-0"
          >
            <RotateCcw className="w-4 h-4" />
            <span>Reset Settings</span>
          </button>

          <button
            type="button"
            onClick={() => setConfirmAction('all')}
            className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-950/60 text-xs font-semibold whitespace-nowrap shrink-0"
          >
            <Trash2 className="w-4 h-4" />
            <span>Reset All Workspace Data</span>
          </button>
        </div>
      </section>

      <ConfirmDialog
        open={confirmAction !== null}
        title={
          confirmAction === 'full-replace'
            ? 'Replace all local database records with this backup?'
            : confirmAction === 'recordings'
              ? 'Clear all saved voice recordings?'
              : confirmAction === 'settings'
                ? 'Reset preferences to defaults?'
                : 'Reset entire Nihongo Studio workspace?'
        }
        description={
          confirmAction === 'full-replace'
            ? 'All current data across all 12 IndexedDB stores (materials, audio files, vocabulary, recordings, progress, and conversations) will be replaced by the imported backup. A complete pre-restore safety backup will be downloaded first before any data changes.'
            : confirmAction === 'recordings'
              ? 'All saved speaking and shadowing recordings will be removed. Your vocabulary and imported materials remain safe.'
              : confirmAction === 'settings'
                ? 'Theme, playback speed, display script toggles, and daily goals will return to default values.'
                : 'All imported audio files, custom vocabulary, recordings, and conversation history will be wiped and restored to initial sample data.'
        }
        confirmLabel={
          confirmAction === 'full-replace'
            ? 'Save Safety Backup & Replace'
            : confirmAction === 'settings'
              ? 'Reset Settings'
              : 'Confirm Delete'
        }
        destructive={confirmAction !== 'settings'}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          const action = confirmAction;
          setConfirmAction(null);
          void (async () => {
            if (action === 'full-replace') {
              await executeRestore('full-replace');
              return;
            }
            if (action === 'recordings') await clearRecordings();
            if (action === 'settings') await resetSettings();
            if (action === 'all') await resetAllData();
            await loadStats();
          })();
        }}
      />
    </div>
  );
}
