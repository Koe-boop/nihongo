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
          'bg-success-soft text-success border-success/40',
        dotClass: 'bg-success',
      };
    case 'syncing':
      return {
        label: 'Syncing...',
        badgeClass:
          'bg-accent/10 text-accent-strong border-accent/40',
        dotClass: 'bg-accent',
      };
    case 'pending':
      return {
        label: pendingCount > 0 ? `Pending Changes (${pendingCount})` : 'Ready to Sync',
        badgeClass:
          'bg-warning-soft text-warning border-warning/40',
        dotClass: 'bg-warning',
      };
    case 'offline':
      return {
        label: 'Offline (Local Saved)',
        badgeClass:
          'bg-surface-2 text-text-muted border-line',
        dotClass: 'bg-text-muted',
      };
    case 'conflict':
      return {
        label: `Conflict (${conflictCount})`,
        badgeClass:
          'bg-danger-soft text-danger border-danger/40',
        dotClass: 'bg-danger',
      };
    case 'failed':
      return {
        label: 'Sync Failed',
        badgeClass:
          'bg-danger-soft text-danger border-danger/40',
        dotClass: 'bg-danger',
      };
    case 'local-only':
    default:
      return {
        label: 'Local-Only Mode',
        badgeClass:
          'bg-surface-2 text-text-muted border-line',
        dotClass: 'bg-text-muted',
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
      className="rounded-2xl bg-surface border border-line p-5 sm:p-6 space-y-5"
    >
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="flex items-start gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-accent/10 text-accent-strong flex items-center justify-center shrink-0">
            {renderStatusIcon()}
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-text">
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
            <p className="mt-0.5 text-xs text-text-muted">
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
            className="min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-accent hover:bg-accent-strong disabled:opacity-60 text-on-accent hover:text-white dark:hover:text-on-accent text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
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
            className="min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-accent hover:bg-accent-strong text-on-accent hover:text-white dark:hover:text-on-accent text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
          >
            <LogIn className="w-4 h-4" />
            <span>Sign In to Sync</span>
          </button>
        )}
      </div>

      {isAuthenticated && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="rounded-xl bg-surface-2 p-3.5">
              <p className="text-[11px] font-medium text-text-muted">
                Last Successful Sync
              </p>
              <p
                data-testid="sync-last-synced"
                className="mt-1 text-xs font-semibold tabular-nums text-text"
              >
                {formatSyncTimestamp(diagnostics.lastSyncedAt)}
              </p>
            </div>

            <div className="rounded-xl bg-surface-2 p-3.5">
              <p className="text-[11px] font-medium text-text-muted">
                Pending Local Changes
              </p>
              <p
                data-testid="sync-pending-count"
                className="mt-1 text-sm font-bold tabular-nums text-text"
              >
                {diagnostics.pendingChangesCount}
              </p>
            </div>

            <div className="rounded-xl bg-surface-2 p-3.5">
              <p className="text-[11px] font-medium text-text-muted">
                Synced Cloud Records
              </p>
              <p
                data-testid="sync-cloud-count"
                className="mt-1 text-sm font-bold tabular-nums text-text"
              >
                {diagnostics.totalCloudRecords}{' '}
                <span className="text-[11px] font-normal text-text-muted">
                  (Seq #{diagnostics.lastSyncedSeq})
                </span>
              </p>
            </div>

            <div className="rounded-xl bg-surface-2 p-3.5">
              <p className="text-[11px] font-medium text-text-muted">
                Storage Backend
              </p>
              <p className="mt-1 text-xs font-semibold text-text truncate">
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
            <div className="space-y-3 pt-1 border-t border-line">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="text-xs text-text-muted flex items-center gap-2">
                  <Server className="w-4 h-4 shrink-0 text-accent-strong" />
                  <span>
                    Auto-sync runs on login, resume, reconnect, and local edits. Background Sync:{' '}
                    <strong className="text-text">
                      {diagnostics.backgroundSyncSupported ? 'Supported' : 'Foreground & Reconnect'}
                    </strong>
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                  <label className="flex items-center gap-2 text-xs shrink-0">
                    <span className="text-text-muted whitespace-nowrap">
                      Periodic:
                    </span>
                    <select
                      aria-label="Automatic sync interval"
                      value={diagnostics.autoIntervalMinutes}
                      onChange={(e) =>
                        void setAutoSyncInterval(Number(e.target.value) as SyncAutoIntervalMinutes)
                      }
                      className="h-10 px-3 rounded-xl bg-surface-2 border border-line text-xs font-medium text-text"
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
                    className="h-10 inline-flex items-center gap-1.5 px-3.5 rounded-xl bg-surface-2 hover:bg-line border border-line text-xs font-semibold text-text disabled:opacity-60 whitespace-nowrap"
                  >
                    <ShieldCheck className="w-4 h-4 text-accent-strong" />
                    <span>{isCheckingIntegrity ? 'Checking...' : 'Check Integrity'}</span>
                  </button>
                </div>
              </div>

              {integrityReport && (
                <div
                  data-testid="sync-integrity-report"
                  className="rounded-xl bg-surface-2 border border-line p-4 space-y-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <ShieldCheck
                        className={`w-4 h-4 shrink-0 ${
                          integrityReport.status === 'healthy'
                            ? 'text-success'
                            : integrityReport.status === 'warnings'
                              ? 'text-warning'
                              : 'text-danger'
                        }`}
                      />
                      <span className="font-semibold text-text">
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
                    <span className="text-[11px] text-text-muted tabular-nums">
                      Checked {formatSyncTimestamp(integrityReport.checkedAt)}
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {integrityReport.checks.map((item) => (
                      <div
                        key={item.id}
                        className="rounded-lg bg-surface border border-line p-2.5 flex items-start gap-2"
                      >
                        {item.status === 'pass' ? (
                          <CheckCircle2 className="w-4 h-4 text-success shrink-0 mt-0.5" />
                        ) : item.status === 'warning' ? (
                          <AlertTriangle className="w-4 h-4 text-warning shrink-0 mt-0.5" />
                        ) : (
                          <AlertCircle className="w-4 h-4 text-danger shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0">
                          <p className="font-semibold text-text">
                            {item.label}
                          </p>
                          <p className="text-[11px] text-text-muted break-words">
                            {item.detail}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>

                  {(integrityReport.errors.length > 0 || integrityReport.warnings.length > 0) && (
                    <div className="space-y-1 text-[11px]">
                      {integrityReport.errors.map((err, i) => (
                        <p key={`err-${i}`} className="text-danger font-medium">
                          Error: {err}
                        </p>
                      ))}
                      {integrityReport.warnings.map((warn, i) => (
                        <p key={`warn-${i}`} className="text-warning">
                          Warning: {warn}
                        </p>
                      ))}
                    </div>
                  )}

                  <p className="text-[11px] text-text-muted">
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
              className="rounded-xl bg-danger-soft border border-danger/40 p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs text-danger"
            >
              <div className="flex items-start gap-2 min-w-0">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-danger" />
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
                className="min-h-[38px] px-3.5 py-1.5 rounded-lg bg-danger hover:bg-danger/90 text-white dark:text-base font-semibold whitespace-nowrap shrink-0"
              >
                Retry Now
              </button>
            </div>
          )}

          {conflicts.length > 0 && (
            <div
              data-testid="sync-conflicts-panel"
              className="rounded-xl bg-danger-soft border border-danger/40 p-4 space-y-4"
            >
              <div className="flex items-start gap-2.5">
                <GitMerge className="w-5 h-5 text-warning shrink-0 mt-0.5" />
                <div>
                  <h3 className="text-sm font-semibold text-danger">
                    Sync Conflicts Require Your Choice ({conflicts.length})
                  </h3>
                  <p className="text-xs text-danger">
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
                      className="rounded-xl bg-surface border border-danger/40 p-4 space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <p className="text-xs font-semibold text-text">
                            {conflict.summaryLabel}
                          </p>
                          <p className="text-[11px] text-text-muted">
                            Store: <span className="font-mono">{conflict.storeName}</span> ·{' '}
                            {conflict.conflictType === 'remote-deleted'
                              ? 'Deleted on another device'
                              : conflict.conflictType === 'delete-vs-edit'
                                ? 'Deleted locally, edited in cloud'
                                : 'Modified on both devices'}
                          </p>
                        </div>
                        <span className="text-[11px] text-text-muted tabular-nums">
                          Cloud v{conflict.remoteVersion}
                        </span>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                        <div className="rounded-lg bg-surface-2 border border-line p-3 space-y-1">
                          <p className="font-semibold text-text flex items-center gap-1.5">
                            <Laptop className="w-3.5 h-3.5 text-accent-strong" />
                            <span>This Device</span>
                          </p>
                          <p className="text-text-muted break-words">
                            {conflict.localPreview}
                          </p>
                        </div>

                        <div className="rounded-lg bg-surface-2 border border-line p-3 space-y-1">
                          <p className="font-semibold text-text flex items-center gap-1.5">
                            <Smartphone className="w-3.5 h-3.5 text-accent-strong" />
                            <span>Cloud Version</span>
                          </p>
                          <p className="text-text-muted break-words">
                            {conflict.remotePreview}
                          </p>
                          <p className="text-[10px] text-text-muted">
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
                          className="min-h-[40px] px-3.5 py-1.5 rounded-lg bg-accent hover:bg-accent-strong disabled:opacity-60 text-on-accent hover:text-white dark:hover:text-on-accent text-xs font-semibold whitespace-nowrap"
                        >
                          Keep This Device
                        </button>
                        <button
                          type="button"
                          data-testid="conflict-keep-remote-btn"
                          disabled={isSyncing}
                          onClick={() => void resolveConflict(conflict.id, 'keep-remote')}
                          className="min-h-[40px] px-3.5 py-1.5 rounded-lg bg-surface-2 hover:bg-line disabled:opacity-60 text-text text-xs font-semibold whitespace-nowrap"
                        >
                          Keep Cloud Version
                        </button>
                        {canKeepBoth && (
                          <button
                            type="button"
                            data-testid="conflict-keep-both-btn"
                            disabled={isSyncing}
                            onClick={() => void resolveConflict(conflict.id, 'keep-both')}
                            className="min-h-[40px] px-3.5 py-1.5 rounded-lg border border-line hover:bg-surface-2 disabled:opacity-60 text-text text-xs font-semibold whitespace-nowrap"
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
        <div className="rounded-xl bg-surface-2 border border-line p-3.5 flex items-center gap-2.5 text-xs text-text-muted">
          <HardDrive className="w-4 h-4 shrink-0 text-accent-strong" />
          <span>
            Working locally in IndexedDB v3. Sign in to enable bidirectional synchronization across devices.
          </span>
        </div>
      )}
    </section>
  );
}
