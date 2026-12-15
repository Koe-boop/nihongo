import {
  AlertCircle,
  AlertTriangle,
  ArrowUpDown,
  CheckCircle2,
  DatabaseBackup,
  HardDrive,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
} from 'lucide-react';
import { useState } from 'react';
import { useDataMigration } from '../../hooks/useDataMigration';
import { useNihongoStore } from '../../hooks/useNihongoStore';
import { formatBytes } from '../../utils/format';

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function formatStageLabel(stage: string): string {
  switch (stage) {
    case 'assessing':
      return 'Assessing IndexedDB & Cloud';
    case 'verifying-backup':
      return 'Verifying safety backup';
    case 'planning':
      return 'Planning topological migration';
    case 'pulling-cloud':
      return 'Preserving cloud-only records';
    case 'uploading-media':
      return 'Uploading audio & voice blobs to R2';
    case 'uploading-records':
      return 'Migrating structured stores to PostgreSQL';
    case 'resolving-conflicts':
      return 'Awaiting user conflict decisions';
    case 'verifying-migration':
      return 'Verifying checksums & parity';
    case 'paused':
      return 'Paused cleanly at checkpoint';
    case 'completed':
      return 'Migration completed cleanly';
    case 'failed':
      return 'Stopped with recoverable errors';
    default:
      return 'Ready for pre-migration check';
  }
}

