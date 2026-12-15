import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { db } from "../database/db";
import { assertWorkspaceReadyForSync, syncMetaDb } from "../database/syncMetaDb";
import {
  CloudSyncEngine,
  createFetchSyncTransport,
  SYNC_RETRY_DELAYS_MS,
} from "../services/syncEngine";
import {
  ServerSyncIntegritySummary,
  SyncAutoIntervalMinutes,
  SyncConflictRecord,
  SyncConflictResolution,
  SyncIntegrityReport,
  SyncStatusDiagnostics,
  SyncStatusState,
} from "../types";
import { runSyncIntegrityDiagnostic } from "../services/syncIntegrity";
import { useAuth } from "./useAuth";
import { useNihongoStore } from "./useNihongoStore";
import { useToast } from "./useToast";

interface SyncContextValue {
  diagnostics: SyncStatusDiagnostics;
  conflicts: SyncConflictRecord[];
  isSyncing: boolean;
  isCheckingIntegrity: boolean;
  integrityReport: SyncIntegrityReport | null;
  syncNow: (options?: { manual?: boolean }) => Promise<boolean>;
  resolveConflict: (
    conflictId: string,
    resolution: SyncConflictResolution,
  ) => Promise<boolean>;
  setAutoSyncInterval: (minutes: SyncAutoIntervalMinutes) => Promise<void>;
  refreshDiagnostics: () => Promise<void>;
  runIntegrityCheck: () => Promise<SyncIntegrityReport | null>;
}

const SyncContext = createContext<SyncContextValue | null>(null);

function detectBackgroundSyncSupport(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined")
    return false;
  return (
    "serviceWorker" in navigator &&
    typeof window.ServiceWorkerRegistration !== "undefined" &&
    "sync" in window.ServiceWorkerRegistration.prototype
  );
}

async function tryRegisterBackgroundSyncTag(): Promise<void> {
  if (!detectBackgroundSyncSupport()) return;
  try {
    const existingReg = await navigator.serviceWorker.getRegistration();
    if (!existingReg) return;
    const reg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<null>((resolve) =>
        window.setTimeout(() => resolve(null), 1500),
      ),
    ]);
    if (!reg) return;
    const syncManager = (
      reg as ServiceWorkerRegistration & {
        sync?: { register: (tag: string) => Promise<void> };
      }
    ).sync;
    if (syncManager && typeof syncManager.register === "function") {
      await Promise.race([
        syncManager.register("nihongo-cloud-sync"),
        new Promise<void>((resolve) => window.setTimeout(resolve, 1500)),
      ]);
    }
  } catch {
    // Background Sync registration may be unavailable or denied in preview environments
  }
}

