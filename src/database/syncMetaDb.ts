import {
  MigrationProgressState,
  SyncAutoIntervalMinutes,
  SyncConflictRecord,
  SyncStoreName,
} from '../types';

const SYNC_META_DB_NAME = 'nihongo_studio_sync_meta';
const SYNC_META_DB_VERSION = 1;

const CHECKPOINTS_STORE = 'checkpoints';
const RECORD_STATES_STORE = 'recordStates';
const CONFLICTS_STORE = 'conflicts';
// A reserved row in the existing checkpoints store keeps this addition
// backwards-compatible with browsers that already opened sync-meta v1.
const WORKSPACE_BINDING_KEY = '__nihongo_studio_workspace_binding__';
const MEDIA_UPLOAD_RECOVERY_PREFIX = '__nihongo_studio_media_upload_recovery__::';

export interface MediaUploadRecoveryState {
  userId: string;
  storeName: 'audioFiles' | 'speakingRecordings';
  recordId: string;
  sha256Checksum: string;
  status: 'uploading' | 'unresolved';
  objectKey: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface LocalWorkspaceBinding {
  ownerUserId: string;
  status: 'importing' | 'ready';
  backupChecksum: string;
  backupRecordCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface SyncUserCheckpoint {
  userId: string;
  lastSyncedSeq: number;
  lastSyncedAt: string | null;
  lastError: string | null;
  retryCount: number;
  nextRetryAt: string | null;
  autoIntervalMinutes: SyncAutoIntervalMinutes;
  updatedAt: string;
}

export interface SyncTrackedRecordState {
  compoundKey: string;
  userId: string;
  storeName: SyncStoreName;
  recordId: string;
  serverVersion: number;
  payloadHash: string;
  deletedAt: string | null;
  updatedAt: string;
}

export interface StoredSyncConflict extends SyncConflictRecord {
  compoundKey: string;
}

export interface SyncMetaStorageAdapter {
  getCheckpoint(userId: string): Promise<SyncUserCheckpoint | null>;
  saveCheckpoint(checkpoint: SyncUserCheckpoint): Promise<void>;
  listRecordStates(userId: string): Promise<SyncTrackedRecordState[]>;
  upsertRecordStates(userId: string, states: SyncTrackedRecordState[]): Promise<void>;
  deleteRecordStates(userId: string, keys: Array<{ storeName: SyncStoreName; recordId: string }>): Promise<void>;
  listConflicts(userId: string): Promise<SyncConflictRecord[]>;
  upsertConflicts(userId: string, conflicts: SyncConflictRecord[]): Promise<void>;
  removeConflict(userId: string, storeName: SyncStoreName, recordId: string): Promise<void>;
  getMigrationState(userId: string): Promise<MigrationProgressState | null>;
  saveMigrationState(userId: string, state: MigrationProgressState): Promise<void>;
  clearMigrationState(userId: string): Promise<void>;
  clearUserSyncMeta(userId: string): Promise<void>;
  getWorkspaceBinding(): Promise<LocalWorkspaceBinding | null>;
  beginWorkspaceImport(userId: string, backup: { checksum: string; recordCount: number }): Promise<LocalWorkspaceBinding>;
  completeWorkspaceImport(userId: string): Promise<LocalWorkspaceBinding>;
  getMediaUploadRecovery(state: Pick<MediaUploadRecoveryState, 'userId' | 'storeName' | 'recordId' | 'sha256Checksum'>): Promise<MediaUploadRecoveryState | null>;
  saveMediaUploadRecovery(state: MediaUploadRecoveryState): Promise<void>;
  clearMediaUploadRecovery(state: Pick<MediaUploadRecoveryState, 'userId' | 'storeName' | 'recordId' | 'sha256Checksum'>): Promise<void>;
}

function mediaUploadRecoveryKey(state: Pick<MediaUploadRecoveryState, 'userId' | 'storeName' | 'recordId' | 'sha256Checksum'>): string {
  return `${MEDIA_UPLOAD_RECOVERY_PREFIX}${encodeURIComponent(state.userId)}::${state.storeName}::${encodeURIComponent(state.recordId)}::${state.sha256Checksum.toLowerCase()}`;
}

export function buildSyncCompoundKey(
  userId: string,
  storeName: SyncStoreName,
  recordId: string
): string {
  return `${userId}::${storeName}::${recordId}`;
}

export function buildMigrationCheckpointKey(userId: string): string {
  return `migration::${userId}`;
}

export class InMemorySyncMetaStore implements SyncMetaStorageAdapter {
  private checkpoints = new Map<string, SyncUserCheckpoint>();
  private recordStates = new Map<string, SyncTrackedRecordState>();
  private conflicts = new Map<string, StoredSyncConflict>();
  private workspaceBinding: LocalWorkspaceBinding | null = null;

  async getWorkspaceBinding(): Promise<LocalWorkspaceBinding | null> {
    return this.workspaceBinding ? { ...this.workspaceBinding } : null;
  }

  async beginWorkspaceImport(userId: string, backup: { checksum: string; recordCount: number }): Promise<LocalWorkspaceBinding> {
    if (!/^[a-f0-9]{64}$/i.test(backup.checksum) || !Number.isInteger(backup.recordCount) || backup.recordCount < 0) throw new Error('A verified full backup is required before assigning this workspace.');
    const current = this.workspaceBinding;
    if (current && current.ownerUserId !== userId) {
      throw new Error('This local workspace belongs to another account.');
    }
    const now = new Date().toISOString();
    this.workspaceBinding = current
      ? { ...current, status: 'importing', backupChecksum: backup.checksum, backupRecordCount: backup.recordCount, updatedAt: now }
      : { ownerUserId: userId, status: 'importing', backupChecksum: backup.checksum, backupRecordCount: backup.recordCount, createdAt: now, updatedAt: now };
    return { ...this.workspaceBinding };
  }

  async completeWorkspaceImport(userId: string): Promise<LocalWorkspaceBinding> {
    const current = this.workspaceBinding;
    if (!current || current.ownerUserId !== userId) {
      throw new Error('This local workspace is not assigned to the authenticated account.');
    }
    this.workspaceBinding = { ...current, status: 'ready', updatedAt: new Date().toISOString() };
    return { ...this.workspaceBinding };
  }

  async getMediaUploadRecovery(state: Pick<MediaUploadRecoveryState, 'userId' | 'storeName' | 'recordId' | 'sha256Checksum'>): Promise<MediaUploadRecoveryState | null> {
    const row = this.checkpoints.get(mediaUploadRecoveryKey(state)) as (SyncUserCheckpoint & { mediaUploadRecovery?: MediaUploadRecoveryState }) | undefined;
    return row?.mediaUploadRecovery ? { ...row.mediaUploadRecovery } : null;
  }

  async saveMediaUploadRecovery(state: MediaUploadRecoveryState): Promise<void> {
    const key = mediaUploadRecoveryKey(state);
    this.checkpoints.set(key, {
      userId: key,
      lastSyncedSeq: 0,
      lastSyncedAt: null,
      lastError: state.lastError,
      retryCount: 0,
      nextRetryAt: null,
      autoIntervalMinutes: 5,
      updatedAt: state.updatedAt,
      mediaUploadRecovery: { ...state },
    } as SyncUserCheckpoint & { mediaUploadRecovery: MediaUploadRecoveryState });
  }

  async clearMediaUploadRecovery(state: Pick<MediaUploadRecoveryState, 'userId' | 'storeName' | 'recordId' | 'sha256Checksum'>): Promise<void> {
    this.checkpoints.delete(mediaUploadRecoveryKey(state));
  }

  async getCheckpoint(userId: string): Promise<SyncUserCheckpoint | null> {
    const found = this.checkpoints.get(userId);
    return found ? { ...found } : null;
  }

  async saveCheckpoint(checkpoint: SyncUserCheckpoint): Promise<void> {
    this.checkpoints.set(checkpoint.userId, { ...checkpoint });
  }

  async listRecordStates(userId: string): Promise<SyncTrackedRecordState[]> {
    return Array.from(this.recordStates.values())
      .filter((s) => s.userId === userId)
      .map((s) => ({ ...s }));
  }

  async upsertRecordStates(userId: string, states: SyncTrackedRecordState[]): Promise<void> {
    for (const s of states) {
      const key = buildSyncCompoundKey(userId, s.storeName, s.recordId);
      this.recordStates.set(key, { ...s, userId, compoundKey: key });
    }
  }

  async deleteRecordStates(
    userId: string,
    keys: Array<{ storeName: SyncStoreName; recordId: string }>
  ): Promise<void> {
    for (const item of keys) {
      this.recordStates.delete(buildSyncCompoundKey(userId, item.storeName, item.recordId));
    }
  }

  async listConflicts(userId: string): Promise<SyncConflictRecord[]> {
    return Array.from(this.conflicts.values())
      .filter((c) => c.userId === userId)
      .map(({ compoundKey: _ignored, ...rest }) => structuredClone(rest));
  }

  async upsertConflicts(userId: string, conflicts: SyncConflictRecord[]): Promise<void> {
    for (const c of conflicts) {
      const compoundKey = buildSyncCompoundKey(userId, c.storeName, c.recordId);
      this.conflicts.set(compoundKey, { ...structuredClone(c), userId, compoundKey });
    }
  }

  async removeConflict(userId: string, storeName: SyncStoreName, recordId: string): Promise<void> {
    this.conflicts.delete(buildSyncCompoundKey(userId, storeName, recordId));
  }

  async getMigrationState(userId: string): Promise<MigrationProgressState | null> {
    const raw = this.checkpoints.get(buildMigrationCheckpointKey(userId)) as
      | (SyncUserCheckpoint & { migrationState?: MigrationProgressState })
      | undefined;
    return raw?.migrationState ? structuredClone(raw.migrationState) : null;
  }

  async saveMigrationState(userId: string, state: MigrationProgressState): Promise<void> {
    const key = buildMigrationCheckpointKey(userId);
    this.checkpoints.set(key, {
      userId: key,
      lastSyncedSeq: 0,
      lastSyncedAt: null,
      lastError: state.lastError,
      retryCount: 0,
      nextRetryAt: null,
      autoIntervalMinutes: 5,
      updatedAt: state.updatedAt,
      migrationState: structuredClone(state),
    } as SyncUserCheckpoint & { migrationState: MigrationProgressState });
  }

  async clearMigrationState(userId: string): Promise<void> {
    this.checkpoints.delete(buildMigrationCheckpointKey(userId));
  }

  async clearUserSyncMeta(userId: string): Promise<void> {
    this.checkpoints.delete(userId);
    this.checkpoints.delete(buildMigrationCheckpointKey(userId));
    for (const [k, v] of this.recordStates.entries()) {
      if (v.userId === userId) this.recordStates.delete(k);
    }
    for (const [k, v] of this.conflicts.entries()) {
      if (v.userId === userId) this.conflicts.delete(k);
    }
  }
}

class IndexedSyncMetaStore implements SyncMetaStorageAdapter {
  private dbPromise: Promise<IDBDatabase> | null = null;
  private memoryFallback = new InMemorySyncMetaStore();

  async getWorkspaceBinding(): Promise<LocalWorkspaceBinding | null> {
    if (typeof indexedDB === 'undefined') return this.memoryFallback.getWorkspaceBinding();
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHECKPOINTS_STORE, 'readonly');
      const req = tx.objectStore(CHECKPOINTS_STORE).get(WORKSPACE_BINDING_KEY);
      req.onsuccess = () => {
        const row = req.result as (LocalWorkspaceBinding & { userId: string }) | undefined;
        resolve(row ? { ownerUserId: row.ownerUserId, status: row.status, backupChecksum: row.backupChecksum, backupRecordCount: row.backupRecordCount, createdAt: row.createdAt, updatedAt: row.updatedAt } : null);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async beginWorkspaceImport(userId: string, backup: { checksum: string; recordCount: number }): Promise<LocalWorkspaceBinding> {
    if (typeof indexedDB === 'undefined') return this.memoryFallback.beginWorkspaceImport(userId, backup);
    if (!/^[a-f0-9]{64}$/i.test(backup.checksum) || !Number.isInteger(backup.recordCount) || backup.recordCount < 0) throw new Error('A verified full backup is required before assigning this workspace.');
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHECKPOINTS_STORE, 'readwrite');
      const store = tx.objectStore(CHECKPOINTS_STORE);
      const req = store.get(WORKSPACE_BINDING_KEY);
      let binding: LocalWorkspaceBinding | null = null;
      req.onsuccess = () => {
        const existing = req.result as (LocalWorkspaceBinding & { userId: string }) | undefined;
        if (existing && existing.ownerUserId !== userId) {
          tx.abort();
          return;
        }
        const now = new Date().toISOString();
        binding = existing
          ? { ownerUserId: userId, status: 'importing', backupChecksum: backup.checksum, backupRecordCount: backup.recordCount, createdAt: existing.createdAt, updatedAt: now }
          : { ownerUserId: userId, status: 'importing', backupChecksum: backup.checksum, backupRecordCount: backup.recordCount, createdAt: now, updatedAt: now };
        store.put({ ...binding, userId: WORKSPACE_BINDING_KEY });
      };
      tx.oncomplete = () => binding ? resolve(binding) : reject(new Error('Workspace ownership could not be recorded.'));
      tx.onerror = () => reject(tx.error ?? new Error('Workspace ownership could not be recorded.'));
      tx.onabort = () => reject(new Error('This local workspace belongs to another account.'));
      req.onerror = () => reject(req.error ?? new Error('Workspace ownership could not be read.'));
    });
  }

