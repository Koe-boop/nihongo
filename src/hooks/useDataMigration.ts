import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BackupExportResult } from '../database/backupEngine';
import { db } from '../database/db';
import { LocalWorkspaceBinding, syncMetaDb } from '../database/syncMetaDb';
import {
  assessLocalDataForMigration,
  buildMigrationBackupReceiptFromExport,
  createAndVerifyMigrationBackup,
  createInitialMigrationProgress,
  DataMigrationRunner,
  verifyMigrationIntegrity,
} from '../services/dataMigration';
import { createFetchSyncTransport } from '../services/syncEngine';
import {
  MigrationAssessment,
  MigrationBackupReceipt,
  MigrationConflictChoice,
  MigrationProgressState,
  MigrationVerificationReport,
} from '../types';
import { useAuth } from './useAuth';
import { useNihongoStore } from './useNihongoStore';
import { useSync } from './useSync';
import { useToast } from './useToast';

export const BACKUP_VERIFIED_EVENT = 'nihongo-migration-backup-verified';

function triggerBackupDownload(blob: Blob, fileName: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function notifyMigrationBackupVerified(result: BackupExportResult): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<BackupExportResult>(BACKUP_VERIFIED_EVENT, { detail: result }));
}

export function useDataMigration() {
  const { user, isAuthenticated, authReady, authenticatedFetchForUser } = useAuth();
  const { isReady, reloadFromDatabase } = useNihongoStore();
  const { refreshDiagnostics } = useSync();
  const { pushToast } = useToast();

  const userId = isAuthenticated && user ? user.id : null;
  const migrationImportRef = useRef(false);
  const [workspaceBinding, setWorkspaceBinding] = useState<LocalWorkspaceBinding | null>(null);

  const transport = useMemo(
    () => createFetchSyncTransport(
      (path, init) => {
        if (!userId) throw new Error('Sign in before accessing cloud migration.');
        return authenticatedFetchForUser(userId, path, init);
      },
      async (path, init) => {
        if (!userId) throw new Error('Sign in before accessing cloud migration.');
        if (path.startsWith('/api/sync/migration/inspect') && (!init?.method || init.method.toUpperCase() === 'GET')) return;
        if (!migrationImportRef.current) throw new Error('Cloud sync is blocked until this local workspace is verified for the signed-in account.');
        const binding = await syncMetaDb.getWorkspaceBinding();
        if (!binding || binding.ownerUserId !== userId || binding.status !== 'importing' || !/^[a-f0-9]{64}$/i.test(binding.backupChecksum)) {
          throw new Error('Workspace import authorization is missing or belongs to another account.');
        }
      },
    ),
    [authenticatedFetchForUser, userId]
  );

  const runner = useMemo(() => {
    if (!userId) return null;
    return new DataMigrationRunner({
      userId,
      localDb: db,
      metaStore: syncMetaDb,
      transport,
    });
  }, [userId, transport]);

  const [assessment, setAssessment] = useState<MigrationAssessment | null>(null);
  const [isAssessing, setIsAssessing] = useState(false);
  const [isBackingUp, setIsBackingUp] = useState(false);
  const [isMigrating, setIsMigrating] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  const [progress, setProgress] = useState<MigrationProgressState | null>(null);
  const [verification, setVerification] = useState<MigrationVerificationReport | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const pauseRequestedRef = useRef(false);
  const conflictDecisionsRef = useRef<
    Record<string, Exclude<MigrationConflictChoice, 'pending'>>
  >({});

  useEffect(() => {
    let active = true;
    void syncMetaDb.getWorkspaceBinding().then((binding) => { if (active) setWorkspaceBinding(binding); }).catch(() => { if (active) setWorkspaceBinding(null); });
    return () => { active = false; };
  }, [userId]);

  const runAssessment = useCallback(async () => {
    setIsAssessing(true);
    setErrorMessage(null);
    try {
      const online = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
      const result = await assessLocalDataForMigration({
        userId,
        localDb: db,
        metaStore: syncMetaDb,
        transport: userId && authReady && online ? transport : undefined,
        previousDecisions: conflictDecisionsRef.current,
      });
      setAssessment(result);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to assess local database.';
      setErrorMessage(msg);
      return null;
    } finally {
      setIsAssessing(false);
    }
  }, [userId, authReady, transport]);

  // Restore saved migration checkpoint on login/ready and run read-only assessment
  useEffect(() => {
    if (!isReady) return;
    let active = true;

    const init = async () => {
      if (userId) {
        const saved = await syncMetaDb.getMigrationState(userId).catch(() => null);
        if (!active) return;
        if (saved) {
          conflictDecisionsRef.current = saved.conflictDecisions ?? {};
          // If the browser closed mid-migration, surface recoverable paused state immediately
          const normalized: MigrationProgressState =
            saved.status === 'migrating'
              ? {
                  ...saved,
                  status: 'paused',
                  stage: 'paused',
                  lastError: 'Previous migration session was interrupted and can resume safely.',
                }
              : saved;
          if (normalized.status === 'paused' && saved.status === 'migrating') {
            await syncMetaDb.saveMigrationState(userId, normalized).catch(() => {});
          }
          setProgress(normalized);
        } else {
          conflictDecisionsRef.current = {};
          setProgress(createInitialMigrationProgress(userId));
        }
      } else {
        conflictDecisionsRef.current = {};
        setProgress(null);
        setVerification(null);
      }
      await runAssessment();
    };

    void init();
    return () => {
      active = false;
    };
  }, [isReady, userId, runAssessment]);

  // Listen for full backup exports performed anywhere in Settings
  useEffect(() => {
    if (!userId) return;
    const handler = (evt: Event) => {
      const detail = (evt as CustomEvent<BackupExportResult>).detail;
      if (!detail) return;
      try {
        const receipt = buildMigrationBackupReceiptFromExport(detail);
        void (async () => {
          const existing =
            (await syncMetaDb.getMigrationState(userId)) ??
            createInitialMigrationProgress(userId, receipt);
          const nextState: MigrationProgressState = {
            ...existing,
            verifiedBackup: receipt,
            updatedAt: new Date().toISOString(),
          };
          await syncMetaDb.saveMigrationState(userId, nextState);
          setProgress(nextState);
        })();
      } catch {
        // Ignore invalid receipt
      }
    };
    window.addEventListener(BACKUP_VERIFIED_EVENT, handler);
    return () => {
      window.removeEventListener(BACKUP_VERIFIED_EVENT, handler);
    };
  }, [userId]);

  const registerVerifiedBackup = useCallback(
    async (result: BackupExportResult): Promise<MigrationBackupReceipt | null> => {
      if (!userId) return null;
      const receipt = buildMigrationBackupReceiptFromExport(result);
      const existing =
        (await syncMetaDb.getMigrationState(userId)) ??
        createInitialMigrationProgress(userId, receipt);
      const nextState: MigrationProgressState = {
        ...existing,
        verifiedBackup: receipt,
        updatedAt: new Date().toISOString(),
      };
      await syncMetaDb.saveMigrationState(userId, nextState);
      setProgress(nextState);
      return receipt;
    },
    [userId]
  );

  const createVerifiedSafetyBackup = useCallback(async (): Promise<boolean> => {
    if (!userId || isBackingUp || isMigrating) return false;
    setIsBackingUp(true);
    setErrorMessage(null);
    try {
      const { backupResult, state } = await createAndVerifyMigrationBackup({
        userId,
        localDb: db,
        metaStore: syncMetaDb,
      });
      triggerBackupDownload(backupResult.blob, backupResult.fileName);
      setProgress(state);
      pushToast({
        type: 'success',
        title: 'Migration safety backup verified',
        description: `${backupResult.fileName} (${backupResult.totalRecords} records, SHA-256 verified).`,
      });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to create verified backup.';
      setErrorMessage(msg);
      pushToast({
        type: 'error',
        title: 'Backup verification failed',
        description: msg,
      });
      return false;
    } finally {
      setIsBackingUp(false);
    }
  }, [userId, isBackingUp, isMigrating, pushToast]);

  const setConflictChoice = useCallback(
    async (conflictId: string, choice: Exclude<MigrationConflictChoice, 'pending'>) => {
      conflictDecisionsRef.current = {
        ...conflictDecisionsRef.current,
        [conflictId]: choice,
      };
      setAssessment((prev) =>
        prev
          ? {
              ...prev,
              conflicts: prev.conflicts.map((c) =>
                c.id === conflictId ? { ...c, choice } : c
              ),
            }
          : prev
      );
      if (runner) {
        const updated = await runner.setConflictDecision(conflictId, choice);
        setProgress(updated);
      }
    },
    [runner]
  );

  const runVerification = useCallback(async (): Promise<MigrationVerificationReport | null> => {
    if (!userId) return null;
    setIsVerifying(true);
    setErrorMessage(null);
    try {
      const report = await verifyMigrationIntegrity({
        userId,
        localDb: db,
        transport,
      });
      setVerification(report);
      return report;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Migration verification failed.';
      setErrorMessage(msg);
      pushToast({
        type: 'error',
        title: 'Verification failed',
        description: msg,
      });
      return null;
    } finally {
      setIsVerifying(false);
    }
  }, [userId, transport, pushToast]);

  const executeMigration = useCallback(
    async (options: { resume?: boolean; retryFailedOnly?: boolean } = {}) => {
      if (!userId || !runner || isMigrating) return null;
      const online = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
      if (!online) {
        const msg = 'Device is offline. Connect to the internet to run cloud migration.';
        setErrorMessage(msg);
        pushToast({ type: 'warning', title: 'Offline', description: msg });
        return null;
      }

      pauseRequestedRef.current = false;
      setIsMigrating(true);
      setErrorMessage(null);

      try {
        if (!assessment || assessment.userId !== userId) {
          throw new Error('Run the local/cloud assessment before assigning this workspace to an account.');
        }
        const verifiedBackup = progress?.verifiedBackup;
        if (!verifiedBackup?.verified || !/^[a-f0-9]{64}$/i.test(verifiedBackup.overallChecksum)) {
          throw new Error('Create and verify a full local backup before assigning this workspace.');
        }
        const currentBackup = await db.exportFullBackup();
        if (currentBackup.overallChecksum !== verifiedBackup.overallChecksum || currentBackup.totalRecords !== verifiedBackup.totalRecords) {
          throw new Error('Local data changed after the safety backup. Refresh and verify the backup before importing.');
        }
        const freshAssessment = await runAssessment();
        if (!freshAssessment || freshAssessment.userId !== userId) {
          throw new Error('The account assessment could not be refreshed; import remains blocked.');
        }
        const binding = await syncMetaDb.beginWorkspaceImport(userId, {
          checksum: verifiedBackup.overallChecksum,
          recordCount: verifiedBackup.totalRecords,
        });
        setWorkspaceBinding(binding);
        window.dispatchEvent(new Event('nihongo-workspace-binding-changed'));
        migrationImportRef.current = true;
        const resultState = options.retryFailedOnly
          ? await runner.retryFailedItems({
              shouldPause: () => pauseRequestedRef.current,
              onProgress: (next) => setProgress(next),
            })
          : await runner.runMigration({
              verifiedBackup: progress?.verifiedBackup ?? null,
              conflictDecisions: conflictDecisionsRef.current,
              resumeExisting: options.resume,
              shouldPause: () => pauseRequestedRef.current,
              onProgress: (next) => setProgress(next),
            });

        setProgress(resultState);
        await reloadFromDatabase();
        await refreshDiagnostics();
        await runAssessment();

        if (resultState.status === 'completed') {
          const verificationResult = await runVerification();
          if (verificationResult?.verified && verificationResult.ownerVerified) {
            const readyBinding = await syncMetaDb.completeWorkspaceImport(userId);
            setWorkspaceBinding(readyBinding);
          } else {
            throw new Error('Import integrity verification did not pass. Sync remains blocked and the original local records are preserved.');
          }
          pushToast({
            type: 'success',
            title: 'Cloud Migration complete',
            description: `${resultState.migratedCount} migrated, ${resultState.skippedCount} deduplicated, ${resultState.pulledCloudOnlyCount} pulled from cloud.`,
          });
        } else if (resultState.status === 'paused') {
          pushToast({
            type: 'info',
            title: 'Migration paused safely',
            description: 'Progress checkpoint saved. You can resume anytime.',
          });
        } else if (resultState.status === 'awaiting-conflicts') {
          pushToast({
            type: 'warning',
            title: 'Conflict decisions required',
            description: 'Choose Keep This Device, Keep Cloud, or Keep Both, then Resume Migration.',
          });
        } else if (resultState.status === 'failed') {
          setErrorMessage(resultState.lastError || 'Some items failed during migration.');
          pushToast({
            type: 'error',
            title: 'Migration encountered errors',
            description: resultState.lastError || 'Use Retry Failed Items to recover.',
          });
        }

        return resultState;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to start migration.';
        setErrorMessage(msg);
        pushToast({
          type: 'error',
          title: 'Migration blocked',
          description: msg,
        });
        return null;
      } finally {
        migrationImportRef.current = false;
        void syncMetaDb.getWorkspaceBinding().then((binding) => {
          setWorkspaceBinding(binding);
          window.dispatchEvent(new Event('nihongo-workspace-binding-changed'));
        }).catch(() => {});
        setIsMigrating(false);
      }
    },
    [
      userId,
      runner,
      isMigrating,
      progress?.verifiedBackup,
      reloadFromDatabase,
      refreshDiagnostics,
      runAssessment,
      runVerification,
      pushToast,
    ]
  );

  const pauseMigration = useCallback(() => {
    pauseRequestedRef.current = true;
  }, []);

  return {
    isAuthenticated,
    workspaceBinding,
    userId,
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
    registerVerifiedBackup,
    setConflictChoice,
    startMigration: () => executeMigration({ resume: false }),
    resumeMigration: () => executeMigration({ resume: true }),
    retryFailedItems: () => executeMigration({ resume: true, retryFailedOnly: true }),
    pauseMigration,
    runVerification,
  };
}