export function SyncProvider({ children }: { children: React.ReactNode }) {
  const { user, isAuthenticated, authReady, authenticatedFetchForUser } = useAuth();
  const { isReady, reloadFromDatabase } = useNihongoStore();
  const { pushToast } = useToast();

  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== "undefined" ? navigator.onLine !== false : true,
  );
  const [isSyncing, setIsSyncing] = useState(false);
  const [isCheckingIntegrity, setIsCheckingIntegrity] = useState(false);
  const [integrityReport, setIntegrityReport] =
    useState<SyncIntegrityReport | null>(null);
  const [conflicts, setConflicts] = useState<SyncConflictRecord[]>([]);
  const [diagnostics, setDiagnostics] = useState<SyncStatusDiagnostics>(() => ({
    status: "local-only",
    lastSyncedAt: null,
    lastSyncedSeq: 0,
    pendingChangesCount: 0,
    conflictCount: 0,
    lastError: null,
    retryCount: 0,
    nextRetryAt: null,
    isOnline:
      typeof navigator !== "undefined" ? navigator.onLine !== false : true,
    backgroundSyncSupported: detectBackgroundSyncSupport(),
    backend: null,
    mediaBackend: null,
    totalCloudRecords: 0,
    autoIntervalMinutes: 5,
  }));

  const syncInFlightRef = useRef(false);
  const queuedSyncRef = useRef(false);
  const debounceTimerRef = useRef<number | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const initialSyncedUserRef = useRef<string | null>(null);
  const lastVisibilitySyncAtRef = useRef<number>(0);

  const userId = isAuthenticated && user ? user.id : null;
  const activeUserIdRef = useRef<string | null>(userId);
  activeUserIdRef.current = userId;

  const transport = useMemo(
    () => createFetchSyncTransport(
      (path, init) => {
        if (!userId) throw new Error('Sign in before syncing this workspace.');
        return authenticatedFetchForUser(userId, path, init);
      },
      async () => {
        if (!userId || activeUserIdRef.current !== userId) throw new Error('The signed-in account changed; this sync operation was cancelled.');
        await assertWorkspaceReadyForSync(syncMetaDb, userId);
        if (activeUserIdRef.current !== userId) throw new Error('The signed-in account changed; this sync operation was cancelled.');
      },
    ),
    [authenticatedFetchForUser, userId],
  );

  const engine = useMemo(() => {
    if (!userId) return null;
    return new CloudSyncEngine({
      userId,
      transport,
      localDb: db,
      metaStore: syncMetaDb,
    });
  }, [userId, transport]);

  const computeEffectiveStatus = useCallback(
    (params: {
      online: boolean;
      syncing: boolean;
      conflictCount: number;
      lastError: string | null;
      pendingChangesCount: number;
      lastSyncedAt: string | null;
      authenticated: boolean;
    }): SyncStatusState => {
      if (!params.authenticated) return "local-only";
      if (params.syncing) return "syncing";
      if (!params.online) return "offline";
      if (params.conflictCount > 0) return "conflict";
      if (params.lastError) return "failed";
      if (params.pendingChangesCount > 0) return "pending";
      return params.lastSyncedAt ? "synced" : "pending";
    },
    [],
  );

  const refreshDiagnostics = useCallback(async () => {
    const liveOnline =
      typeof navigator !== "undefined" ? navigator.onLine !== false : isOnline;
    if (liveOnline !== isOnline) {
      setIsOnline(liveOnline);
    }

    if (!userId || !engine) {
      setConflicts([]);
      setDiagnostics((prev) => ({
        ...prev,
        status: liveOnline ? "local-only" : "offline",
        isOnline: liveOnline,
        conflictCount: 0,
        pendingChangesCount: 0,
        lastSyncedAt: null,
        lastSyncedSeq: 0,
        lastError: null,
        retryCount: 0,
        nextRetryAt: null,
        backend: null,
        mediaBackend: null,
        totalCloudRecords: 0,
      }));
      return;
    }

    try {
      const [checkpoint, activeConflicts, pendingChangesCount] =
        await Promise.all([
          syncMetaDb.getCheckpoint(userId),
          syncMetaDb.listConflicts(userId),
          engine.countPendingLocalChanges().catch(() => 0),
        ]);

      setConflicts(activeConflicts);
      setDiagnostics((prev) => {
        const lastSyncedAt = checkpoint?.lastSyncedAt ?? prev.lastSyncedAt;
        const lastError = checkpoint?.lastError ?? null;
        return {
          ...prev,
          status: computeEffectiveStatus({
            online: liveOnline,
            syncing: syncInFlightRef.current,
            conflictCount: activeConflicts.length,
            lastError,
            pendingChangesCount,
            lastSyncedAt,
            authenticated: true,
          }),
          lastSyncedAt,
          lastSyncedSeq: checkpoint?.lastSyncedSeq ?? 0,
          pendingChangesCount,
          conflictCount: activeConflicts.length,
          lastError,
          retryCount: checkpoint?.retryCount ?? 0,
          nextRetryAt: checkpoint?.nextRetryAt ?? null,
          isOnline: liveOnline,
          autoIntervalMinutes: checkpoint?.autoIntervalMinutes ?? 5,
        };
      });
    } catch {
      // Ignore transient diagnostics read error
    }
  }, [userId, engine, isOnline, computeEffectiveStatus]);

  const clearTimers = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const syncNowRef = useRef<
    (options?: { manual?: boolean }) => Promise<boolean>
  >(async () => false);

  const syncNow = useCallback(
    async (options?: { manual?: boolean }): Promise<boolean> => {
      if (!userId || !engine || !authReady) {
        return false;
      }

      if (activeUserIdRef.current !== userId) return false;
      try {
        await assertWorkspaceReadyForSync(syncMetaDb, userId);
        await transport.assertAuthorized?.();
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Cloud sync is blocked until this workspace is verified for this account.';
        setDiagnostics((prev) => ({ ...prev, status: 'failed', lastError: message }));
        if (options?.manual) pushToast({ type: 'warning', title: 'Sync is blocked', description: message });
        return false;
      }

      const currentlyOnline =
        typeof navigator !== "undefined"
          ? navigator.onLine !== false
          : isOnline;
      if (!currentlyOnline) {
        setIsOnline(false);
        await tryRegisterBackgroundSyncTag();
        await refreshDiagnostics();
        if (options?.manual) {
          pushToast({
            type: "warning",
            title: "Device is offline",
            description:
              "Your changes are saved in IndexedDB and will sync automatically once online.",
          });
        }
        return false;
      }

      if (syncInFlightRef.current) {
        queuedSyncRef.current = true;
        return false;
      }

      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }

      syncInFlightRef.current = true;
      setIsSyncing(true);
      setDiagnostics((prev) => ({
        ...prev,
        status: "syncing",
        lastError: options?.manual ? null : prev.lastError,
      }));

      let success = false;
      try {
        const outcome = await engine.runBidirectionalSync();
        if (outcome.appliedLocalWrites > 0) {
          await reloadFromDatabase();
        }

        const updatedConflicts = await syncMetaDb.listConflicts(userId);
        const checkpoint = await syncMetaDb.getCheckpoint(userId);
        setConflicts(updatedConflicts);

        const nextStatus = computeEffectiveStatus({
          online: true,
          syncing: false,
          conflictCount: updatedConflicts.length,
          lastError: outcome.errorMessage ?? null,
          pendingChangesCount: outcome.pendingChangesCount,
          lastSyncedAt: checkpoint?.lastSyncedAt ?? new Date().toISOString(),
          authenticated: true,
        });

        setDiagnostics((prev) => ({
          ...prev,
          status: nextStatus,
          lastSyncedAt: checkpoint?.lastSyncedAt ?? new Date().toISOString(),
          lastSyncedSeq: outcome.latestSeq,
          pendingChangesCount: outcome.pendingChangesCount,
          conflictCount: updatedConflicts.length,
          lastError: outcome.errorMessage ?? null,
          retryCount: 0,
          nextRetryAt: null,
          isOnline: true,
          backend: outcome.statusSummary?.backend ?? prev.backend,
          mediaBackend:
            outcome.statusSummary?.mediaBackend ?? prev.mediaBackend,
          totalCloudRecords:
            outcome.statusSummary?.totalSyncedRecords ?? prev.totalCloudRecords,
          autoIntervalMinutes:
            checkpoint?.autoIntervalMinutes ?? prev.autoIntervalMinutes,
        }));

        if (options?.manual) {
          if (updatedConflicts.length > 0) {
            pushToast({
              type: "warning",
              title: `${updatedConflicts.length} sync conflict${updatedConflicts.length === 1 ? "" : "s"} need attention`,
              description:
                "Review and choose which version to keep in Settings or Account.",
            });
          } else if (outcome.errorMessage) {
            pushToast({
              type: "warning",
              title: "Cloud Sync needs attention",
              description: outcome.errorMessage,
            });
          } else {
            pushToast({
              type: "success",
              title: "Cloud Sync complete",
              description: `Pulled ${outcome.pulledCount}, pushed ${outcome.pushedCount} update${
                outcome.pushedCount === 1 ? "" : "s"
              }.`,
            });
          }
        }
        success = true;
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Cloud Sync failed.";
        const onlineAfter =
          typeof navigator !== "undefined"
            ? navigator.onLine !== false
            : isOnline;
        const checkpoint = await syncMetaDb
          .getCheckpoint(userId)
          .catch(() => null);
        const nextRetryCount = (checkpoint?.retryCount ?? 0) + 1;
        const delayMs =
          SYNC_RETRY_DELAYS_MS[
            Math.min(nextRetryCount - 1, SYNC_RETRY_DELAYS_MS.length - 1)
          ];
        const nextRetryIso = onlineAfter
          ? new Date(Date.now() + delayMs).toISOString()
          : null;

        if (checkpoint) {
          await syncMetaDb
            .saveCheckpoint({
              ...checkpoint,
              lastError: message,
              retryCount: nextRetryCount,
              nextRetryAt: nextRetryIso,
              updatedAt: new Date().toISOString(),
            })
            .catch(() => {});
        }

        const activeConflicts = await syncMetaDb
          .listConflicts(userId)
          .catch(() => []);
        const pendingCount = await engine
          .countPendingLocalChanges()
          .catch(() => 0);

        setDiagnostics((prev) => ({
          ...prev,
          status: !onlineAfter ? "offline" : "failed",
          isOnline: onlineAfter,
          lastError: message,
          retryCount: nextRetryCount,
          nextRetryAt: nextRetryIso,
          conflictCount: activeConflicts.length,
          pendingChangesCount: pendingCount,
        }));

        if (!onlineAfter) {
          await tryRegisterBackgroundSyncTag();
        } else if (nextRetryCount <= 6) {
          retryTimerRef.current = window.setTimeout(() => {
            void syncNowRef.current({ manual: false });
          }, delayMs);
        }

        if (options?.manual) {
          pushToast({
            type: "error",
            title: "Cloud Sync failed",
            description: message,
          });
        }
      } finally {
        syncInFlightRef.current = false;
        setIsSyncing(false);
        if (queuedSyncRef.current) {
          queuedSyncRef.current = false;
          window.setTimeout(() => {
            void syncNowRef.current({ manual: false });
          }, 250);
        }
      }

      return success;
    },
    [
      userId,
      engine,
      transport,
      authReady,
      isOnline,
      refreshDiagnostics,
      pushToast,
      reloadFromDatabase,
      computeEffectiveStatus,
    ],
  );

  useEffect(() => {
    syncNowRef.current = syncNow;
  }, [syncNow]);

  const resolveConflict = useCallback(
    async (
      conflictId: string,
      resolution: SyncConflictResolution,
    ): Promise<boolean> => {
      if (!userId || !engine || syncInFlightRef.current) return false;
      const target = conflicts.find((c) => c.id === conflictId);
      if (!target) return false;

      const currentlyOnline =
        typeof navigator !== "undefined"
          ? navigator.onLine !== false
          : isOnline;

      syncInFlightRef.current = true;
      setIsSyncing(true);
      setDiagnostics((prev) => ({
        ...prev,
        status: currentlyOnline ? "syncing" : "offline",
      }));

      try {
        const outcome = await engine.resolveConflict(target, resolution, {
          deferNetworkSync: !currentlyOnline,
        });
        await reloadFromDatabase();
        const remainingConflicts = await syncMetaDb.listConflicts(userId);
        const checkpoint = await syncMetaDb.getCheckpoint(userId);
        setConflicts(remainingConflicts);
        setDiagnostics((prev) => ({
          ...prev,
          status: computeEffectiveStatus({
            online: currentlyOnline,
            syncing: false,
            conflictCount: remainingConflicts.length,
            lastError: null,
            pendingChangesCount: outcome.pendingChangesCount,
            lastSyncedAt: checkpoint?.lastSyncedAt ?? prev.lastSyncedAt,
            authenticated: true,
          }),
          isOnline: currentlyOnline,
          lastSyncedAt: checkpoint?.lastSyncedAt ?? prev.lastSyncedAt,
          lastSyncedSeq: outcome.latestSeq,
          pendingChangesCount: outcome.pendingChangesCount,
          conflictCount: remainingConflicts.length,
          lastError: null,
          retryCount: 0,
          nextRetryAt: null,
          totalCloudRecords:
            outcome.statusSummary?.totalSyncedRecords ?? prev.totalCloudRecords,
        }));
        if (!currentlyOnline) {
          await tryRegisterBackgroundSyncTag();
        }
        pushToast({
          type: "success",
          title: "Conflict resolved",
          description: currentlyOnline
            ? `${target.summaryLabel} synchronized cleanly.`
            : `${target.summaryLabel} resolved locally — changes will sync once back online.`,
        });
        return true;
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : "Unable to resolve sync conflict.";
        pushToast({
          type: "error",
          title: "Conflict resolution failed",
          description: msg,
        });
        await refreshDiagnostics();
        return false;
      } finally {
        syncInFlightRef.current = false;
        setIsSyncing(false);
      }
    },
    [
      userId,
      engine,
      conflicts,
      reloadFromDatabase,
      computeEffectiveStatus,
      isOnline,
      pushToast,
      refreshDiagnostics,
    ],
  );

  const runIntegrityCheck =
    useCallback(async (): Promise<SyncIntegrityReport | null> => {
      if (!userId) return null;
      setIsCheckingIntegrity(true);
      try {
        const online =
          typeof navigator !== "undefined"
            ? navigator.onLine !== false
            : isOnline;
        const report = await runSyncIntegrityDiagnostic({
          userId,
          localDb: db,
          metaStore: syncMetaDb,
          fetchServerIntegrity: online
            ? () =>
                transport.fetchJson<ServerSyncIntegritySummary>(
                  "/api/sync/integrity",
                  {
                    method: "GET",
                  },
                )
            : undefined,
        });
        setIntegrityReport(report);
        return report;
      } catch (err) {
        pushToast({
          type: "error",
          title: "Integrity check failed",
          description:
            err instanceof Error
              ? err.message
              : "Unable to verify data integrity.",
        });
        return null;
      } finally {
        setIsCheckingIntegrity(false);
      }
    }, [userId, isOnline, transport, pushToast]);

  const setAutoSyncInterval = useCallback(
    async (minutes: SyncAutoIntervalMinutes) => {
      setDiagnostics((prev) => ({ ...prev, autoIntervalMinutes: minutes }));
      if (!userId) return;
      const existing = await syncMetaDb.getCheckpoint(userId);
      await syncMetaDb.saveCheckpoint({
        userId,
        lastSyncedSeq: existing?.lastSyncedSeq ?? 0,
        lastSyncedAt: existing?.lastSyncedAt ?? null,
        lastError: existing?.lastError ?? null,
        retryCount: existing?.retryCount ?? 0,
        nextRetryAt: existing?.nextRetryAt ?? null,
        autoIntervalMinutes: minutes,
        updatedAt: new Date().toISOString(),
      });
    },
    [userId],
  );

  // Track online/offline status & auto-sync upon reconnect (including missed OS online events)
  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      setDiagnostics((prev) => ({
        ...prev,
        isOnline: true,
        status: computeEffectiveStatus({
          online: true,
          syncing: syncInFlightRef.current,
          conflictCount: prev.conflictCount,
          lastError: prev.lastError,
          pendingChangesCount: prev.pendingChangesCount,
          lastSyncedAt: prev.lastSyncedAt,
          authenticated: Boolean(userId),
        }),
      }));
      if (userId) {
        void syncNowRef.current({ manual: false });
      }
    };
    const handleOffline = () => {
      setIsOnline(false);
      setDiagnostics((prev) => ({
        ...prev,
        isOnline: false,
        status: "offline",
      }));
    };
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    let offlineRecoveryTimer: number | null = null;
    if (!isOnline) {
      offlineRecoveryTimer = window.setInterval(() => {
        if (typeof navigator !== "undefined" && navigator.onLine !== false) {
          handleOnline();
        }
      }, 1000);
    }

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      if (offlineRecoveryTimer !== null) {
        window.clearInterval(offlineRecoveryTimer);
      }
    };
  }, [userId, isOnline, computeEffectiveStatus]);

  // Initial sync on login / app startup once IndexedDB + auth are ready
  useEffect(() => {
    if (!isReady) return;
    if (!userId || !authReady) {
      initialSyncedUserRef.current = null;
      setIntegrityReport(null);
      clearTimers();
      void refreshDiagnostics();
      return;
    }

    if (initialSyncedUserRef.current !== userId) {
      initialSyncedUserRef.current = userId;
      setIntegrityReport(null);
      void refreshDiagnostics().then(() => {
        if (typeof navigator === "undefined" || navigator.onLine !== false) {
          void syncNowRef.current({ manual: false });
        }
      });
    }
  }, [isReady, userId, authReady, clearTimers, refreshDiagnostics]);

  // Debounced automatic sync whenever local IndexedDB stores are mutated by user actions
  useEffect(() => {
    const unsubscribe = db.subscribeMutations(() => {
      void refreshDiagnostics();
      if (!userId) return;

      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        void tryRegisterBackgroundSyncTag();
        return;
      }

      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        void syncNowRef.current({ manual: false });
      }, 1500);
    });

    return () => {
      unsubscribe();
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [userId, refreshDiagnostics]);

  // Android suspension, tab switch, and pagehide recovery independent of periodic interval
  useEffect(() => {
    if (!userId || !authReady) return;

    const triggerResumeRecovery = () => {
      const now = Date.now();
      if (now - lastVisibilitySyncAtRef.current < 5000) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false)
        return;
      setIsOnline(true);
      lastVisibilitySyncAtRef.current = now;
      void syncNowRef.current({ manual: false });
    };

    const flushPendingBeforeSuspend = () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
        if (typeof navigator === "undefined" || navigator.onLine !== false) {
          void syncNowRef.current({ manual: false });
        } else {
          void tryRegisterBackgroundSyncTag();
        }
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        triggerResumeRecovery();
      } else if (document.visibilityState === "hidden") {
        flushPendingBeforeSuspend();
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", triggerResumeRecovery);
    window.addEventListener("pagehide", flushPendingBeforeSuspend);

    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", triggerResumeRecovery);
      window.removeEventListener("pagehide", flushPendingBeforeSuspend);
    };
  }, [userId, authReady]);

  // Configurable periodic background polling when foregrounded
  useEffect(() => {
    if (!userId || !authReady || diagnostics.autoIntervalMinutes <= 0) return;
    const intervalMs = diagnostics.autoIntervalMinutes * 60 * 1000;
    const id = window.setInterval(() => {
      if (
        document.visibilityState === "visible" &&
        navigator.onLine !== false
      ) {
        void syncNowRef.current({ manual: false });
      }
    }, intervalMs);

    return () => {
      window.clearInterval(id);
    };
  }, [userId, authReady, diagnostics.autoIntervalMinutes]);

  useEffect(() => clearTimers, [clearTimers]);

  return (
    <SyncContext.Provider
      value={{
        diagnostics,
        conflicts,
        isSyncing,
        isCheckingIntegrity,
        integrityReport,
        syncNow,
        resolveConflict,
        setAutoSyncInterval,
        refreshDiagnostics,
        runIntegrityCheck,
      }}
    >
      {children}
    </SyncContext.Provider>
  );
}

export function useSync(): SyncContextValue {
  const ctx = useContext(SyncContext);
  if (!ctx) {
    throw new Error("useSync must be used inside SyncProvider");
  }
  return ctx;
}
