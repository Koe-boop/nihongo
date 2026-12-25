import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import tls from 'node:tls';
import test from 'node:test';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import {
  EXPECTED_CLOUD_SCHEMA_TABLES,
  INDEXEDDB_TO_POSTGRES_TABLE_MAP,
  computeSqlChecksum,
  inspectPostgresMigrations,
  loadMigrationFiles,
  runPostgresMigrations,
} from '../server/db/migrations.ts';
import {
  buildPoolConfig,
  loadPostgresConfig,
  PostgresDatabase,
  scrubDatabaseSecrets,
} from '../server/db/postgres.ts';
import {
  assertSafeObjectKey,
  buildUniqueR2ObjectKey,
  loadR2Config,
  R2StorageService,
  scrubR2Secrets,
  validateR2UploadInput,
} from '../server/storage/r2Storage.ts';
import type { R2ClientLike } from '../server/storage/r2Storage.ts';
import { ALL_STORE_NAMES } from '../src/database/backupEngine.ts';

test('PostgreSQL config handles unconfigured, placeholder, remote SSL, localhost, and invalid URIs safely', () => {
  const empty = loadPostgresConfig({});
  assert.equal(empty.configured, false);
  assert.equal(empty.configError, null);

  const placeholder = loadPostgresConfig({ DATABASE_URL: 'MY_DATABASE_URL' });
  assert.equal(placeholder.configured, false);
  assert.equal(placeholder.configError, null);

  const remote = loadPostgresConfig({
    DATABASE_URL: 'postgresql://dbuser:synthetic@ep-cool-host.us-east-2.aws.neon.tech/nihongo?sslmode=no-verify&ssl=0',
    PG_POOL_MAX: '8',
  });
  assert.equal(remote.configured, true);
  assert.equal(remote.sslMode, 'require');
  assert.equal(remote.maxPoolSize, 8);
  assert.equal(remote.configError, null);
  const poolCfg = buildPoolConfig(remote);
  assert.equal(poolCfg.max, 8);
  assert.deepEqual(poolCfg.ssl, { rejectUnauthorized: true });
  const remainingSslQuery = Array.from(new URL(String(poolCfg.connectionString)).searchParams.keys())
    .some((key) => /^(ssl|sslmode|sslrootcert)$/i.test(key));
  assert.equal(remainingSslQuery, false);

  const stagingCa = tls.rootCertificates[0];
  const staging = loadPostgresConfig({
    DATABASE_URL:
      'postgresql://postgres.project-ref:example@aws-0-us-east-1.pooler.supabase.com:5432/postgres',
    PG_SSL_MODE: 'verify-full',
    DATABASE_CA_CERT: stagingCa,
  });
  assert.equal(staging.caCertificate, stagingCa);
  assert.equal(staging.configError, null);
  assert.deepEqual(buildPoolConfig(staging).ssl, {
    rejectUnauthorized: true,
    ca: stagingCa,
  });
  assert.equal('caCertificate' in new PostgresDatabase(staging).getConfigSummary(), false);
  const verifiedWithoutCa = loadPostgresConfig({
    DATABASE_URL: 'postgresql://app:example@db.example.test:5432/app',
    PG_SSL_MODE: 'verify-full',
  });
  assert.deepEqual(buildPoolConfig(verifiedWithoutCa).ssl, {
    rejectUnauthorized: true,
  });
  const supabaseWithoutCa = loadPostgresConfig({
    DATABASE_URL:
      'postgresql://postgres.project-ref:example@aws-0-us-east-1.pooler.supabase.com:5432/postgres',
    PG_SSL_MODE: 'verify-full',
  });
  assert.equal(supabaseWithoutCa.configured, false);
  assert.match(supabaseWithoutCa.configError || '', /DATABASE_CA_CERT.*Supabase database root certificate/);
  const malformedCa = loadPostgresConfig({
    DATABASE_URL: 'postgresql://app:example@db.example.test:5432/app',
    PG_SSL_MODE: 'verify-full',
    DATABASE_CA_CERT: 'not a PEM certificate',
  });
  assert.equal(malformedCa.configured, false);
  assert.match(malformedCa.configError || '', /PEM-encoded certificate/);

  const remoteTlsDisabled = loadPostgresConfig({
    DATABASE_URL: 'postgresql://app:synthetic@db.example.test:5432/app',
    PG_SSL_MODE: 'disable',
  });
  assert.equal(remoteTlsDisabled.configured, false);
  assert.match(remoteTlsDisabled.configError || '', /TLS verification cannot be disabled/);

  const hostnameCertificate = {
    subjectaltname: 'DNS:expected.example.test',
  } as tls.PeerCertificate;
  assert.equal(tls.checkServerIdentity('expected.example.test', hostnameCertificate), undefined);
  assert.ok(tls.checkServerIdentity('wrong.example.test', hostnameCertificate) instanceof Error);
  const invalidCertificate = loadPostgresConfig({
    DATABASE_URL: 'postgresql://app:synthetic@db.example.test:5432/app',
    PG_SSL_MODE: 'verify-full',
    DATABASE_CA_CERT: '-----BEGIN CERTIFICATE-----\naW52YWxpZA==\n-----END CERTIFICATE-----',
  });
  assert.equal(invalidCertificate.configured, false);
  assert.match(invalidCertificate.configError || '', /PEM-encoded certificate/);

  const local = loadPostgresConfig({
    DATABASE_URL: 'postgres://postgres:localpw@localhost:5432/nihongo_studio',
  });
  assert.equal(local.configured, true);
  assert.equal(local.sslMode, 'disable');

  const invalid = loadPostgresConfig({ DATABASE_URL: 'mysql://user:pw@host:3306/db' });
  assert.equal(invalid.configured, false);
  assert.match(invalid.configError || '', /postgresql:\/\/ or postgres:\/\//);

  const scrubbed = scrubDatabaseSecrets(
    'Failed connecting to postgresql://user:TopSecret99@db.neon.tech:5432/app?password=abc'
  );
  assert.ok(!scrubbed.includes('TopSecret99'));
  assert.ok(!scrubbed.includes('abc'));
});

test('PostgreSQL transactions can enforce read-only mode without opening a real connection', async () => {
  const db = new PostgresDatabase(loadPostgresConfig({
    DATABASE_URL: 'postgresql://user:synthetic@localhost:5432/test_db',
  }));
  const statements: string[] = [];
  (db as unknown as { pool: unknown }).pool = {
    connect: async () => ({
      query: async (sql: string) => {
        statements.push(sql);
        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    }),
  };
  await db.withTransaction(async (client) => {
    await client.query('SELECT 1');
  }, { readOnly: true });
  assert.deepEqual(statements, ['BEGIN READ ONLY', 'SELECT 1', 'COMMIT']);
});

test('SQL migration 001 maps all 12 IndexedDB stores + sync/auth/revision tables without storing BYTEA blobs', async () => {
  const migrations = await loadMigrationFiles();
  assert.ok(migrations.length >= 1);
  const initial = migrations.find((m) => m.version === 1);
  assert.ok(initial, 'Expected migration 001_initial_cloud_sync_schema.sql');

  // Verify every single IndexedDB store is mapped in INDEXEDDB_TO_POSTGRES_TABLE_MAP
  assert.equal(ALL_STORE_NAMES.length, 12);
  for (const storeName of ALL_STORE_NAMES) {
    const pgTable = INDEXEDDB_TO_POSTGRES_TABLE_MAP[storeName];
    assert.ok(pgTable, `Missing PostgreSQL table mapping for IndexedDB store ${storeName}`);
    assert.ok(
      EXPECTED_CLOUD_SCHEMA_TABLES.includes(pgTable),
      `Mapped table ${pgTable} missing from EXPECTED_CLOUD_SCHEMA_TABLES`
    );
  }

  // Verify combined SQL migrations define all expected tables (including auth_sessions in 002)
  const combinedSql = migrations.map((m) => m.sql).join('\n');
  for (const table of EXPECTED_CLOUD_SCHEMA_TABLES) {
    const pattern = new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${table}\\b`, 'i');
    assert.match(combinedSql, pattern, `Migrations missing table ${table}`);
  }

  // Ensure binary tables use R2 keys instead of BYTEA
  assert.ok(!/\bBYTEA\b/i.test(combinedSql), 'PostgreSQL schema must not store binary BYTEA blobs');
  assert.match(initial.sql, /r2_object_key TEXT/i);
  assert.match(initial.sql, /sha256_checksum TEXT/i);

  // Verify composite primary keys (user_id, id) so userSettings/learningProgress 'default' IDs never collide across users
  assert.match(initial.sql, /PRIMARY KEY \(user_id, id\)/i);
  assert.match(initial.sql, /UNIQUE \(user_id, material_id\)/i);
});

test('public schema qualifiers preserve legacy migration checksums', () => {
  const pairs = [
    [
      'CREATE TABLE IF NOT EXISTS user_profiles (id TEXT PRIMARY KEY);',
      'CREATE TABLE IF NOT EXISTS public.user_profiles (id TEXT PRIMARY KEY);',
    ],
    [
      'ALTER TABLE user_profiles ADD COLUMN password_hash TEXT;',
      'ALTER TABLE public.user_profiles ADD COLUMN password_hash TEXT;',
    ],
    [
      'CREATE INDEX idx_user_profiles_email ON user_profiles (email);',
      'CREATE INDEX idx_user_profiles_email ON public.user_profiles (email);',
    ],
    [
      'CREATE TABLE devices (user_id TEXT REFERENCES user_profiles(id));',
      'CREATE TABLE public.devices (user_id TEXT REFERENCES public.user_profiles(id));',
    ],
    [
      'REVOKE ALL PRIVILEGES ON TABLE rate_limit_buckets FROM nihongo_runtime;',
      'REVOKE ALL PRIVILEGES ON TABLE public.rate_limit_buckets FROM nihongo_runtime;',
    ],
  ];
  for (const [legacy, qualified] of pairs) {
    assert.equal(computeSqlChecksum(legacy), computeSqlChecksum(qualified));
  }
});

test('runPostgresMigrations runs idempotently and rejects tampered migration checksums', async () => {
  const migrations = await loadMigrationFiles();
  const expectedVersions = migrations.map((m) => m.version);
  const latestExpectedVersion = expectedVersions[expectedVersions.length - 1] ?? null;

  const applied = new Map<number, { version: number; name: string; checksum: string }>();
  const queryOrder: string[] = [];

  const runInMockTx = async <T>(
    fn: (client: {
      query: <R = Record<string, unknown>>(
        text: string,
        params?: unknown[]
      ) => Promise<{ rows: R[]; rowCount: number | null }>;
    }) => Promise<T>
  ): Promise<T> => {
    return fn({
      query: async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => {
        const trimmed = sql.trim();
        queryOrder.push(trimmed.startsWith('SELECT pg_advisory_xact_lock') ? 'lock' : trimmed);
        if (trimmed.startsWith('SELECT version, name, checksum FROM public.schema_migrations')) {
          return {
            rows: Array.from(applied.values()) as unknown as R[],
            rowCount: applied.size,
          };
        }
        if (trimmed.startsWith('INSERT INTO public.schema_migrations')) {
          const [version, name, checksum] = params as [number, string, string];
          applied.set(version, { version, name, checksum });
          return { rows: [] as R[], rowCount: 1 };
        }
        return { rows: [] as R[], rowCount: 0 };
      },
    });
  };

  const firstRun = await runPostgresMigrations(runInMockTx);
  assert.equal(queryOrder[0], 'lock', 'Migration runner must acquire its transaction lock first.');
  assert.deepEqual(firstRun.newlyApplied, expectedVersions);
  assert.deepEqual(firstRun.alreadyApplied, []);
  assert.equal(firstRun.latestVersion, latestExpectedVersion);

  const secondRun = await runPostgresMigrations(runInMockTx);
  assert.deepEqual(secondRun.newlyApplied, []);
  assert.deepEqual(secondRun.alreadyApplied, expectedVersions);

  // Simulate tampered checksum in applied history
  const record = applied.get(1)!;
  applied.set(1, { ...record, checksum: 'tampered_checksum' });
  await assert.rejects(() => runPostgresMigrations(runInMockTx), /checksum mismatch/i);
});

test('runPostgresMigrations refuses to apply when the database contains unknown migration history', async () => {
  let lockAcquired = false;
  const runInMockTx = async <T>(
    fn: (client: {
      query: <R = Record<string, unknown>>(
        text: string,
        params?: unknown[]
      ) => Promise<{ rows: R[]; rowCount: number | null }>;
    }) => Promise<T>
  ): Promise<T> =>
    fn({
      query: async <R = Record<string, unknown>>(sql: string) => {
        const trimmed = sql.trim();
        if (trimmed.startsWith('SELECT pg_advisory_xact_lock')) {
          lockAcquired = true;
        }
        if (trimmed.startsWith('SELECT version, name, checksum FROM public.schema_migrations')) {
          return {
            rows: [{ version: 999, name: 'newer_migration', checksum: 'history' }] as unknown as R[],
            rowCount: 1,
          };
        }
        return { rows: [] as R[], rowCount: 0 };
      },
    });

  await assert.rejects(
    () => runPostgresMigrations(runInMockTx),
    /migration history contains versions absent from this application/i
  );
  assert.equal(lockAcquired, true);
});

test('migration status inspection is read-only and reports pending, unknown, and checksum mismatch states', async () => {
  const migrations = await loadMigrationFiles();
  const applied = migrations.slice(0, 1).map((item) => ({
    version: item.version,
    name: item.name,
    checksum: item.checksum,
  }));
  if (applied[0]) applied[0].checksum = 'wrong-checksum';
  applied.push({ version: 999, name: 'unknown', checksum: 'unknown-checksum' });
  const statements: string[] = [];
  const status = await inspectPostgresMigrations({
    query: async <R = Record<string, unknown>>(sql: string) => {
      statements.push(sql.trim());
      if (sql.includes('information_schema.tables')) {
        return { rows: [{ ledger_exists: true }] as unknown as R[], rowCount: 1 };
      }
      if (sql.includes('FROM public.schema_migrations')) {
        return { rows: applied as unknown as R[], rowCount: applied.length };
      }
      throw new Error(`Unexpected migration status query: ${sql}`);
    },
  });

  assert.equal(status.ledgerExists, true);
  assert.equal(status.totalFound, migrations.length);
  assert.equal(status.pending.length, Math.max(0, migrations.length - 1));
  assert.deepEqual(status.unknownApplied.map((item) => item.version), [999]);
  assert.deepEqual(status.checksumMismatches.map((item) => item.version), [migrations[0]?.version]);
  assert.ok(statements.every((statement) => /^SELECT\b/i.test(statement)));
  assert.ok(statements.some((statement) => statement.includes('FROM public.schema_migrations')));
  assert.ok(!statements.some((statement) => /CREATE|INSERT|UPDATE|DELETE|ALTER|DROP/i.test(statement)));
});

test('migration status with no ledger reports all local migrations pending without creating the ledger', async () => {
  let queryCount = 0;
  const status = await inspectPostgresMigrations({
    query: async <R = Record<string, unknown>>(sql: string) => {
      queryCount += 1;
      assert.match(sql.trim(), /^SELECT\b/i);
      assert.match(sql, /information_schema\.tables/i);
      return { rows: [{ ledger_exists: false }] as unknown as R[], rowCount: 1 };
    },
  });
  const migrations = await loadMigrationFiles();
  assert.equal(queryCount, 1);
  assert.equal(status.ledgerExists, false);
  assert.deepEqual(status.pending.map((item) => item.version), migrations.map((item) => item.version));
});

test('migration 006 registers transcription jobs with queue indexes and expected schema', async () => {
  const migrations = await loadMigrationFiles();
  const migration = migrations.find((item) => item.version === 6);
  assert.ok(migration, 'Expected migration 006_transcription_jobs.sql');
  assert.match(migration.sql, /CREATE TABLE IF NOT EXISTS public\.transcription_jobs/i);
  assert.match(migration.sql, /queued.*processing.*completed.*failed/i);
  assert.match(migration.sql, /idx_transcription_jobs_user_created/i);
  assert.match(migration.sql, /idx_transcription_jobs_status_queue/i);
  assert.ok(EXPECTED_CLOUD_SCHEMA_TABLES.includes('transcription_jobs'));
});

test('R2 config parser validates completeness, HTTPS endpoint, bucket naming, and secret scrubbing', () => {
  const unconfigured = loadR2Config({});
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.partialConfig, false);
  assert.equal(unconfigured.configError, null);

  const placeholdersOnly = loadR2Config({
    R2_ACCOUNT_ID: 'MY_R2_ACCOUNT_ID',
    R2_ACCESS_KEY_ID: 'MY_R2_ACCESS_KEY_ID',
    R2_SECRET_ACCESS_KEY: 'MY_R2_SECRET_ACCESS_KEY',
    R2_BUCKET_NAME: 'MY_R2_BUCKET_NAME',
  });
  assert.equal(placeholdersOnly.configured, false);
  assert.equal(placeholdersOnly.partialConfig, false);
  assert.equal(placeholdersOnly.configError, null);

  const partial = loadR2Config({ R2_ACCOUNT_ID: '1234567890abcdef' });
  assert.equal(partial.configured, false);
  assert.equal(partial.partialConfig, true);
  assert.match(partial.configError || '', /Missing:/);

  const badEndpoint = loadR2Config({
    R2_ACCESS_KEY_ID: 'ak_12345',
    R2_SECRET_ACCESS_KEY: 'sk_secret',
    R2_BUCKET_NAME: 'nihongo-private-media',
    R2_ENDPOINT: 'http://insecure.r2.example.com',
  });
  assert.equal(badEndpoint.configured, false);
  assert.match(badEndpoint.configError || '', /valid HTTPS URL/);

  const valid = loadR2Config({
    R2_ACCOUNT_ID: 'abcdef1234567890',
    R2_ACCESS_KEY_ID: 'ak_test_12345',
    R2_SECRET_ACCESS_KEY: 'sk_test_secret_xyz',
    R2_BUCKET_NAME: 'nihongo-studio-media',
  });
  assert.equal(valid.configured, true);
  assert.equal(valid.endpoint, 'https://abcdef1234567890.r2.cloudflarestorage.com');
  assert.equal(valid.region, 'auto');

  const scrubbed = scrubR2Secrets(
    'Upload failed against https://abcdef1234567890.r2.cloudflarestorage.com with sk_test_secret_xyz',
    valid
  );
  assert.ok(!scrubbed.includes('sk_test_secret_xyz'));
  assert.ok(!scrubbed.includes('abcdef1234567890'));
});

test('R2 object keys and upload validation enforce path isolation, MIME allowlists, and size limits', () => {
  const key1 = buildUniqueR2ObjectKey({
    userId: 'user_abc',
    category: 'audio-files',
    recordId: 'mat_123',
    fileName: 'lesson01.mp3',
    mimeType: 'audio/mpeg',
  });
  const key2 = buildUniqueR2ObjectKey({
    userId: 'user_abc',
    category: 'audio-files',
    recordId: 'mat_123',
    fileName: 'lesson01.mp3',
    mimeType: 'audio/mpeg',
  });
  assert.notEqual(key1, key2);
  assert.ok(key1.startsWith('users/user_abc/audio-files/mat_123/'));
  assert.ok(key1.endsWith('.mp3'));

  assert.throws(() => assertSafeObjectKey('../secret.txt'), /Invalid R2 object key/);
  assert.throws(() => assertSafeObjectKey('/leading/slash.mp3'), /Invalid R2 object key/);
  assert.throws(() => assertSafeObjectKey('users//double.mp3'), /Invalid R2 object key/);

  assert.equal(
    validateR2UploadInput({
      category: 'speaking-recordings',
      mimeType: 'audio/webm;codecs=opus',
      sizeBytes: 2048,
    }),
    'audio/webm'
  );
  assert.throws(
    () =>
      validateR2UploadInput({
        category: 'speaking-recordings',
        mimeType: 'text/html',
        sizeBytes: 128,
      }),
    /Disallowed MIME type/
  );
  assert.throws(
    () =>
      validateR2UploadInput({
        category: 'speaking-recordings',
        mimeType: 'audio/webm',
        sizeBytes: 0,
      }),
    /empty file/
  );
});

test('R2StorageService supports upload with IfNoneMatch overwrite guard, head/exists, stream/hash check, delete, and failure cleanup', async () => {
  const store = new Map<
    string,
    { body: Buffer; mimeType: string; metadata: Record<string, string>; etag: string }
  >();
  let forceNextPutError = false;
  let deleteCalls = 0;

  const mockClient: R2ClientLike = {
    send: (async (cmd: unknown) => {
      if (cmd instanceof PutObjectCommand) {
        const input = cmd.input;
        const key = input.Key!;
        if (input.IfNoneMatch === '*' && store.has(key)) {
          const err = new Error('PreconditionFailed') as Error & {
            name: string;
            $metadata: { httpStatusCode: number };
          };
          err.name = 'PreconditionFailed';
          err.$metadata = { httpStatusCode: 412 };
          throw err;
        }
        if (forceNextPutError) {
          forceNextPutError = false;
          throw new Error('Simulated R2 transient network failure');
        }
        const buf = Buffer.isBuffer(input.Body)
          ? input.Body
          : Buffer.from(input.Body as Uint8Array);
        store.set(key, {
          body: buf,
          mimeType: input.ContentType || 'application/octet-stream',
          metadata: (input.Metadata || {}) as Record<string, string>,
          etag: '"etag-mock-1"',
        });
        return { ETag: '"etag-mock-1"' };
      }

      if (cmd instanceof HeadObjectCommand) {
        const item = store.get(cmd.input.Key!);
        if (!item) {
          const err = new Error('NotFound') as Error & {
            name: string;
            $metadata: { httpStatusCode: number };
          };
          err.name = 'NotFound';
          err.$metadata = { httpStatusCode: 404 };
          throw err;
        }
        return {
          ContentLength: item.body.byteLength,
          ContentType: item.mimeType,
          ETag: item.etag,
          Metadata: item.metadata,
          LastModified: new Date('2026-12-13T00:00:00Z'),
        };
      }

      if (cmd instanceof GetObjectCommand) {
        const item = store.get(cmd.input.Key!);
        if (!item) {
          const err = new Error('NoSuchKey') as Error & {
            name: string;
            $metadata: { httpStatusCode: number };
          };
          err.name = 'NoSuchKey';
          err.$metadata = { httpStatusCode: 404 };
          throw err;
        }
        return {
          Body: Readable.from([item.body]),
          ContentLength: item.body.byteLength,
          ContentType: item.mimeType,
          ETag: item.etag,
          Metadata: item.metadata,
        };
      }

      if (cmd instanceof DeleteObjectCommand) {
        deleteCalls += 1;
        store.delete(cmd.input.Key!);
        return {};
      }

      if (cmd instanceof HeadBucketCommand) {
        return {};
      }

      throw new Error('Unexpected S3 command');
    }) as R2ClientLike['send'],
    destroy: () => {},
  };

  const config = loadR2Config({
    R2_ACCOUNT_ID: 'abcdef1234567890',
    R2_ACCESS_KEY_ID: 'ak_unit_test',
    R2_SECRET_ACCESS_KEY: 'sk_unit_test',
    R2_BUCKET_NAME: 'nihongo-unit-bucket',
  });
  const r2 = new R2StorageService(config, mockClient);

  const objectKey = buildUniqueR2ObjectKey({
    userId: 'u_1',
    category: 'speaking-recordings',
    recordId: 'rec_1',
    mimeType: 'audio/webm',
  });

  assert.equal(await r2.exists(objectKey), false);

  const payload = Buffer.from('mock-webm-audio-payload');
  const uploaded = await r2.uploadObject({
    objectKey,
    category: 'speaking-recordings',
    body: payload,
    mimeType: 'audio/webm',
  });
  assert.equal(uploaded.sizeBytes, payload.byteLength);
  assert.equal(uploaded.etag, 'etag-mock-1');
  assert.equal(await r2.exists(objectKey), true);

  // Overwrite guard refuses duplicate key
  await assert.rejects(
    () =>
      r2.uploadObject({
        objectKey,
        category: 'speaking-recordings',
        body: payload,
        mimeType: 'audio/webm',
      }),
    /refusing to overwrite/i
  );

  // Download + SHA-256 verification succeeds
  const downloaded = await r2.downloadObjectBuffer(objectKey);
  assert.deepEqual(downloaded.buffer, payload);

  // Tamper stored bytes -> SHA-256 integrity verification rejects
  store.get(objectKey)!.body = Buffer.from('corrupted-bytes');
  await assert.rejects(() => r2.downloadObjectBuffer(objectKey), /integrity verification/i);

  // Failed upload triggers best-effort delete cleanup
  forceNextPutError = true;
  const badKey = buildUniqueR2ObjectKey({
    userId: 'u_1',
    category: 'audio-files',
    recordId: 'mat_fail',
    mimeType: 'audio/mpeg',
  });
  await assert.rejects(
    () =>
      r2.uploadObject({
        objectKey: badKey,
        category: 'audio-files',
        body: Buffer.from('1234'),
        mimeType: 'audio/mpeg',
      }),
    /Simulated R2 transient network failure/
  );
  assert.ok(deleteCalls >= 1);

  // Bucket health & object deletion
  const health = await r2.checkHealth(true);
  assert.equal(health.configured, true);
  assert.equal(health.reachable, true);
  assert.equal(health.bucketAccessible, true);
  assert.equal(health.privateBucketOnly, null);

  await r2.deleteObject(objectKey);
  assert.equal(await r2.exists(objectKey), false);
});

test('Optional live PostgreSQL & R2 integration smoke check is explicit staging-only and read-only', async (t) => {
  if (process.env.RUN_LIVE_CLOUD_SMOKE !== '1') {
    t.skip('Set RUN_LIVE_CLOUD_SMOKE=1 with isolated staging credentials to opt in.');
    return;
  }
  if (
    process.env.DEPLOYMENT_ENV !== 'staging' ||
    process.env.DATABASE_TARGET !== 'staging' ||
    (process.env.R2_ACCESS_KEY_ID && process.env.R2_TARGET !== 'staging')
  ) {
    throw new Error('Live cloud smoke tests require explicitly isolated staging targets.');
  }

  const db = new PostgresDatabase(loadPostgresConfig());
  const r2 = new R2StorageService(loadR2Config());

  if (!db.isConfigured() && !r2.isConfigured()) {
    t.skip('Live DATABASE_URL and R2_* credentials are not configured in this environment.');
    return;
  }

  try {
    if (db.isConfigured()) {
      const health = await db.checkHealth(false);
      assert.equal(health.connected, true);
      assert.equal(health.schemaReady, true);
    }

    if (r2.isConfigured()) {
      const r2Health = await r2.checkHealth(false);
      assert.equal(r2Health.reachable, true);
      assert.equal(r2Health.bucketAccessible, true);
    }
  } finally {
    await db.close();
    r2.destroy();
  }
});
