import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  EXPECTED_CLOUD_SCHEMA_TABLES,
  loadMigrationFiles,
  runPostgresMigrations,
  verifyExpectedTablesExist,
} from '../server/db/migrations.ts';
import type { QueryExecutor } from '../server/db/migrations.ts';

const MIGRATION_007 = 'server/db/migrations/007_rls_runtime_policies.sql';
const EXPECTED_TABLES: readonly string[] = EXPECTED_CLOUD_SCHEMA_TABLES;
const APP_TABLES = EXPECTED_TABLES.filter(
  (table) => table !== 'schema_migrations' && table !== 'rate_limit_buckets',
);

interface PolicyRow {
  name: string;
  table: string;
  command: string;
  role: string;
  definition: string;
}

function read007(): string {
  return fs.readFileSync(MIGRATION_007, 'utf8');
}

function executable007(): string {
  // Comments document prohibitions; only executable SQL is a policy/grant contract.
  return read007().replace(/--[^\r\n]*/g, '');
}

function policyRows(sql = executable007()): PolicyRow[] {
  return Array.from(
    sql.matchAll(
      /CREATE\s+POLICY\s+(\w+)\s+ON\s+public\.(\w+)\s+FOR\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\s+TO\s+(\w+)([^;]*);/gi,
    ),
    (match) => ({
      name: match[1]!,
      table: match[2]!,
      command: match[3]!.toUpperCase(),
      role: match[4]!,
      definition: (match[5] ?? '').replace(/\s+/g, ' ').trim(),
    }),
  );
}

async function createdTableNames(): Promise<Set<string>> {
  const migrations = await loadMigrationFiles();
  const tables = new Set<string>();
  for (const migration of migrations.filter((item) => item.version <= 6)) {
    for (const match of migration.sql.matchAll(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+public\.(\w+)/gi,
    )) {
      tables.add(match[1]!);
    }
  }
  return tables;
}

test('migration discovery orders 001-007 and computes unique checksums', async () => {
  const migrations = await loadMigrationFiles();
  assert.deepEqual(
    migrations.map((migration) => migration.version),
    [1, 2, 3, 4, 5, 6, 7],
  );
  const migration007 = migrations[6];
  assert.ok(migration007);
  assert.equal(migration007.name, 'rls_runtime_policies');
  const checksums = migrations.map((migration) => migration.checksum);
  assert.equal(new Set(checksums).size, migrations.length);
  for (const migration of migrations) {
    assert.match(migration.checksum, /^[0-9a-f]{64}$/);
  }
});

test('migrations 001-006 create exactly the expected application inventory', async () => {
  assert.deepEqual(
    [...await createdTableNames()].sort(),
    [...EXPECTED_TABLES].sort(),
  );
});

test('migration 007 enables RLS on every expected cloud schema table', () => {
  const sql = executable007();
  for (const table of EXPECTED_TABLES) {
    assert.match(
      sql,
      new RegExp(
        `ALTER\\s+TABLE\\s+public\\.${table}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY\\s*;`,
        'i',
      ),
      `missing ENABLE ROW LEVEL SECURITY for ${table}`,
    );
  }
  assert.equal(
    (sql.match(/ENABLE\s+ROW\s+LEVEL\s+SECURITY/gi) ?? []).length,
    EXPECTED_TABLES.length,
  );
  assert.doesNotMatch(sql, /DISABLE\s+ROW\s+LEVEL\s+SECURITY/i);
});

test('migration 007 defines full DML policies for every application table', () => {
  const policies = policyRows();
  for (const table of APP_TABLES) {
    const matching = policies.filter(
      (policy) => policy.table === table && policy.role === 'nihongo_runtime',
    );
    assert.equal(matching.length, 1, `missing runtime policy for ${table}`);
    assert.equal(matching[0]!.command, 'ALL');
    assert.equal(matching[0]!.definition, 'USING (true) WITH CHECK (true)');
  }
});

test('runtime DML table privileges remain in the hardening configuration', () => {
  const hardeningSql = fs.readFileSync(
    'docs/security/supabase-role-hardening.sql',
    'utf8',
  );
  assert.match(
    hardeningSql,
    /ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE\s+ON TABLES TO nihongo_runtime/i,
  );
  assert.match(
    hardeningSql,
    /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public\.%I TO nihongo_runtime/i,
  );
  assert.match(
    hardeningSql,
    /tablename NOT IN \('schema_migrations', 'rate_limit_buckets'\)/i,
  );
});

