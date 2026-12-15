import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemorySyncMetaStore, assertWorkspaceReadyForSync } from '../src/database/syncMetaDb.ts';
import { createInitialMigrationProgress } from '../src/services/dataMigration.ts';
import { createFetchSyncTransport } from '../src/services/syncEngine.ts';

const backup = {
  verified: true,
  fileName: 'synthetic-backup.json',
  fileSizeBytes: 1,
  overallChecksum: 'a'.repeat(64),
  totalRecords: 0,
  totalBinaryFiles: 0,
  createdAt: new Date(0).toISOString(),
};

test('workspace gate blocks unassigned, importing, other-account and incomplete-assessment states', async () => {
  const meta = new InMemorySyncMetaStore();
  await assert.rejects(() => assertWorkspaceReadyForSync(meta, 'account-a'), /not verified/i);
  await assert.rejects(() => meta.beginWorkspaceImport('account-a', { checksum: 'bad', recordCount: 0 }), /verified full backup/i);

  await meta.beginWorkspaceImport('account-a', { checksum: backup.overallChecksum, recordCount: backup.totalRecords });
  await assert.rejects(() => meta.beginWorkspaceImport('account-b', { checksum: backup.overallChecksum, recordCount: 0 }), /belongs to another account/i);
  await assert.rejects(() => assertWorkspaceReadyForSync(meta, 'account-a'), /not verified/i);
  await meta.completeWorkspaceImport('account-a');
  await assert.rejects(() => assertWorkspaceReadyForSync(meta, 'account-a'), /integrity assessment/i);

  const migration = createInitialMigrationProgress('account-a', backup);
  migration.status = 'completed';
  migration.completedAt = new Date().toISOString();
  await meta.saveMigrationState('account-a', migration);
  await assertWorkspaceReadyForSync(meta, 'account-a');
  await assert.rejects(() => assertWorkspaceReadyForSync(meta, 'account-b'), /not verified/i);
});

test('sync transport rechecks account context after network response before returning data', async () => {
  let activeUser = 'account-a';
  let calls = 0;
  const transport = createFetchSyncTransport(async () => {
    calls += 1;
    activeUser = 'account-b';
    return new Response(JSON.stringify({ changes: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }, async () => {
    if (activeUser !== 'account-a') throw new Error('The signed-in account changed; operation cancelled.');
  });

  await assert.rejects(() => transport.fetchJson('/api/sync/pull'), /account changed/i);
  assert.equal(calls, 1);
});
