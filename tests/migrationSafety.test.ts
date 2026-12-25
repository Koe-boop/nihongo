import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  getPostgresHost,
  isSupabaseSessionPoolerHostname,
  inspectMigrationConnectionIdentity,
  parseMigrationCommandArgs,
  productionMigrationApprovalPhrase,
  validateDistinctMigrationUser,
  validateMigrationConnectionIdentity,
  validateMigrationTarget,
  validateProductionResourceTargets,
} from '../server/db/migrationSafety.ts';

function targetEnv(target: 'development' | 'staging' | 'production') {
  return {
    NODE_ENV: target === 'development' ? 'development' : 'production',
    DEPLOYMENT_ENV: target,
    DATABASE_TARGET: target,
    DATABASE_URL:
      target === 'development'
        ? 'postgresql://test-user:test-password@localhost:5432/test_db'
        : 'postgresql://test-user:test-password@db.example.test:5432/test_db',
    DATABASE_EXPECTED_HOST: target === 'development' ? undefined : 'db.example.test',
    PG_SSL_MODE: target === 'development' ? 'disable' : 'verify-full',
  };
}

test('migration commands require an explicit mode and environment target', () => {
  assert.deepEqual(parseMigrationCommandArgs(['status', '--target', 'staging']), {
    mode: 'status',
    target: 'staging',
  });
  assert.deepEqual(parseMigrationCommandArgs(['apply', '--target', 'production']), {
    mode: 'apply',
    target: 'production',
  });
  assert.throws(() => parseMigrationCommandArgs(['apply']), /Usage:/);
  assert.throws(() => parseMigrationCommandArgs(['apply', '--target', 'prod']), /Usage:/);
  assert.throws(() => parseMigrationCommandArgs(['status', '--target', 'staging', '--yes']), /Usage:/);
});

test('migration apply requires a distinct PostgreSQL username from runtime', () => {
  validateDistinctMigrationUser(
    'postgresql://migrator:synthetic@db.example.test:5432/app',
    'postgresql://runtime:synthetic@db.example.test:5432/app',
  );
  assert.throws(
    () => validateDistinctMigrationUser(
      'postgresql://same:synthetic@db.example.test:5432/app',
      'postgresql://same:synthetic@db.example.test:5432/app',
    ),
    /separate migration role/,
  );
  assert.throws(() => validateDistinctMigrationUser(undefined, undefined), /valid connection URIs/);
});

test('migration and runtime URLs must identify the same database without comparing credentials', () => {
  validateDistinctMigrationUser(
    'postgresql://migrator:one@DB.example.test:5432/app%20data',
    'postgres://runtime:two@db.example.test/app%20data',
  );
  assert.throws(
    () => validateDistinctMigrationUser(
      'postgresql://migrator:one@db.example.test:5432/other',
      'postgresql://runtime:two@db.example.test:5432/app',
    ),
    /same host, port, and database/
  );
  assert.throws(
    () => validateDistinctMigrationUser(
      'postgresql://migrator:one@other.example.test:5432/app',
      'postgresql://runtime:two@db.example.test:5432/app',
    ),
    /same host, port, and database/
  );
  assert.throws(
    () => validateDistinctMigrationUser(
      'postgresql://migrator:one@db.example.test:6432/app',
      'postgresql://runtime:two@db.example.test:5432/app',
    ),
    /same host, port, and database/
  );
  assert.throws(
    () => validateDistinctMigrationUser(
      'postgresql://migrator:one@db.example.test:5432/app%2Fother',
      'postgresql://runtime:two@db.example.test:5432/app',
    ),
    /same host, port, and database/
  );
});

test('migration URL validation errors do not disclose credentials', async () => {
  const { scrubDatabaseSecrets } = await import('../server/db/postgres.ts');
  assert.equal(
    scrubDatabaseSecrets('failed postgresql://runtime:private-password@db.example.test:5432/app'),
    'failed postgresql://[REDACTED]'
  );
});

