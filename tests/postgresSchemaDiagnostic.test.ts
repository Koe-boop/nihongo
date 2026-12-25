import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadProductionDiagnosticEnv } from '../scripts/postgresSchemaDiagnostic.ts';
import {
  createInitialReport,
  inReadOnlyTransaction,
  loadDiagnosticProductionConfig,
  parseDiagnosticArgs,
  runDiagnostic,
  sanitizeDiagnosticError,
  selectRows,
  summarizeMigrationLedger,
} from '../server/db/schemaDiagnostic.ts';
import type { QueryExecutor } from '../server/db/migrations.ts';
import type { MigrationTargetSummary } from '../server/db/migrationSafety.ts';

const target: MigrationTargetSummary = {
  target: 'production',
  databaseHost: 'configured.example.com',
  databaseName: 'configured_db',
  sslMode: 'verify-full',
};

const available = [
  {
    version: 1,
    name: 'initial',
    fileName: '001_initial.sql',
    checksum: 'checksum-1',
  },
  {
    version: 2,
    name: 'auth',
    fileName: '002_auth.sql',
    checksum: 'checksum-2',
  },
];

test('diagnostic CLI requires exactly the production target', () => {
  assert.equal(parseDiagnosticArgs(['--target', 'production']), 'production');
  assert.throws(() => parseDiagnosticArgs([]), /Usage/);
  assert.throws(
    () => parseDiagnosticArgs(['--target', 'development']),
    /Usage/,
  );
  assert.throws(
    () => parseDiagnosticArgs(['--target', 'production', 'extra']),
    /Usage/,
  );
});

test('production diagnostic validation requires production labels and TLS verification', () => {
  assert.throws(() => loadDiagnosticProductionConfig({}), /NODE_ENV/);
  const env = {
    NODE_ENV: 'production',
    DEPLOYMENT_ENV: 'production',
    DATABASE_TARGET: 'production',
    DATABASE_URL: 'postgresql://user@configured.example.com:5432/configured_db',
    DATABASE_EXPECTED_HOST: 'configured.example.com',
    PG_SSL_MODE: 'verify-full',
  };
  const result = loadDiagnosticProductionConfig(env);
  assert.equal(result.target.databaseHost, 'configured.example.com');
  assert.equal(result.config.sslMode, 'verify-full');
  assert.throws(
    () =>
      loadDiagnosticProductionConfig({
        ...env,
        PG_SSL_MODE: 'require',
      }),
    /verify-full/,
  );
});

test('migration ledger summary handles pending, unknown, mismatch, and missing ledger states', () => {
  const result = summarizeMigrationLedger(
    available,
    [
      { version: 1, name: 'initial', checksum: 'checksum-1' },
      { version: 99, name: 'future', checksum: 'future-checksum' },
    ],
    true,
    true,
  );
  assert.deepEqual(result.pending, [2]);
  assert.deepEqual(result.unknown, [{ version: 99, name: 'future' }]);
  assert.equal(result.complete, true);

  const mismatch = summarizeMigrationLedger(
    available,
    [{ version: 2, name: 'auth', checksum: 'changed' }],
    true,
    true,
  );
  assert.equal(mismatch.checksumMismatches.length, 1);
  assert.equal(mismatch.checksumMismatches[0]?.expectedChecksum, 'checksum-2');
  assert.equal(mismatch.checksumMismatches[0]?.appliedChecksum, 'changed');

  const missing = summarizeMigrationLedger(available, [], false, true);
  assert.equal(missing.exists, false);
  assert.deepEqual(missing.pending, [1, 2]);
  assert.equal(missing.complete, true);

  const filesUnavailable = summarizeMigrationLedger(available, [], true, false);
  assert.equal(filesUnavailable.complete, false);
  assert.deepEqual(filesUnavailable.pending, []);
});

test('diagnostic transactions and statement guard permit only read-only SQL', async () => {
  const statements: string[] = [];
  const client = {
    query: async (text: string) => {
      statements.push(text);
      return { rows: [], rowCount: 0 };
    },
  } as unknown as QueryExecutor;

  await inReadOnlyTransaction(client, async () => {
    await selectRows(client, 'SELECT 1');
  });
  assert.deepEqual(statements, ['BEGIN READ ONLY', 'SELECT 1', 'ROLLBACK']);
  await assert.rejects(
    () => selectRows(client, 'DELETE FROM user_profiles'),
    /Only SELECT and SHOW/,
  );
  assert.ok(!statements.some((statement) => statement.startsWith('DELETE')));
});