test('migration 007 limits runtime policies to application tables and the ledger', () => {
  const runtimeTables = policyRows()
    .filter((policy) => policy.role === 'nihongo_runtime')
    .map((policy) => policy.table)
    .sort();
  assert.deepEqual(runtimeTables, [...APP_TABLES, 'schema_migrations'].sort());
});

test('migration 007 keeps the ledger read-only for runtime', () => {
  const ledgerPolicies = policyRows().filter(
    (policy) => policy.table === 'schema_migrations',
  );
  assert.equal(ledgerPolicies.length, 1);
  assert.equal(ledgerPolicies[0]!.role, 'nihongo_runtime');
  assert.equal(ledgerPolicies[0]!.command, 'SELECT');
  assert.equal(ledgerPolicies[0]!.definition, 'USING (true)');
  assert.ok(
    !ledgerPolicies.some((policy) =>
      ['ALL', 'INSERT', 'UPDATE', 'DELETE'].includes(policy.command),
    ),
  );

  const runnerSql = fs.readFileSync('server/db/migrations.ts', 'utf8');
  const hardeningSql = fs.readFileSync(
    'docs/security/supabase-role-hardening.sql',
    'utf8',
  );
  for (const sql of [runnerSql, hardeningSql]) {
    assert.match(
      sql,
      /REVOKE\s+INSERT,\s+UPDATE,\s+DELETE\s+ON\s+TABLE\s+public\.schema_migrations\s+FROM\s+nihongo_runtime/i,
    );
    assert.match(
      sql,
      /GRANT\s+SELECT\s+ON\s+TABLE\s+public\.schema_migrations\s+TO\s+nihongo_runtime/i,
    );
  }
});

test('migration 007 keeps rate limits limiter-only with no runtime policy', () => {
  const rateLimitPolicies = policyRows().filter(
    (policy) => policy.table === 'rate_limit_buckets',
  );
  assert.equal(rateLimitPolicies.length, 1);
  assert.equal(rateLimitPolicies[0]!.role, 'nihongo_limiter');
  assert.equal(rateLimitPolicies[0]!.command, 'ALL');
  assert.equal(
    rateLimitPolicies[0]!.definition,
    'USING (true) WITH CHECK (true)',
  );
  assert.ok(!rateLimitPolicies.some((policy) => policy.role === 'nihongo_runtime'));

  const limiterMigration = fs.readFileSync(
    'server/db/migrations/005_shared_rate_limits.sql',
    'utf8',
  );
  const hardeningSql = fs.readFileSync(
    'docs/security/supabase-role-hardening.sql',
    'utf8',
  );
  for (const sql of [limiterMigration, hardeningSql]) {
    assert.match(
      sql,
      /REVOKE\s+ALL\s+PRIVILEGES\s+ON\s+TABLE\s+public\.rate_limit_buckets\s+FROM\s+nihongo_runtime/i,
    );
    assert.match(
      sql,
      /GRANT\s+SELECT,\s+INSERT,\s+UPDATE,\s+DELETE\s+ON\s+TABLE\s+public\.rate_limit_buckets\s+TO\s+nihongo_limiter/i,
    );
  }
});

test('migration 007 grants policies only to intended server roles and scope', () => {
  const sql = executable007();
  const policies = policyRows(sql);
  const forbiddenRoles = new Set(['PUBLIC', 'anon', 'authenticated', 'service_role']);
  const allowedRoles = new Set(['nihongo_runtime', 'nihongo_limiter']);
  for (const policy of policies) {
    assert.ok(EXPECTED_TABLES.includes(policy.table), `unexpected table ${policy.table}`);
    assert.ok(!forbiddenRoles.has(policy.role), `forbidden policy role ${policy.role}`);
    assert.ok(allowedRoles.has(policy.role), `unexpected policy role ${policy.role}`);
  }
  assert.doesNotMatch(sql, /\bTO\s+(PUBLIC|anon|authenticated|service_role)\b/i);
  assert.doesNotMatch(sql, /\bBYPASSRLS\b/i);
  assert.doesNotMatch(sql, /\bALTER\s+ROLE\b/i);
  assert.doesNotMatch(sql, /\b(?:CREATE|DROP|ALTER)\s+EVENT\s+TRIGGER\b/i);
  assert.doesNotMatch(sql, /\b(?:GRANT|REVOKE)\b/i);
  assert.doesNotMatch(sql, /\b(?:auth\.uid|current_setting|request\.jwt)\b/i);
  assert.doesNotMatch(sql, /\bSET\s+(?:LOCAL|SESSION)\b/i);

  const hardeningSql = fs.readFileSync(
    'docs/security/supabase-role-hardening.sql',
    'utf8',
  );
  assert.match(
    hardeningSql,
    /REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public\s+FROM anon, authenticated, service_role/i,
  );
  assert.match(
    hardeningSql,
    /ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES\s+FROM anon, authenticated, service_role/i,
  );
});

