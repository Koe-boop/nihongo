import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Cloud,
  CloudOff,
  GitMerge,
  HardDrive,
  Laptop,
  Loader2,
  LogIn,
  RefreshCw,
  Server,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { useAuth } from '../../hooks/useAuth';
import { useNihongoStore } from '../../hooks/useNihongoStore';
import { useSync } from '../../hooks/useSync';
import { getAutoSyncIntervalLabel } from '../../services/syncEngine';
import { SyncAutoIntervalMinutes, SyncStatusState } from '../../types';

function formatSyncTimestamp(iso: string | null): string {
  if (!iso) return 'Never synced yet';
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function getSyncBadgeInfo(
  status: SyncStatusState,
  pendingCount: number,
  conflictCount: number
): {
  label: string;
  badgeClass: string;
  dotClass: string;
} {
  switch (status) {
    case 'synced':
      return {
        label: 'Synced',
        badgeClass:
          'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70',
        dotClass: 'bg-emerald-500',
      };
    case 'syncing':
      return {
        label: 'Syncing...',
        badgeClass:
          'bg-blue-50 dark:bg-blue-950/40 text-[#2563EB] dark:text-[#38BDF8] border-blue-200 dark:border-blue-800/70',
        dotClass: 'bg-[#2563EB] dark:bg-[#38BDF8]',
      };
    case 'pending':
      return {
        label: pendingCount > 0 ? `Pending Changes (${pendingCount})` : 'Ready to Sync',
        badgeClass:
          'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/70',
        dotClass: 'bg-amber-500',
      };
    case 'offline':
      return {
        label: 'Offline (Local Saved)',
        badgeClass:
          'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700',
        dotClass: 'bg-slate-400',
      };
    case 'conflict':
      return {
        label: `Conflict (${conflictCount})`,
        badgeClass:
          'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-700',
        dotClass: 'bg-amber-600',
      };
    case 'failed':
      return {
        label: 'Sync Failed',
        badgeClass:
          'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border-red-200 dark:border-red-800/70',
        dotClass: 'bg-red-500',
      };
    case 'local-only':
    default:
      return {
        label: 'Local-Only Mode',
        badgeClass:
          'bg-slate-100 dark:bg-slate-800 text-[#64748B] dark:text-slate-300 border-slate-200 dark:border-slate-700',
        dotClass: 'bg-slate-400',
      };
  }
}

export function CloudSyncPanel({ compact = false }: { compact?: boolean }) {
  const { isAuthenticated, setAuthMode } = useAuth();
  const { setActiveTab } = useNihongoStore();
  const {
    diagnostics,
    conflicts,
    isSyncing,
    isCheckingIntegrity,
    integrityReport,
    syncNow,
    resolveConflict,
    setAutoSyncInterval,
    runIntegrityCheck,
  } = useSync();

  const badge = getSyncBadgeInfo(
    diagnostics.status,
    diagnostics.pendingChangesCount,
    diagnostics.conflictCount
  );

  const renderStatusIcon = () => {
    if (diagnostics.status === 'syncing') {
      return <Loader2 className="w-5 h-5 animate-spin" />;
    }
    if (diagnostics.status === 'offline' || diagnostics.status === 'local-only') {
      return <CloudOff className="w-5 h-5" />;
    }
    if (diagnostics.status === 'failed' || diagnostics.status === 'conflict') {
      return <AlertTriangle className="w-5 h-5" />;
    }
    if (diagnostics.status === 'synced') {
      return <CheckCircle2 className="w-5 h-5" />;
    }
    return <Cloud className="w-5 h-5" />;
  };

  return (
    <section
      data-testid="cloud-sync-panel"
      className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 sm:p-6 space-y-5"
    >
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="flex items-start gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-[#2563EB]/10 dark:bg-[#38BDF8]/15 text-[#2563EB] dark:text-[#38BDF8] flex items-center justify-center shrink-0">
            {renderStatusIcon()}
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-[#172033] dark:text-slate-100">
                Cloud Sync &amp; Devices
              </h2>
              <span
                data-testid="sync-status-badge"
                className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg border text-[11px] font-semibold ${badge.badgeClass}`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${badge.dotClass}`} />
                <span>{badge.label}</span>
              </span>
            </div>
            <p className="mt-0.5 text-xs text-[#64748B] dark:text-slate-400">
              {isAuthenticated
                ? 'Bidirectional incremental sync across all 12 IndexedDB stores between Laptop and Android.'
                : 'Sign in to synchronize your vocabulary, materials, progress, audio, and settings across devices.'}
            </p>
          </div>
        </div>

        {isAuthenticated ? (
          <button
            type="button"
            data-testid="sync-now-btn"
            disabled={isSyncing || !diagnostics.isOnline}
            onClick={() => void syncNow({ manual: true })}
            className="min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-60 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-4 h-4 ${isSyncing ? 'animate-spin' : ''}`} />
            <span>{isSyncing ? 'Syncing...' : 'Sync Now'}</span>
          </button>
        ) : (
          <button
            type="button"
            data-testid="sync-signin-cta"
            onClick={() => {
              setAuthMode('login');
              setActiveTab('account');
            }}
            className="min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
          >
            <LogIn className="w-4 h-4" />
            <span>Sign In to Sync</span>
          </button>
        )}
      </div>

      {isAuthenticated && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 p-3.5">
              <p className="text-[11px] font-medium text-[#64748B] dark:text-slate-400">
                Last Successful Sync
              </p>
              <p
                data-testid="sync-last-synced"
                className="mt-1 text-xs font-semibold tabular-nums text-[#172033] dark:text-slate-100"
              >
                {formatSyncTimestamp(diagnostics.lastSyncedAt)}
              </p>
            </div>

            <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 p-3.5">
              <p className="text-[11px] font-medium text-[#64748B] dark:text-slate-400">
                Pending Local Changes
              </p>
              <p
                data-testid="sync-pending-count"
                className="mt-1 text-sm font-bold tabular-nums text-[#172033] dark:text-slate-100"
              >
                {diagnostics.pendingChangesCount}
              </p>
            </div>

            <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 p-3.5">
              <p className="text-[11px] font-medium text-[#64748B] dark:text-slate-400">
                Synced Cloud Records
              </p>
              <p
                data-testid="sync-cloud-count"
                className="mt-1 text-sm font-bold tabular-nums text-[#172033] dark:text-slate-100"
              >
                {diagnostics.totalCloudRecords}{' '}
                <span className="text-[11px] font-normal text-[#64748B] dark:text-slate-400">
                  (Seq #{diagnostics.lastSyncedSeq})
                </span>
              </p>
            </div>

            <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 p-3.5">
              <p className="text-[11px] font-medium text-[#64748B] dark:text-slate-400">
                Storage Backend
              </p>
              <p className="mt-1 text-xs font-semibold text-[#172033] dark:text-slate-100 truncate">
                {diagnostics.backend === 'postgresql' ? 'PostgreSQL' : 'Preview Store'} ·{' '}
                {diagnostics.mediaBackend === 'cloudflare-r2'
                  ? 'R2 Media'
                  : diagnostics.mediaBackend === 'local-preview'
                    ? 'Preview Media'
                    : 'No Media'}
              </p>
            </div>
          </div>

          {!compact && (
            <div className="space-y-3 pt-1 border-t border-slate-100 dark:border-slate-800/80">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="text-xs text-[#64748B] dark:text-slate-400 flex items-center gap-2">
                  <Server className="w-4 h-4 shrink-0 text-[#2563EB] dark:text-[#38BDF8]" />
                  <span>
                    Auto-sync runs on login, resume, reconnect, and local edits. Background Sync:{' '}
                    <strong className="text-[#172033] dark:text-slate-200">
                      {diagnostics.backgroundSyncSupported ? 'Supported' : 'Foreground & Reconnect'}
                    </strong>
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                  <label className="flex items-center gap-2 text-xs shrink-0">
                    <span className="text-[#64748B] dark:text-slate-400 whitespace-nowrap">
                      Periodic:
                    </span>
                    <select
                      aria-label="Automatic sync interval"
                      value={diagnostics.autoIntervalMinutes}
                      onChange={(e) =>
                        void setAutoSyncInterval(Number(e.target.value) as SyncAutoIntervalMinutes)
                      }
                      className="h-10 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-medium text-[#172033] dark:text-slate-100"
                    >
                      {([0, 1, 5, 15] as SyncAutoIntervalMinutes[]).map((min) => (
                        <option key={min} value={min}>
                          {getAutoSyncIntervalLabel(min)}
                        </option>
                      ))}
                    </select>
                  </label>

                  <button
                    type="button"
                    data-testid="sync-integrity-check-btn"
                    disabled={isCheckingIntegrity || isSyncing}
                    onClick={() => void runIntegrityCheck()}
                    className="h-10 inline-flex items-center gap-1.5 px-3.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 hover:bg-slate-200/70 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-xs font-semibold text-[#172033] dark:text-slate-100 disabled:opacity-60 whitespace-nowrap"
                  >
                    <ShieldCheck className="w-4 h-4 text-[#2563EB] dark:text-[#38BDF8]" />
                    <span>{isCheckingIntegrity ? 'Checking...' : 'Check Integrity'}</span>
                  </button>
                </div>
              </div>

              {integrityReport && (
                <div
                  data-testid="sync-integrity-report"
                  className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 border border-slate-200/80 dark:border-slate-800 p-4 space-y-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <ShieldCheck
                        className={`w-4 h-4 shrink-0 ${
                          integrityReport.status === 'healthy'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : integrityReport.status === 'warnings'
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-red-600 dark:text-red-400'
                        }`}
                      />
                      <span className="font-semibold text-[#172033] dark:text-slate-100">
                        Sync Data Integrity:{' '}
                        <span data-testid="sync-integrity-status">
                          {integrityReport.status === 'healthy'
                            ? 'Healthy'
                            : integrityReport.status === 'warnings'
                              ? 'Warnings Detected'
                              : 'Issues Found'}
                        </span>
                      </span>
                    </div>
                    <span className="text-[11px] text-[#64748B] dark:text-slate-400 tabular-nums">
                      Checked {formatSyncTimestamp(integrityReport.checkedAt)}
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {integrityReport.checks.map((item) => (
                      <div
                        key={item.id}
                        className="rounded-lg bg-white dark:bg-[#0F172A] border border-slate-200/70 dark:border-slate-800 p-2.5 flex items-start gap-2"
                      >
                        {item.status === 'pass' ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                        ) : item.status === 'warning' ? (
                          <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                        ) : (
                          <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0">
                          <p className="font-semibold text-[#172033] dark:text-slate-100">
                            {item.label}
                          </p>
                          <p className="text-[11px] text-[#64748B] dark:text-slate-400 break-words">
                            {item.detail}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>

                  {(integrityReport.errors.length > 0 || integrityReport.warnings.length > 0) && (
                    <div className="space-y-1 text-[11px]">
                      {integrityReport.errors.map((err, i) => (
                        <p key={`err-${i}`} className="text-red-700 dark:text-red-300 font-medium">
                          Error: {err}
                        </p>
                      ))}
                      {integrityReport.warnings.map((warn, i) => (
                        <p key={`warn-${i}`} className="text-amber-800 dark:text-amber-300">
                          Warning: {warn}
                        </p>
                      ))}
                    </div>
                  )}

                  <p className="text-[11px] text-[#64748B] dark:text-slate-400">
                    {integrityReport.nonDestructiveNote}
                  </p>
                </div>
              )}
            </div>
          )}

          {diagnostics.status === 'failed' && diagnostics.lastError && (
            <div
              role="alert"
              data-testid="sync-error-banner"
              className="rounded-xl bg-red-50/90 dark:bg-red-950/30 border border-red-200 dark:border-red-900/70 p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs text-red-800 dark:text-red-200"
            >
              <div className="flex items-start gap-2 min-w-0">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
                <div>
                  <p className="font-semibold">Cloud Sync encountered an error</p>
                  <p className="mt-0.5 opacity-90">{diagnostics.lastError}</p>
                  {diagnostics.nextRetryAt && (
                    <p className="mt-0.5 text-[11px] opacity-80">
                      Automatic retry scheduled (attempt #{diagnostics.retryCount}).
                    </p>
                  )}
                </div>
              </div>
              <button
                type="button"
                disabled={isSyncing}
                onClick={() => void syncNow({ manual: true })}
                className="min-h-[38px] px-3.5 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white font-semibold whitespace-nowrap shrink-0"
              >
                Retry Now
              </button>
            </div>
          )}

          {conflicts.length > 0 && (
            <div
              data-testid="sync-conflicts-panel"
              className="rounded-xl bg-amber-50/70 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-800/70 p-4 space-y-4"
            >
              <div className="flex items-start gap-2.5">
                <GitMerge className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div>
                  <h3 className="text-sm font-semibold text-amber-950 dark:text-amber-200">
                    Sync Conflicts Require Your Choice ({conflicts.length})
                  </h3>
                  <p className="text-xs text-amber-800 dark:text-amber-300/90">
                    The same item was modified on two devices before syncing. No data was overwritten automatically—choose which version to keep.
                  </p>
                </div>
              </div>

              <div className="space-y-3">
                {conflicts.map((conflict) => {
                  const isSingleton =
                    conflict.storeName === 'userSettings' ||
                    conflict.storeName === 'learningProgress';
                  const canKeepBoth =
                    conflict.localOperation === 'upsert' &&
                    conflict.remoteDeletedAt === null &&
                    conflict.storeName !== 'userSettings';

                  return (
                    <div
                      key={conflict.id}
                      data-testid="sync-conflict-item"
                      className="rounded-xl bg-white dark:bg-[#0F172A] border border-amber-200/80 dark:border-amber-900/50 p-4 space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <p className="text-xs font-semibold text-[#172033] dark:text-slate-100">
                            {conflict.summaryLabel}
                          </p>
                          <p className="text-[11px] text-[#64748B] dark:text-slate-400">
                            Store: <span className="font-mono">{conflict.storeName}</span> ·{' '}
                            {conflict.conflictType === 'remote-deleted'
                              ? 'Deleted on another device'
                              : conflict.conflictType === 'delete-vs-edit'
                                ? 'Deleted locally, edited in cloud'
                                : 'Modified on both devices'}
                          </p>
                        </div>
                        <span className="text-[11px] text-[#64748B] dark:text-slate-400 tabular-nums">
                          Cloud v{conflict.remoteVersion}
                        </span>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                        <div className="rounded-lg bg-[#F5F8FF] dark:bg-slate-900/70 border border-slate-200/70 dark:border-slate-800 p-3 space-y-1">
                          <p className="font-semibold text-[#172033] dark:text-slate-200 flex items-center gap-1.5">
                            <Laptop className="w-3.5 h-3.5 text-[#2563EB] dark:text-[#38BDF8]" />
                            <span>This Device</span>
                          </p>
                          <p className="text-[#64748B] dark:text-slate-400 break-words">
                            {conflict.localPreview}
                          </p>
                        </div>

                        <div className="rounded-lg bg-[#F5F8FF] dark:bg-slate-900/70 border border-slate-200/70 dark:border-slate-800 p-3 space-y-1">
                          <p className="font-semibold text-[#172033] dark:text-slate-200 flex items-center gap-1.5">
                            <Smartphone className="w-3.5 h-3.5 text-[#0EA5E9]" />
                            <span>Cloud Version</span>
                          </p>
                          <p className="text-[#64748B] dark:text-slate-400 break-words">
                            {conflict.remotePreview}
                          </p>
                          <p className="text-[10px] text-[#64748B]/80 dark:text-slate-500">
                            Updated {formatSyncTimestamp(conflict.remoteUpdatedAt)}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <button
                          type="button"
                          data-testid="conflict-keep-local-btn"
                          disabled={isSyncing}
                          onClick={() => void resolveConflict(conflict.id, 'keep-local')}
                          className="min-h-[40px] px-3.5 py-1.5 rounded-lg bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-60 text-white text-xs font-semibold whitespace-nowrap"
                        >
                          Keep This Device
                        </button>
                        <button
                          type="button"
                          data-testid="conflict-keep-remote-btn"
                          disabled={isSyncing}
                          onClick={() => void resolveConflict(conflict.id, 'keep-remote')}
                          className="min-h-[40px] px-3.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-60 text-[#172033] dark:text-slate-100 text-xs font-semibold whitespace-nowrap"
                        >
                          Keep Cloud Version
                        </button>
                        {canKeepBoth && (
                          <button
                            type="button"
                            data-testid="conflict-keep-both-btn"
                            disabled={isSyncing}
                            onClick={() => void resolveConflict(conflict.id, 'keep-both')}
                            className="min-h-[40px] px-3.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60 text-[#172033] dark:text-slate-100 text-xs font-semibold whitespace-nowrap"
                          >
                            {isSingleton ? 'Merge Highest Progress' : 'Keep Both'}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </>
      )}

      {!isAuthenticated && (
        <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 border border-slate-200/70 dark:border-slate-800 p-3.5 flex items-center gap-2.5 text-xs text-[#64748B] dark:text-slate-400">
          <HardDrive className="w-4 h-4 shrink-0 text-[#2563EB] dark:text-[#38BDF8]" />
          <span>
            Working locally in IndexedDB v3. Sign in to enable bidirectional synchronization across devices.
          </span>
        </div>
      )}
    </section>
  );
}