test('reviewed Supabase role script keeps runtime, migration, and limiter roles separate', () => {
  const sql = fs.readFileSync('docs/security/supabase-role-hardening.sql', 'utf8');
  const limiterMigration = fs.readFileSync('server/db/migrations/005_shared_rate_limits.sql', 'utf8');
  assert.match(sql, /CREATE ROLE nihongo_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/i);
  assert.match(sql, /CREATE ROLE nihongo_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/i);
  assert.match(sql, /CREATE ROLE nihongo_limiter LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/i);
  assert.match(limiterMigration, /REVOKE ALL PRIVILEGES ON TABLE public\.rate_limit_buckets\s+FROM nihongo_runtime, anon, authenticated, service_role/i);
  assert.doesNotMatch(sql.replace(/--.*$/gm, ''), /auth\.uid\s*\(/i);
  assert.doesNotMatch(sql, /CREATE ROLE IF NOT EXISTS/i);
  assert.match(sql, /tablename NOT IN \('schema_migrations', 'rate_limit_buckets'\)/);
  assert.match(sql, /REVOKE ALL PRIVILEGES ON TABLE public\.rate_limit_buckets FROM nihongo_runtime/);
  assert.match(sql, /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public\.rate_limit_buckets TO nihongo_limiter/);
  assert.match(sql, /migration 007 policy design/);
});

test('migration target validation rejects environment mismatches and unverified remote TLS', () => {
  assert.throws(
    () => validateMigrationTarget('production', targetEnv('staging')),
    /DEPLOYMENT_ENV must match/
  );
  const mismatchedDatabase = targetEnv('staging');
  mismatchedDatabase.DATABASE_TARGET = 'production';
  assert.throws(
    () => validateMigrationTarget('staging', mismatchedDatabase),
    /DATABASE_TARGET must match/
  );
  const weakTls = targetEnv('staging');
  weakTls.PG_SSL_MODE = 'require';
  assert.throws(() => validateMigrationTarget('staging', weakTls), /verify-full/);
  const remoteDevelopment = targetEnv('development');
  remoteDevelopment.DATABASE_URL = 'postgresql://test-user:test-password@remote.example.test:5432/dev_db';
  assert.throws(() => validateMigrationTarget('development', remoteDevelopment), /verify-full/);
  assert.equal(validateMigrationTarget('development', targetEnv('development')).databaseHost, 'localhost');
  const dockerDevelopment = targetEnv('development');
  dockerDevelopment.DATABASE_URL = 'postgresql://test-user:test-password@postgres:5432/dev_db';
  assert.equal(validateMigrationTarget('development', dockerDevelopment).databaseHost, 'postgres');
  const wrongExpectedHost = targetEnv('staging');
  wrongExpectedHost.DATABASE_EXPECTED_HOST = 'other.example.test';
  assert.throws(
    () => validateMigrationTarget('staging', wrongExpectedHost),
    /DATABASE_EXPECTED_HOST must match/
  );
  assert.throws(
    () => validateMigrationTarget('staging', { ...targetEnv('staging'), DATABASE_URL: 'MY_DATABASE_URL' }),
    /DATABASE_URL must be configured/
  );
});

test('validated target summary never includes the database username or password', () => {
  const summary = validateMigrationTarget('production', targetEnv('production'));
  assert.equal(summary.databaseHost, 'db.example.test');
  assert.equal(summary.databaseName, 'test_db');
  assert.equal(summary.sslMode, 'verify-full');
  assert.equal(getPostgresHost(targetEnv('production').DATABASE_URL), 'db.example.test');
  assert.equal(getPostgresHost('not a url'), null);
  assert.equal(JSON.stringify(summary).includes('test-password'), false);
  assert.equal(
    productionMigrationApprovalPhrase(summary),
    'APPLY MIGRATIONS TO production db.example.test/test_db'
  );
});

test('production status requires its explicit read-only connection instead of DATABASE_URL', () => {
  const env = {
    ...targetEnv('production'),
    MIGRATION_STATUS_DATABASE_URL: undefined,
  };
  assert.throws(
    () => validateMigrationTarget('production', env, 'MIGRATION_STATUS_DATABASE_URL'),
    /MIGRATION_STATUS_DATABASE_URL must be configured/
  );
});

test('migration connection identity rejects wrong database, port, search path, and server', () => {
  const connectionUrl = 'postgresql://migrator:synthetic@db.example.test:5432/test_db';
  const valid = {
    database: 'test_db',
    currentUser: 'migrator',
    currentSchema: 'public',
    currentSchemas: ['public'],
    searchPath: '"$user", public',
    serverAddress: '192.0.2.10',
    serverPort: 5432,
  };
  const options = {
    expectedServerAddresses: ['192.0.2.10'],
    requireServerAddress: true,
  };
  assert.doesNotThrow(() => validateMigrationConnectionIdentity(valid, connectionUrl, options));
  assert.throws(
    () => validateMigrationConnectionIdentity({ ...valid, database: 'other_db' }, connectionUrl),
    /Connected database/
  );
  assert.throws(
    () => validateMigrationConnectionIdentity({ ...valid, serverPort: 6432 }, connectionUrl),
    /Connected PostgreSQL port/
  );
  assert.throws(
    () => validateMigrationConnectionIdentity(
      { ...valid, currentSchema: 'other', currentSchemas: ['other'] },
      connectionUrl
    ),
    /search_path/
  );
  assert.throws(
    () => validateMigrationConnectionIdentity(
      { ...valid, serverAddress: '192.0.2.99' },
      connectionUrl,
      options
    ),
    /server address/
  );
  assert.throws(
    () => validateMigrationConnectionIdentity(
      { ...valid, serverAddress: null },
      connectionUrl,
      options
    ),
    /server address/
  );
});

test('migration identity inspection uses catalog metadata without exposing connection strings', async () => {
  const statements: string[] = [];
  const identity = await inspectMigrationConnectionIdentity({
    query: async <R = Record<string, unknown>>(sql: string) => {
      statements.push(sql);
      return {
        rows: [{
          database: 'test_db',
          current_user: 'migrator',
          current_schema: 'public',
          current_schemas: ['public'],
          search_path: 'public',
          server_address: '192.0.2.10',
          server_port: 5432,
        }] as unknown as R[],
        rowCount: 1,
      };
    },
  });
  assert.match(statements[0] || '', /current_database\(\)/i);
  assert.match(statements[0] || '', /current_setting\('search_path'\)/i);
  assert.equal(identity.database, 'test_db');
  assert.equal(identity.currentSchema, 'public');
  assert.equal(JSON.stringify(identity).includes('synthetic'), false);
});

test('production server refuses mismatched database or R2 environment labels', () => {
  const base = {
    isProductionRuntime: true,
    deploymentEnv: 'staging',
    databaseConfigured: true,
    databaseTarget: 'staging',
    databaseSslMode: 'verify-full',
    databaseHost: 'db.example.test',
    databaseExpectedHost: 'db.example.test',
    r2Configured: true,
    r2Target: 'staging',
    r2BucketName: 'nihongo-staging',
    r2ExpectedBucketName: 'nihongo-staging',
  };
  assert.doesNotThrow(() => validateProductionResourceTargets(base));
  assert.throws(
    () => validateProductionResourceTargets({ ...base, databaseTarget: 'production' }),
    /DATABASE_TARGET must match/
  );
  assert.throws(
    () => validateProductionResourceTargets({ ...base, databaseSslMode: 'require' }),
    /TLS certificate verification/
  );
  assert.throws(
    () => validateProductionResourceTargets({ ...base, databaseExpectedHost: 'production.example.test' }),
    /DATABASE_EXPECTED_HOST must match/
  );
  assert.throws(
    () => validateProductionResourceTargets({ ...base, r2Target: 'production' }),
    /R2_TARGET must match/
  );
  assert.throws(
    () => validateProductionResourceTargets({ ...base, r2ExpectedBucketName: 'nihongo-prod' }),
    /R2_EXPECTED_BUCKET_NAME must match/
  );
  assert.throws(
    () => validateProductionResourceTargets({ ...base, deploymentEnv: 'development' }),
    /DEPLOYMENT_ENV must be staging or production/
  );
  assert.doesNotThrow(() =>
    validateProductionResourceTargets({ ...base, isProductionRuntime: false, deploymentEnv: undefined })
  );
});

test('identity SQL casts current_schemas to text[] for node-pg array parsing', async () => {
  const statements: string[] = [];
  await inspectMigrationConnectionIdentity({
    query: async <R = Record<string, unknown>>(sql: string) => {
      statements.push(sql);
      return {
        rows: [{
          database: 'test_db',
          current_user: 'migrator',
          current_schema: 'public',
          current_schemas: ['public'],
          search_path: 'public',
          server_address: '192.0.2.10',
          server_port: 5432,
        }] as unknown as R[],
        rowCount: 1,
      };
    },
  });
  assert.match(statements[0] || '', /current_schemas\(false\)::text\[\]/);
});

test('identity mapping parses name[] array literals returned as strings', async () => {
  // Without the ::text[] cast, node-pg returns current_schemas(false) as the
  // raw "{public}" string; the mapping must still yield the schema list.
  const identity = await inspectMigrationConnectionIdentity({
    query: async <R = Record<string, unknown>>() => ({
      rows: [{
        database: 'test_db',
        current_user: 'migrator',
        current_schema: 'public',
        current_schemas: '{public}',
        search_path: 'public',
        server_address: '192.0.2.10',
        server_port: 5432,
      }] as unknown as R[],
      rowCount: 1,
    }),
  });
  assert.deepEqual(identity.currentSchemas, ['public']);
  assert.equal(identity.currentSchema, 'public');
});

test('identity mapping accepts text[] values returned as JavaScript arrays', async () => {
  const identity = await inspectMigrationConnectionIdentity({
    query: async <R = Record<string, unknown>>() => ({
      rows: [{
        database: 'test_db',
        current_user: 'migrator',
        current_schema: 'public',
        current_schemas: ['public'],
        search_path: 'public',
        server_address: '192.0.2.10',
        server_port: 5432,
      }] as unknown as R[],
      rowCount: 1,
    }),
  });
  assert.deepEqual(identity.currentSchemas, ['public']);
});

test('search path validation passes for public and rejects non-public schemas', () => {
  const connectionUrl = 'postgresql://migrator:synthetic@db.example.test:5432/test_db';
  const valid = {
    database: 'test_db',
    currentUser: 'migrator',
    currentSchema: 'public',
    currentSchemas: ['public'],
    searchPath: 'public',
    serverAddress: '192.0.2.10',
    serverPort: 5432,
  };
  const options = {
    expectedServerAddresses: ['192.0.2.10'],
    requireServerAddress: true,
  };
  assert.doesNotThrow(() => validateMigrationConnectionIdentity(valid, connectionUrl, options));
  assert.throws(
    () => validateMigrationConnectionIdentity(
      { ...valid, currentSchema: 'auth', currentSchemas: ['auth'] },
      connectionUrl,
      options
    ),
    /search_path/
  );
  assert.throws(
    () => validateMigrationConnectionIdentity(
      { ...valid, currentSchema: 'public', currentSchemas: [] },
      connectionUrl,
      options
    ),
    /search_path/
  );
});

test('Supabase Session Pooler backend address is not compared against pooler DNS', () => {
  assert.equal(isSupabaseSessionPoolerHostname('aws-1-eu-west-1.pooler.supabase.com'), true);
  assert.equal(isSupabaseSessionPoolerHostname('AWS-1-EU-WEST-1.POOLER.SUPABASE.COM'), true);
  assert.equal(isSupabaseSessionPoolerHostname('db.example.test'), false);
  assert.equal(isSupabaseSessionPoolerHostname('db.someproject.supabase.co'), false);
  const connectionUrl = 'postgresql://migrator:synthetic@aws-1-eu-west-1.pooler.supabase.com:5432/postgres';
  const pooled = {
    database: 'postgres',
    currentUser: 'nihongo_migration_status',
    currentSchema: 'public',
    currentSchemas: ['public'],
    searchPath: 'public',
    // Backend database server address; never matches pooler DNS records.
    serverAddress: '2a05:d018::1',
    serverPort: 5432,
  };
  assert.doesNotThrow(() =>
    validateMigrationConnectionIdentity(pooled, connectionUrl, {
      expectedServerAddresses: ['18.202.64.2', '54.247.26.119'],
      requireServerAddress: true,
    })
  );
  // The pooled exemption must not apply to non-pooler hosts.
  assert.throws(
    () => validateMigrationConnectionIdentity(
      pooled,
      'postgresql://migrator:synthetic@db.example.test:5432/postgres',
      { expectedServerAddresses: ['18.202.64.2'], requireServerAddress: true }
    ),
    /server address/
  );
});

test('direct connections keep strict backend address verification', () => {
  const connectionUrl = 'postgresql://migrator:synthetic@db.example.test:5432/test_db';
  const direct = {
    database: 'test_db',
    currentUser: 'migrator',
    currentSchema: 'public',
    currentSchemas: ['public'],
    searchPath: 'public',
    serverAddress: '192.0.2.10',
    serverPort: 5432,
  };
  assert.doesNotThrow(() =>
    validateMigrationConnectionIdentity(direct, connectionUrl, {
      expectedServerAddresses: ['192.0.2.10'],
      requireServerAddress: true,
    })
  );
  assert.throws(
    () => validateMigrationConnectionIdentity(direct, connectionUrl, {
      expectedServerAddresses: ['192.0.2.99'],
      requireServerAddress: true,
    }),
    /server address/
  );
});

test('production target rejects a mismatched or missing DATABASE_EXPECTED_HOST', () => {
  const wrongHost = targetEnv('production');
  wrongHost.DATABASE_EXPECTED_HOST = 'other.example.test';
  assert.throws(
    () => validateMigrationTarget('production', wrongHost),
    /DATABASE_EXPECTED_HOST must match/
  );
  const missingHost = targetEnv('production');
  missingHost.DATABASE_EXPECTED_HOST = undefined;
  assert.throws(
    () => validateMigrationTarget('production', missingHost),
    /DATABASE_EXPECTED_HOST must match/
  );
});

test('remote migration targets still require TLS verify-full', () => {
  const weaker = targetEnv('production');
  weaker.PG_SSL_MODE = 'require';
  assert.throws(() => validateMigrationTarget('production', weaker), /verify-full/);
  const disabled = targetEnv('production');
  disabled.PG_SSL_MODE = 'disable';
  assert.throws(() => validateMigrationTarget('production', disabled), /verify-full/);
  const urlOnlyWeak = targetEnv('production');
  urlOnlyWeak.PG_SSL_MODE = '';
  urlOnlyWeak.DATABASE_URL = 'postgresql://test-user:test-password@db.example.test:5432/test_db?sslmode=require';
  assert.throws(() => validateMigrationTarget('production', urlOnlyWeak), /verify-full/);
  const urlOnlyVerified = targetEnv('production');
  urlOnlyVerified.PG_SSL_MODE = '';
  urlOnlyVerified.DATABASE_URL = 'postgresql://test-user:test-password@db.example.test:5432/test_db?sslmode=verify-full';
  assert.equal(validateMigrationTarget('production', urlOnlyVerified).sslMode, 'verify-full');
});