test('migration 007 policies are idempotent and deterministic', () => {
  const sql = executable007();
  const drops = Array.from(
    sql.matchAll(
      /DROP\s+POLICY\s+IF\s+EXISTS\s+(\w+)\s+ON\s+public\.(\w+)\s*;/gi,
    ),
    (match) => `${match[1]}@${match[2]}`,
  );
  const creates = policyRows(sql).map((policy) => `${policy.name}@${policy.table}`);
  assert.equal(drops.length, creates.length);
  assert.deepEqual([...drops].sort(), [...creates].sort());
});

test('migration 007 is registered in the ledger exactly once by the runner', async () => {
  const migrations = await loadMigrationFiles();
  const migration007 = migrations.find((migration) => migration.version === 7);
  assert.ok(migration007);
  const applied = new Map<number, { version: number; name: string; checksum: string }>();
  const executedMigrationSql: string[] = [];

  const runInMockTx = async <T>(
    fn: (client: QueryExecutor) => Promise<T>,
  ): Promise<T> =>
    fn({
      query: async <R = Record<string, unknown>>(
        sql: string,
        params?: unknown[],
      ): Promise<{ rows: R[]; rowCount: number | null }> => {
        const statement = sql.trim();
        if (statement.startsWith('SELECT pg_advisory_xact_lock')) {
          return { rows: [], rowCount: 0 };
        }
        if (
          statement.startsWith(
            'SELECT version, name, checksum FROM public.schema_migrations',
          )
        ) {
          return {
            rows: Array.from(applied.values()) as unknown as R[],
            rowCount: applied.size,
          };
        }
        if (statement.startsWith('INSERT INTO public.schema_migrations')) {
          const [version, name, checksum] = params as [number, string, string];
          applied.set(version, { version, name, checksum });
          return { rows: [] as R[], rowCount: 1 };
        }
        if (migrations.some((migration) => migration.sql.trim() === statement)) {
          executedMigrationSql.push(statement);
        }
        return { rows: [] as R[], rowCount: 0 };
      },
    });

  const firstRun = await runPostgresMigrations(runInMockTx);
  assert.deepEqual(firstRun.newlyApplied, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(firstRun.latestVersion, 7);
  assert.deepEqual(applied.get(7), {
    version: 7,
    name: 'rls_runtime_policies',
    checksum: migration007.checksum,
  });
  assert.equal(
    executedMigrationSql.filter((sql) => sql === migration007.sql.trim()).length,
    1,
  );

  const secondRun = await runPostgresMigrations(runInMockTx);
  assert.deepEqual(secondRun.newlyApplied, []);
  assert.deepEqual(secondRun.alreadyApplied, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(
    executedMigrationSql.filter((sql) => sql === migration007.sql.trim()).length,
    1,
  );
});

test('expected-table verification accepts the complete inventory and reports missing tables', async () => {
  const executorFor = (tables: readonly string[]): QueryExecutor => ({
    query: async <R = Record<string, unknown>>(sql: string) => {
      assert.match(sql, /pg_catalog\.pg_tables/i);
      return {
        rows: tables.map((table_name) => ({ table_name })) as unknown as R[],
        rowCount: tables.length,
      };
    },
  });

  const complete = await verifyExpectedTablesExist(executorFor(EXPECTED_TABLES));
  assert.equal(complete.ok, true);
  assert.deepEqual(complete.missingTables, []);

  const missing = await verifyExpectedTablesExist(
    executorFor(EXPECTED_TABLES.filter((table) => table !== 'auth_sessions')),
  );
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missingTables, ['auth_sessions']);
});