  async completeWorkspaceImport(userId: string): Promise<LocalWorkspaceBinding> {
    if (typeof indexedDB === 'undefined') return this.memoryFallback.completeWorkspaceImport(userId);
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHECKPOINTS_STORE, 'readwrite');
      const store = tx.objectStore(CHECKPOINTS_STORE);
      const req = store.get(WORKSPACE_BINDING_KEY);
      let binding: LocalWorkspaceBinding | null = null;
      req.onsuccess = () => {
        const current = req.result as (LocalWorkspaceBinding & { userId: string }) | undefined;
        if (!current || current.ownerUserId !== userId) {
          tx.abort();
          return;
        }
        binding = { ownerUserId: userId, status: 'ready', backupChecksum: current.backupChecksum, backupRecordCount: current.backupRecordCount, createdAt: current.createdAt, updatedAt: new Date().toISOString() };
        store.put({ ...binding, userId: WORKSPACE_BINDING_KEY });
      };
      tx.oncomplete = () => binding ? resolve(binding) : reject(new Error('Workspace ownership could not be completed.'));
      tx.onerror = () => reject(tx.error ?? new Error('Workspace ownership could not be completed.'));
      tx.onabort = () => reject(new Error('This local workspace is not assigned to the authenticated account.'));
      req.onerror = () => reject(req.error ?? new Error('Workspace ownership could not be read.'));
    });
  }

  async getMediaUploadRecovery(state: Pick<MediaUploadRecoveryState, 'userId' | 'storeName' | 'recordId' | 'sha256Checksum'>): Promise<MediaUploadRecoveryState | null> {
    if (typeof indexedDB === 'undefined') return this.memoryFallback.getMediaUploadRecovery(state);
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHECKPOINTS_STORE, 'readonly');
      const req = tx.objectStore(CHECKPOINTS_STORE).get(mediaUploadRecoveryKey(state));
      req.onsuccess = () => {
        const row = req.result as { mediaUploadRecovery?: MediaUploadRecoveryState } | undefined;
        resolve(row?.mediaUploadRecovery ? { ...row.mediaUploadRecovery } : null);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async saveMediaUploadRecovery(state: MediaUploadRecoveryState): Promise<void> {
    if (typeof indexedDB === 'undefined') return this.memoryFallback.saveMediaUploadRecovery(state);
    const db = await this.open();
    const key = mediaUploadRecoveryKey(state);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHECKPOINTS_STORE, 'readwrite');
      tx.objectStore(CHECKPOINTS_STORE).put({
        userId: key,
        lastSyncedSeq: 0,
        lastSyncedAt: null,
        lastError: state.lastError,
        retryCount: 0,
        nextRetryAt: null,
        autoIntervalMinutes: 5,
        updatedAt: state.updatedAt,
        mediaUploadRecovery: { ...state },
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async clearMediaUploadRecovery(state: Pick<MediaUploadRecoveryState, 'userId' | 'storeName' | 'recordId' | 'sha256Checksum'>): Promise<void> {
    if (typeof indexedDB === 'undefined') return this.memoryFallback.clearMediaUploadRecovery(state);
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHECKPOINTS_STORE, 'readwrite');
      tx.objectStore(CHECKPOINTS_STORE).delete(mediaUploadRecoveryKey(state));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = indexedDB.open(SYNC_META_DB_NAME, SYNC_META_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(CHECKPOINTS_STORE)) {
          db.createObjectStore(CHECKPOINTS_STORE, { keyPath: 'userId' });
        }
        if (!db.objectStoreNames.contains(RECORD_STATES_STORE)) {
          const store = db.createObjectStore(RECORD_STATES_STORE, { keyPath: 'compoundKey' });
          store.createIndex('userId', 'userId', { unique: false });
        }
        if (!db.objectStoreNames.contains(CONFLICTS_STORE)) {
          const store = db.createObjectStore(CONFLICTS_STORE, { keyPath: 'compoundKey' });
          store.createIndex('userId', 'userId', { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          this.dbPromise = null;
        };
        db.onclose = () => {
          this.dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        this.dbPromise = null;
        reject(req.error ?? new Error('Failed to open sync metadata IndexedDB'));
      };
    });
    return this.dbPromise;
  }

  async getCheckpoint(userId: string): Promise<SyncUserCheckpoint | null> {
    if (typeof indexedDB === 'undefined') {
      return this.memoryFallback.getCheckpoint(userId);
    }
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHECKPOINTS_STORE, 'readonly');
      const req = tx.objectStore(CHECKPOINTS_STORE).get(userId);
      req.onsuccess = () => resolve((req.result as SyncUserCheckpoint | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  }

  async saveCheckpoint(checkpoint: SyncUserCheckpoint): Promise<void> {
    if (typeof indexedDB === 'undefined') {
      return this.memoryFallback.saveCheckpoint(checkpoint);
    }
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHECKPOINTS_STORE, 'readwrite');
      tx.objectStore(CHECKPOINTS_STORE).put(checkpoint);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async listRecordStates(userId: string): Promise<SyncTrackedRecordState[]> {
    if (typeof indexedDB === 'undefined') {
      return this.memoryFallback.listRecordStates(userId);
    }
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(RECORD_STATES_STORE, 'readonly');
      const idx = tx.objectStore(RECORD_STATES_STORE).index('userId');
      const req = idx.getAll(userId);
      req.onsuccess = () => resolve((req.result as SyncTrackedRecordState[]) ?? []);
      req.onerror = () => reject(req.error);
    });
  }

  async upsertRecordStates(userId: string, states: SyncTrackedRecordState[]): Promise<void> {
    if (states.length === 0) return;
    if (typeof indexedDB === 'undefined') {
      return this.memoryFallback.upsertRecordStates(userId, states);
    }
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(RECORD_STATES_STORE, 'readwrite');
      const store = tx.objectStore(RECORD_STATES_STORE);
      for (const s of states) {
        const compoundKey = buildSyncCompoundKey(userId, s.storeName, s.recordId);
        store.put({ ...s, userId, compoundKey });
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async deleteRecordStates(
    userId: string,
    keys: Array<{ storeName: SyncStoreName; recordId: string }>
  ): Promise<void> {
    if (keys.length === 0) return;
    if (typeof indexedDB === 'undefined') {
      return this.memoryFallback.deleteRecordStates(userId, keys);
    }
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(RECORD_STATES_STORE, 'readwrite');
      const store = tx.objectStore(RECORD_STATES_STORE);
      for (const item of keys) {
        store.delete(buildSyncCompoundKey(userId, item.storeName, item.recordId));
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async listConflicts(userId: string): Promise<SyncConflictRecord[]> {
    if (typeof indexedDB === 'undefined') {
      return this.memoryFallback.listConflicts(userId);
    }
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CONFLICTS_STORE, 'readonly');
      const idx = tx.objectStore(CONFLICTS_STORE).index('userId');
      const req = idx.getAll(userId);
      req.onsuccess = () => {
        const rows = (req.result as StoredSyncConflict[]) ?? [];
        resolve(rows.map(({ compoundKey: _ignored, ...rest }) => rest));
      };
      req.onerror = () => reject(req.error);
    });
  }

  async upsertConflicts(userId: string, conflicts: SyncConflictRecord[]): Promise<void> {
    if (conflicts.length === 0) return;
    if (typeof indexedDB === 'undefined') {
      return this.memoryFallback.upsertConflicts(userId, conflicts);
    }
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CONFLICTS_STORE, 'readwrite');
      const store = tx.objectStore(CONFLICTS_STORE);
      for (const c of conflicts) {
        const compoundKey = buildSyncCompoundKey(userId, c.storeName, c.recordId);
        store.put({ ...c, userId, compoundKey });
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async removeConflict(userId: string, storeName: SyncStoreName, recordId: string): Promise<void> {
    if (typeof indexedDB === 'undefined') {
      return this.memoryFallback.removeConflict(userId, storeName, recordId);
    }
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CONFLICTS_STORE, 'readwrite');
      tx.objectStore(CONFLICTS_STORE).delete(buildSyncCompoundKey(userId, storeName, recordId));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async getMigrationState(userId: string): Promise<MigrationProgressState | null> {
    if (typeof indexedDB === 'undefined') {
      return this.memoryFallback.getMigrationState(userId);
    }
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHECKPOINTS_STORE, 'readonly');
      const req = tx.objectStore(CHECKPOINTS_STORE).get(buildMigrationCheckpointKey(userId));
      req.onsuccess = () => {
        const res = req.result as (SyncUserCheckpoint & { migrationState?: MigrationProgressState }) | undefined;
        resolve(res?.migrationState ?? null);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async saveMigrationState(userId: string, state: MigrationProgressState): Promise<void> {
    if (typeof indexedDB === 'undefined') {
      return this.memoryFallback.saveMigrationState(userId, state);
    }
    const db = await this.open();
    const key = buildMigrationCheckpointKey(userId);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHECKPOINTS_STORE, 'readwrite');
      tx.objectStore(CHECKPOINTS_STORE).put({
        userId: key,
        lastSyncedSeq: 0,
        lastSyncedAt: null,
        lastError: state.lastError,
        retryCount: 0,
        nextRetryAt: null,
        autoIntervalMinutes: 5,
        updatedAt: state.updatedAt,
        migrationState: state,
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async clearMigrationState(userId: string): Promise<void> {
    if (typeof indexedDB === 'undefined') {
      return this.memoryFallback.clearMigrationState(userId);
    }
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHECKPOINTS_STORE, 'readwrite');
      tx.objectStore(CHECKPOINTS_STORE).delete(buildMigrationCheckpointKey(userId));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async clearUserSyncMeta(userId: string): Promise<void> {
    if (typeof indexedDB === 'undefined') {
      return this.memoryFallback.clearUserSyncMeta(userId);
    }
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([CHECKPOINTS_STORE, RECORD_STATES_STORE, CONFLICTS_STORE], 'readwrite');
      tx.objectStore(CHECKPOINTS_STORE).delete(userId);
      tx.objectStore(CHECKPOINTS_STORE).delete(buildMigrationCheckpointKey(userId));

      const rsStore = tx.objectStore(RECORD_STATES_STORE);
      const rsReq = rsStore.index('userId').getAllKeys(userId);
      rsReq.onsuccess = () => {
        for (const k of rsReq.result ?? []) rsStore.delete(k);
      };

      const cfStore = tx.objectStore(CONFLICTS_STORE);
      const cfReq = cfStore.index('userId').getAllKeys(userId);
      cfReq.onsuccess = () => {
        for (const k of cfReq.result ?? []) cfStore.delete(k);
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
}

export const syncMetaDb = new IndexedSyncMetaStore();

export async function assertWorkspaceReadyForSync(
  metaStore: SyncMetaStorageAdapter,
  userId: string,
): Promise<void> {
  const binding = await metaStore.getWorkspaceBinding();
  if (!binding || binding.status !== 'ready' || binding.ownerUserId !== userId) {
    throw new Error('Cloud sync is blocked. This local workspace is not verified for the signed-in account. Use the account import flow after creating a verified backup.');
  }
  if (!/^[a-f0-9]{64}$/i.test(binding.backupChecksum)) {
    throw new Error('Cloud sync is blocked because the required verified backup receipt is missing.');
  }
  const migration = await metaStore.getMigrationState(userId);
  if (migration?.status !== 'completed' || !migration.verifiedBackup?.verified || migration.verifiedBackup.overallChecksum !== binding.backupChecksum) {
    throw new Error('Cloud sync is blocked until the verified account import and integrity assessment are complete.');
  }
}