export function DataMigrationPanel() {
  const { setActiveTab } = useNihongoStore();
  const {
    isAuthenticated,
    userId,
    workspaceBinding,
    assessment,
    isAssessing,
    isBackingUp,
    isMigrating,
    isVerifying,
    progress,
    verification,
    errorMessage,
    runAssessment,
    createVerifiedSafetyBackup,
    setConflictChoice,
    startMigration,
    resumeMigration,
    retryFailedItems,
    pauseMigration,
    runVerification,
  } = useDataMigration();

  const [showStoreMatrix, setShowStoreMatrix] = useState(false);

  const backupVerified = Boolean(progress?.verifiedBackup?.verified);
  const canResume =
    progress?.status === 'paused' || progress?.status === 'awaiting-conflicts';
  const hasFailedItems = (progress?.failedItems.length ?? 0) > 0;
  const unresolvedConflictCount =
    assessment?.conflicts.filter((c) => c.choice === 'pending').length ?? 0;

  const progressTotal = progress?.totalRecordsToProcess ?? 0;
  const progressDone = progress?.processedRecords ?? 0;
  const progressPercent =
    progressTotal > 0
      ? Math.min(100, Math.round((progressDone / progressTotal) * 100))
      : progress?.status === 'completed'
        ? 100
        : 0;

  const statusText = (() => {
    if (!isAuthenticated) return 'Local-only mode';
    if (isMigrating) return 'Migrating data';
    if (progress?.status === 'completed') return 'Completed & synced';
    if (progress?.status === 'paused') return 'Paused checkpoint saved';
    if (progress?.status === 'awaiting-conflicts') return 'Awaiting conflict choice';
    if (progress?.status === 'failed') return 'Action required';
    return 'Assessment ready';
  })();

  return (
    <section
      data-testid="data-migration-panel"
      className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 sm:p-6 space-y-5"
    >
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
        <div className="flex items-start gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-[#2563EB]/10 dark:bg-[#38BDF8]/15 text-[#2563EB] dark:text-[#38BDF8] flex items-center justify-center shrink-0">
            <ArrowUpDown className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-[#172033] dark:text-slate-100">
              Data Migration &amp; Compatibility
            </h2>
            <p
              data-testid="migration-status-line"
              className="mt-0.5 text-xs text-[#64748B] dark:text-slate-400 tabular-nums"
            >
              {statusText} · nihongo_studio_db v3 (12 stores) · {formatStageLabel(progress?.stage ?? 'idle')}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            data-testid="migration-assess-btn"
            disabled={isAssessing || isMigrating}
            onClick={() => void runAssessment()}
            className="min-h-[42px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 hover:bg-slate-200/70 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-xs font-semibold text-[#172033] dark:text-slate-100 disabled:opacity-60 whitespace-nowrap shrink-0"
          >
            {isAssessing ? (
              <Loader2 className="w-4 h-4 animate-spin text-[#2563EB] dark:text-[#38BDF8]" />
            ) : (
              <RefreshCw className="w-4 h-4 text-[#2563EB] dark:text-[#38BDF8]" />
            )}
            <span>{isAssessing ? 'Assessing...' : 'Re-Assess Data'}</span>
          </button>

          {isAuthenticated && (
            <button
              type="button"
              data-testid="migration-verify-btn"
              disabled={isVerifying || isMigrating}
              onClick={() => void runVerification()}
              className="min-h-[42px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 hover:bg-slate-200/70 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-xs font-semibold text-[#172033] dark:text-slate-100 disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              {isVerifying ? (
                <Loader2 className="w-4 h-4 animate-spin text-[#2563EB] dark:text-[#38BDF8]" />
              ) : (
                <ShieldCheck className="w-4 h-4 text-[#2563EB] dark:text-[#38BDF8]" />
              )}
              <span>{isVerifying ? 'Verifying...' : 'Verify Migration'}</span>
            </button>
          )}
        </div>
      </div>

      {isAuthenticated && workspaceBinding && workspaceBinding.ownerUserId !== userId && (
        <div role="alert" className="rounded-xl border border-red-300 bg-red-50 p-4 text-sm text-red-900">
          This local workspace is assigned to a different account. Its records are preserved; import and sync are blocked here.
        </div>
      )}
      {isAuthenticated && !workspaceBinding && (
        <div className="rounded-xl border border-blue-200 bg-blue-50 p-4 text-sm text-blue-900">
          This is an unassigned legacy/guest workspace. It will not be synchronized until you create a verified full backup, review the assessment, and explicitly start account import. The original IndexedDB records remain in place.
        </div>
      )}
      {isAuthenticated && workspaceBinding?.ownerUserId === userId && workspaceBinding.status === 'importing' && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          Account import is in progress or awaiting verification. Ordinary background sync remains blocked until integrity verification completes.
        </div>
      )}
      {isAuthenticated && workspaceBinding?.ownerUserId === userId && workspaceBinding.status === 'ready' && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">
          This local workspace is bound to the signed-in account and passed the import integrity gate.
        </div>
      )}

      {/* Read-only Assessment Summary */}
      {assessment && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 p-3.5">
              <p className="text-[11px] font-medium text-[#64748B] dark:text-slate-400">
                Local Records (12 Stores)
              </p>
              <p
                data-testid="migration-local-total"
                className="mt-1 text-base font-bold tabular-nums text-[#172033] dark:text-slate-100"
              >
                {assessment.totalLocalRecords}
              </p>
              <p className="mt-0.5 text-[11px] text-[#64748B] dark:text-slate-400 tabular-nums">
                {assessment.totalBinaryFiles} media ({formatBytes(assessment.totalBinaryBytes)})
              </p>
            </div>

            <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 p-3.5">
              <p className="text-[11px] font-medium text-[#64748B] dark:text-slate-400">
                Cloud Records
              </p>
              <p
                data-testid="migration-cloud-total"
                className="mt-1 text-base font-bold tabular-nums text-[#172033] dark:text-slate-100"
              >
                {assessment.totalCloudRecords === null ? '—' : assessment.totalCloudRecords}
              </p>
              <p className="mt-0.5 text-[11px] text-[#64748B] dark:text-slate-400 tabular-nums">
                {assessment.cloudOnlyTotal} cloud-only preserved
              </p>
            </div>

            <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 p-3.5">
              <p className="text-[11px] font-medium text-[#64748B] dark:text-slate-400">
                Upload / Deduplicated
              </p>
              <p
                data-testid="migration-plan-counts"
                className="mt-1 text-base font-bold tabular-nums text-[#172033] dark:text-slate-100"
              >
                {assessment.localOnlyTotal} / {assessment.alreadySyncedTotal}
              </p>
              <p className="mt-0.5 text-[11px] text-[#64748B] dark:text-slate-400 tabular-nums">
                New local · Matched SHA-256
              </p>
            </div>

            <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 p-3.5">
              <p className="text-[11px] font-medium text-[#64748B] dark:text-slate-400">
                Conflicts &amp; Health
              </p>
              <p
                data-testid="migration-conflicts-count"
                className="mt-1 text-base font-bold tabular-nums text-[#172033] dark:text-slate-100"
              >
                {assessment.conflictTotal} conflict{assessment.conflictTotal === 1 ? '' : 's'}
              </p>
              <p className="mt-0.5 text-[11px] text-[#64748B] dark:text-slate-400 tabular-nums">
                {assessment.missingReferences.length} missing refs · {assessment.duplicateIssues.length} dupes
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#64748B] dark:text-slate-400">
            <span>{assessment.readOnlyNote}</span>
            <button
              type="button"
              data-testid="migration-toggle-matrix-btn"
              onClick={() => setShowStoreMatrix((v) => !v)}
              className="font-semibold text-[#2563EB] dark:text-[#38BDF8] hover:underline whitespace-nowrap shrink-0"
            >
              {showStoreMatrix ? 'Hide 12-Store Breakdown' : 'Inspect All 12 Stores'}
            </button>
          </div>

          {showStoreMatrix && (
            <div className="overflow-x-auto rounded-xl border border-slate-200/80 dark:border-slate-800 bg-[#F5F8FF]/50 dark:bg-slate-900/50">
              <table className="w-full text-left text-xs tabular-nums">
                <thead className="border-b border-slate-200/80 dark:border-slate-800 text-[#64748B] dark:text-slate-400">
                  <tr>
                    <th className="py-2.5 px-3 font-medium">Object Store</th>
                    <th className="py-2.5 px-3 font-medium text-right">Local</th>
                    <th className="py-2.5 px-3 font-medium text-right">Cloud</th>
                    <th className="py-2.5 px-3 font-medium text-right">To Upload</th>
                    <th className="py-2.5 px-3 font-medium text-right">Synced</th>
                    <th className="py-2.5 px-3 font-medium text-right">Cloud-Only</th>
                    <th className="py-2.5 px-3 font-medium text-right">Conflicts</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/60 dark:divide-slate-800/70">
                  {assessment.perStore.map((row) => (
                    <tr key={row.storeName} className="hover:bg-white/60 dark:hover:bg-slate-900/80">
                      <td className="py-2 px-3 font-mono text-[11px] text-[#172033] dark:text-slate-200">
                        {row.storeName}
                      </td>
                      <td className="py-2 px-3 text-right">{row.localCount}</td>
                      <td className="py-2 px-3 text-right">
                        {row.cloudCount === null ? '—' : row.cloudCount}
                      </td>
                      <td className="py-2 px-3 text-right font-semibold text-[#2563EB] dark:text-[#38BDF8]">
                        {row.localOnlyCount}
                      </td>
                      <td className="py-2 px-3 text-right text-emerald-700 dark:text-emerald-400">
                        {row.alreadySyncedCount}
                      </td>
                      <td className="py-2 px-3 text-right">{row.cloudOnlyCount}</td>
                      <td className="py-2 px-3 text-right text-amber-700 dark:text-amber-400">
                        {row.conflictCount}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {(assessment.missingReferences.length > 0 ||
            assessment.duplicateIssues.length > 0 ||
            assessment.warnings.length > 0) && (
            <div className="rounded-xl bg-amber-50/80 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-800/70 p-3.5 space-y-1 text-xs text-amber-900 dark:text-amber-200">
              {assessment.warnings.map((w, i) => (
                <p key={`w-${i}`}>{w}</p>
              ))}
              {assessment.missingReferences.slice(0, 4).map((m, i) => (
                <p key={`mr-${i}`}>Missing ref: {m}</p>
              ))}
              {assessment.duplicateIssues.slice(0, 4).map((d, i) => (
                <p key={`dup-${i}`}>Duplicate key: {d}</p>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Unauthenticated Info Prompt */}
      {!isAuthenticated && (
        <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 border border-slate-200/70 dark:border-slate-800 p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 text-xs text-[#64748B] dark:text-slate-400 min-w-0">
            <HardDrive className="w-4 h-4 shrink-0 mt-0.5 text-[#2563EB] dark:text-[#38BDF8]" />
            <span>
              Sign in to migrate your existing IndexedDB v3 records and media files safely to PostgreSQL and Cloudflare R2.
            </span>
          </div>
          <button
            type="button"
            onClick={() => setActiveTab('account')}
            className="min-h-[40px] px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold whitespace-nowrap shrink-0"
          >
            Sign In to Migrate
          </button>
        </div>
      )}

      {/* Authenticated Controls & Backup Verification Gate */}
      {isAuthenticated && (
        <div className="space-y-4 pt-3 border-t border-slate-100 dark:border-slate-800/80">
          {/* Mandatory Safety Backup Verification Gate */}
          <div
            data-testid="migration-backup-gate"
            className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 border border-slate-200/80 dark:border-slate-800 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
          >
            <div className="flex items-start gap-2.5 min-w-0">
              {backupVerified ? (
                <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
              ) : (
                <DatabaseBackup className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              )}
              <div className="min-w-0 text-xs">
                <p className="font-semibold text-[#172033] dark:text-slate-100">
                  {backupVerified
                    ? 'Pre-Migration Full Backup Verified'
                    : 'Safety Backup Required Before Migration'}
                </p>
                <p className="mt-0.5 text-[#64748B] dark:text-slate-400 break-words tabular-nums">
                  {backupVerified && progress?.verifiedBackup
                    ? `${progress.verifiedBackup.fileName} · ${progress.verifiedBackup.totalRecords} records · SHA-256 ${progress.verifiedBackup.overallChecksum.slice(0, 14)}…`
                    : 'Export and SHA-256 verify a complete local backup archive of all 12 stores and media Blobs before starting cloud migration.'}
                </p>
              </div>
            </div>

            <button
              type="button"
              data-testid="migration-create-backup-btn"
              disabled={isBackingUp || isMigrating}
              onClick={() => void createVerifiedSafetyBackup()}
              className="min-h-[42px] inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-xs font-semibold text-[#172033] dark:text-slate-100 disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              {isBackingUp ? (
                <Loader2 className="w-4 h-4 animate-spin text-[#2563EB]" />
              ) : (
                <DatabaseBackup className="w-4 h-4 text-[#2563EB] dark:text-[#38BDF8]" />
              )}
              <span>
                {isBackingUp
                  ? 'Creating Backup...'
                  : backupVerified
                    ? 'Refresh Backup'
                    : 'Create & Verify Backup'}
              </span>
            </button>
          </div>

          {/* Conflict Review Table (Never Silent Overwrite) */}
          {assessment && assessment.conflicts.length > 0 && (
            <div
              data-testid="migration-conflicts-section"
              className="rounded-xl bg-amber-50/70 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-800/70 p-4 space-y-3"
            >
              <div className="flex items-start gap-2.5 text-xs">
                <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold text-amber-950 dark:text-amber-200">
                    Conflicting Records Detected ({assessment.conflicts.length})
                  </p>
                  <p className="mt-0.5 text-amber-800 dark:text-amber-300">
                    Both local IndexedDB and your Cloud account contain differing versions of these items. Choose how to handle each record—nothing is overwritten automatically.
                  </p>
                </div>
              </div>

              <div className="space-y-2.5">
                {assessment.conflicts.map((conflict) => {
                  const isSettings = conflict.storeName === 'userSettings';
                  const isProgress = conflict.storeName === 'learningProgress';
                  return (
                    <div
                      key={conflict.id}
                      data-testid="migration-conflict-row"
                      className="rounded-xl bg-white dark:bg-[#0F172A] border border-amber-200/80 dark:border-amber-900/50 p-3.5 space-y-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="font-semibold text-[#172033] dark:text-slate-100">
                          {conflict.summaryLabel} ·{' '}
                          <span className="font-mono font-normal text-[#64748B] dark:text-slate-400">
                            {conflict.storeName}
                          </span>
                        </p>
                        <span className="text-[11px] text-[#64748B] dark:text-slate-400 tabular-nums">
                          {conflict.choice === 'pending'
                            ? 'Decision required'
                            : `Selected: ${conflict.choice}`}
                        </span>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-[11px]">
                        <div className="rounded-lg bg-[#F5F8FF] dark:bg-slate-900/70 p-2.5">
                          <p className="font-semibold text-[#172033] dark:text-slate-200">
                            Local Device
                          </p>
                          <p className="mt-0.5 text-[#64748B] dark:text-slate-400 break-words">
                            {conflict.localPreview}
                          </p>
                        </div>
                        <div className="rounded-lg bg-[#F5F8FF] dark:bg-slate-900/70 p-2.5">
                          <p className="font-semibold text-[#172033] dark:text-slate-200">
                            Cloud Account (v{conflict.remoteVersion})
                          </p>
                          <p className="mt-0.5 text-[#64748B] dark:text-slate-400 break-words">
                            {conflict.remotePreview}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          data-testid={`mig-choice-local-${conflict.recordId}`}
                          disabled={isMigrating}
                          onClick={() => void setConflictChoice(conflict.id, 'keep-local')}
                          className={`min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 border ${
                            conflict.choice === 'keep-local'
                              ? 'bg-[#2563EB] text-white border-[#2563EB]'
                              : 'bg-[#F5F8FF] dark:bg-slate-800 text-[#172033] dark:text-slate-100 border-slate-200 dark:border-slate-700'
                          }`}
                        >
                          Keep Local
                        </button>
                        <button
                          type="button"
                          data-testid={`mig-choice-cloud-${conflict.recordId}`}
                          disabled={isMigrating}
                          onClick={() => void setConflictChoice(conflict.id, 'keep-cloud')}
                          className={`min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 border ${
                            conflict.choice === 'keep-cloud'
                              ? 'bg-[#2563EB] text-white border-[#2563EB]'
                              : 'bg-[#F5F8FF] dark:bg-slate-800 text-[#172033] dark:text-slate-100 border-slate-200 dark:border-slate-700'
                          }`}
                        >
                          Keep Cloud
                        </button>
                        {!isSettings && (
                          <button
                            type="button"
                            data-testid={`mig-choice-both-${conflict.recordId}`}
                            disabled={isMigrating}
                            onClick={() => void setConflictChoice(conflict.id, 'keep-both')}
                            className={`min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 border ${
                              conflict.choice === 'keep-both'
                                ? 'bg-[#2563EB] text-white border-[#2563EB]'
                                : 'bg-[#F5F8FF] dark:bg-slate-800 text-[#172033] dark:text-slate-100 border-slate-200 dark:border-slate-700'
                            }`}
                          >
                            {isProgress ? 'Merge Highest Progress' : 'Keep Both'}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Action Buttons Bar */}
          <div className="flex flex-wrap items-center gap-2.5">
            {!isMigrating ? (
              <>
                <button
                  type="button"
                  data-testid="migration-start-btn"
                  disabled={!backupVerified || isBackingUp}
                  onClick={() => void startMigration()}
                  className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 text-white text-xs font-semibold whitespace-nowrap shrink-0"
                >
                  <Play className="w-4 h-4" />
                  <span>
                    {progress?.status === 'completed' ? 'Re-Run Safe Migration' : 'Start Migration'}
                  </span>
                </button>

                {canResume && (
                  <button
                    type="button"
                    data-testid="migration-resume-btn"
                    disabled={!backupVerified || (progress?.status === 'awaiting-conflicts' && unresolvedConflictCount > 0)}
                    onClick={() => void resumeMigration()}
                    className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-semibold whitespace-nowrap shrink-0"
                  >
                    <Play className="w-4 h-4" />
                    <span>Resume Migration</span>
                  </button>
                )}

                {hasFailedItems && (
                  <button
                    type="button"
                    data-testid="migration-retry-failed-btn"
                    onClick={() => void retryFailedItems()}
                    className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold whitespace-nowrap shrink-0"
                  >
                    <RotateCcw className="w-4 h-4" />
                    <span>Retry Failed Items ({progress?.failedItems.length ?? 0})</span>
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                data-testid="migration-pause-btn"
                onClick={pauseMigration}
                className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold whitespace-nowrap shrink-0"
              >
                <Pause className="w-4 h-4" />
                <span>Pause Migration</span>
              </button>
            )}
          </div>

          {/* Live Migration Progress & Counters */}
          {progress && (progress.startedAt || progress.processedRecords > 0) && (
            <div
              data-testid="migration-progress-box"
              className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 border border-slate-200/80 dark:border-slate-800 p-4 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-[#172033] dark:text-slate-100">
                  {formatStageLabel(progress.stage)}
                </span>
                <span className="font-mono-tabular font-semibold text-[#2563EB] dark:text-[#38BDF8]">
                  {progressDone} / {progressTotal} ({progressPercent}%)
                  {progress.estimatedRemainingSeconds !== null && progress.status === 'migrating'
                    ? ` · ~${progress.estimatedRemainingSeconds}s left`
                    : ''}
                </span>
              </div>

              <div className="h-2 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-[#2563EB] dark:bg-[#38BDF8] transition-all duration-200"
                  style={{ width: `${progressPercent}%` }}
                />
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 pt-1 text-xs tabular-nums">
                <div>
                  <p className="text-[11px] text-[#64748B] dark:text-slate-400">Migrated</p>
                  <p data-testid="migration-migrated-count" className="font-bold text-[#172033] dark:text-slate-100">
                    {progress.migratedCount}
                  </p>
                </div>
                <div>
                  <p className="text-[11px] text-[#64748B] dark:text-slate-400">Skipped / Dedup</p>
                  <p data-testid="migration-skipped-count" className="font-bold text-[#172033] dark:text-slate-100">
                    {progress.skippedCount}
                  </p>
                </div>
                <div>
                  <p className="text-[11px] text-[#64748B] dark:text-slate-400">Pulled Cloud-Only</p>
                  <p className="font-bold text-[#172033] dark:text-slate-100">
                    {progress.pulledCloudOnlyCount}
                  </p>
                </div>
                <div>
                  <p className="text-[11px] text-[#64748B] dark:text-slate-400">Media Uploads</p>
                  <p data-testid="migration-media-count" className="font-bold text-[#172033] dark:text-slate-100">
                    {progress.mediaUploadedCount} / {progress.mediaTotalCount}
                  </p>
                </div>
                <div>
                  <p className="text-[11px] text-[#64748B] dark:text-slate-400">Failed</p>
                  <p
                    data-testid="migration-failed-count"
                    className={`font-bold ${
                      progress.failedCount > 0
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-[#172033] dark:text-slate-100'
                    }`}
                  >
                    {progress.failedCount}
                  </p>
                </div>
              </div>

              {progress.failedItems.length > 0 && (
                <div className="pt-2 border-t border-slate-200/70 dark:border-slate-800 space-y-1 text-xs">
                  <p className="font-semibold text-red-700 dark:text-red-300">
                    Failed Items (Recoverable)
                  </p>
                  {progress.failedItems.map((fi) => (
                    <p key={fi.key} className="text-[11px] text-red-700 dark:text-red-300">
                      {fi.label} ({fi.stage}): {fi.error}
                    </p>
                  ))}
                </div>
              )}
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              data-testid="migration-error-banner"
              className="rounded-xl bg-red-50/90 dark:bg-red-950/30 border border-red-200 dark:border-red-900/70 p-3.5 flex items-start gap-2 text-xs text-red-800 dark:text-red-200"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
              <span>{errorMessage}</span>
            </div>
          )}

          {/* Post-Migration Verification Report */}
          {verification && (
            <div
              data-testid="migration-verification-report"
              className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 border border-slate-200/80 dark:border-slate-800 p-4 space-y-3 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {verification.verified ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  ) : (
                    <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                  )}
                  <span
                    data-testid="migration-verification-status"
                    className="font-semibold text-[#172033] dark:text-slate-100"
                  >
                    Post-Migration Integrity:{' '}
                    {verification.verified ? 'Verified (12/12 Stores Matched)' : 'Discrepancies Found'}
                  </span>
                </div>
                <span className="text-[11px] text-[#64748B] dark:text-slate-400 tabular-nums">
                  Checked {formatShortTime(verification.verifiedAt)}
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {verification.checks.map((chk, idx) => {
                  const spanFull =
                    verification.checks.length % 2 === 1 &&
                    idx === verification.checks.length - 1;
                  return (
                  <div
                    key={chk.id}
                    className={`rounded-lg bg-white dark:bg-[#0F172A] border border-slate-200/70 dark:border-slate-800 p-2.5 flex items-start gap-2 ${
                      spanFull ? 'sm:col-span-2' : ''
                    }`}
                  >
                    {chk.status === 'pass' ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                    ) : chk.status === 'warning' ? (
                      <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                    ) : (
                      <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
                    )}
                    <div className="min-w-0">
                      <p className="font-semibold text-[#172033] dark:text-slate-100">
                        {chk.label}
                      </p>
                      <p className="text-[11px] text-[#64748B] dark:text-slate-400 break-words tabular-nums">
                        {chk.detail}
                      </p>
                    </div>
                  </div>
                  );
                })}
              </div>

              {verification.errors.length > 0 && (
                <div className="space-y-1 text-[11px] text-red-700 dark:text-red-300">
                  {verification.errors.map((err, i) => (
                    <p key={i}>Error: {err}</p>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