test('database errors are sanitized and current user is redacted in the full diagnostic', async () => {
  const error = Object.assign(
    new Error(
      'postgresql://user:secret@example.com/db password=secret token=secret',
    ),
    { code: '42501' },
  );
  const safeError = sanitizeDiagnosticError(error, 'test');
  assert.equal(safeError.code, '42501');
  assert.equal(safeError.message, 'Permission denied for database diagnostic query.');
  assert.ok(!JSON.stringify(safeError).includes('secret'));

  const statements: string[] = [];
  const client = {
    query: async (text: string) => {
      statements.push(text);
      if (text.includes('inet_server_addr')) {
        return {
          rows: [
            {
              server_address: '127.0.0.1',
              server_port: 5432,
              database_name: 'configured_db',
              current_user: 'sensitive-user',
              current_schema: 'public',
              current_schemas: ['public', 'pg_catalog'],
            },
          ],
          rowCount: 1,
        };
      }
      if (text === 'SHOW search_path') {
        return { rows: [{ search_path: 'public' }], rowCount: 1 };
      }
      if (text.includes('SELECT EXISTS')) {
        return { rows: [{ ledger_exists: false }], rowCount: 1 };
      }
      if (text.includes('information_schema.tables')) {
        return { rows: [{ table_name: 'user_profiles' }], rowCount: 1 };
      }
      if (text.includes('information_schema.columns')) {
        return {
          rows: [
            {
              table_name: 'user_profiles',
              column_name: 'id',
              data_type: 'text',
              is_nullable: 'NO',
              ordinal_position: 1,
            },
          ],
          rowCount: 1,
        };
      }
      if (text.includes('table_constraints')) {
        return {
          rows: [{ table_name: 'user_profiles', column_name: 'id' }],
          rowCount: 1,
        };
      }
      if (text.includes('pg_indexes')) {
        return {
          rows: [
            {
              tablename: 'user_profiles',
              indexname: 'user_profiles_pkey',
              indexdef: 'unique index on user_profiles(id)',
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as QueryExecutor;

  const report = createInitialReport(target);
  await runDiagnostic(client, report);
  assert.equal(report.actual?.currentUser, '[redacted]');
  assert.equal(report.actual?.currentUserPresent, true);
  assert.equal(report.actual?.searchPath, 'public');
  assert.equal(report.authentication.relations[0]?.exists, true);
  assert.equal(report.authentication.relations[1]?.exists, false);
  assert.equal(report.authentication.relations[2]?.exists, false);
  assert.equal(report.authentication.relations[0]?.columns[0]?.name, 'id');
  assert.deepEqual(report.authentication.relations[0]?.primaryKey, ['id']);
  assert.equal(report.migrationLedger.exists, false);
  assert.ok(report.migrationLedger.pending.length > 0);
  assert.deepEqual(report.errors, []);
  assert.ok(!JSON.stringify(report).includes('sensitive-user'));
  for (const statement of statements) {
    if (statement === 'BEGIN READ ONLY' || statement === 'ROLLBACK') continue;
    assert.match(statement, /^\s*(SELECT|SHOW)\b/i);
  }
});

test('diagnostic env loader reads .env.production without overriding explicit env or falling back to .env', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nihongo-diag-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(
    path.join(dir, '.env'),
    'NODE_ENV=development\nDEPLOYMENT_ENV=development\nDATABASE_TARGET=development\nDATABASE_URL=postgresql://dev@localhost:5432/dev\nPG_SSL_MODE=disable\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, '.env.production'),
    [
      'NODE_ENV=production',
      'DEPLOYMENT_ENV=production',
      'DATABASE_TARGET=production',
      'DATABASE_URL=postgresql://prod@configured.example.com:5432/configured_db',
      'DATABASE_EXPECTED_HOST=configured.example.com',
      'PG_SSL_MODE=verify-full',
    ].join('\n'),
    'utf8',
  );

  const loaded = loadProductionDiagnosticEnv({}, dir);
  const validated = loadDiagnosticProductionConfig(loaded);
  assert.equal(validated.target.target, 'production');
  assert.equal(validated.target.databaseHost, 'configured.example.com');
  assert.equal(validated.config.sslMode, 'verify-full');

  // Explicit env vars win over .env.production.
  const overridden = loadProductionDiagnosticEnv({ NODE_ENV: 'development' }, dir);
  assert.equal(overridden.NODE_ENV, 'development');
  assert.throws(() => loadDiagnosticProductionConfig(overridden), /NODE_ENV/);

  // Missing .env.production must NEVER fall back to .env development credentials.
  const devOnlyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nihongo-diag-dev-only-'));
  t.after(() => fs.rmSync(devOnlyDir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(devOnlyDir, '.env'),
    'NODE_ENV=production\nDEPLOYMENT_ENV=production\nDATABASE_TARGET=production\nDATABASE_URL=postgresql://dev@localhost:5432/dev\nPG_SSL_MODE=verify-full\n',
    'utf8',
  );
  const noProd = loadProductionDiagnosticEnv({}, devOnlyDir);
  assert.equal(noProd.DATABASE_URL, undefined);
  assert.throws(() => loadDiagnosticProductionConfig(noProd), /NODE_ENV/);
});
