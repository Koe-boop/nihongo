import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export interface MigrationFile {
  version: number;
  name: string;
  filePath: string;
  sql: string;
  checksum: string;
}

export interface AppliedMigrationRecord {
  version: number;
  name: string;
  checksum: string;
  applied_at?: string | Date;
}

export interface MigrationRunSummary {
  totalFound: number;
  newlyApplied: number[];
  alreadyApplied: number[];
  latestVersion: number | null;
}

export interface MigrationStatusSummary {
  ledgerExists: boolean;
  totalFound: number;
  applied: AppliedMigrationRecord[];
  pending: MigrationFile[];
  unknownApplied: AppliedMigrationRecord[];
  checksumMismatches: Array<{
    version: number;
    name: string;
    expectedChecksum: string;
    appliedChecksum: string;
  }>;
}

export interface QueryExecutor {
  query: <R = Record<string, unknown>>(
    text: string,
    params?: unknown[]
  ) => Promise<{ rows: R[]; rowCount: number | null }>;
}

export const EXPECTED_CLOUD_SCHEMA_TABLES = [
  'schema_migrations',
  'user_profiles',
  'devices',
  'auth_sessions',
  'user_settings',
  'learning_materials',
  'audio_files',
  'transcripts',
  'transcript_sentences',
  'vocabulary',
  'practice_sessions',
  'shadowing_sessions',
  'speaking_recordings',
  'learning_progress',
  'conversation_history',
  'subtitle_projects',
  'sync_metadata',
  'record_revisions',
  'sync_entities',
  'sync_media_objects',
  'media_reconciliation',
  'rate_limit_buckets',
  'transcription_jobs',
] as const;

export const INDEXEDDB_TO_POSTGRES_TABLE_MAP = {
  userSettings: 'user_settings',
  learningMaterials: 'learning_materials',
  audioFiles: 'audio_files',
  transcripts: 'transcripts',
  transcriptSentences: 'transcript_sentences',
  vocabulary: 'vocabulary',
  practiceSessions: 'practice_sessions',
  shadowingSessions: 'shadowing_sessions',
  speakingRecordings: 'speaking_recordings',
  learningProgress: 'learning_progress',
  conversationHistory: 'conversation_history',
  subtitleProjects: 'subtitle_projects',
} as const;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function resolveMigrationsDir(customDir?: string): string {
  if (customDir) {
    return path.resolve(customDir);
  }
  const siblingDir = path.resolve(__dirname, 'migrations');
  if (fs.existsSync(siblingDir)) {
    return siblingDir;
  }
  return path.resolve(process.cwd(), 'server', 'db', 'migrations');
}

function canonicalizePublicSchemaQualifiers(sql: string): string {
  return sql
    .replace(/(\bCREATE\s+TABLE\s+)public\./gi, '$1')
    .replace(/(\bCREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+)public\./gi, '$1')
    .replace(/(\bALTER\s+TABLE\s+)public\./gi, '$1')
    .replace(/(\bREFERENCES\s+)public\./gi, '$1')
    .replace(/(\bON\s+TABLE\s+)public\./gi, '$1')
    .replace(/(\bON\s+)public\./gi, '$1');
}

export function computeSqlChecksum(sql: string): string {
  // Public qualification is a safety-only change; preserve checksums for
  // migrations applied before their DDL was explicitly schema-qualified.
  const canonicalSql = canonicalizePublicSchemaQualifiers(sql);
  return crypto.createHash('sha256').update(canonicalSql.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

export async function loadMigrationFiles(customDir?: string): Promise<MigrationFile[]> {
  const dir = resolveMigrationsDir(customDir);
  if (!fs.existsSync(dir)) {
    throw new Error(`PostgreSQL migrations directory does not exist: ${dir}`);
  }

  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  const sqlFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();

  const migrations: MigrationFile[] = [];
  const seenVersions = new Set<number>();

  for (const fileName of sqlFiles) {
    const match = fileName.match(/^(\d+)_([a-zA-Z0-9_-]+)\.sql$/);
    if (!match) {
      throw new Error(
        `Invalid migration filename "${fileName}". Expected "<number>_<name>.sql".`
      );
    }
    const version = Number(match[1]);
    if (!Number.isInteger(version) || version <= 0) {
      throw new Error(`Invalid migration version in "${fileName}".`);
    }
    if (seenVersions.has(version)) {
      throw new Error(`Duplicate migration version ${version} detected.`);
    }
    seenVersions.add(version);

    const filePath = path.join(dir, fileName);
    const sql = await fs.promises.readFile(filePath, 'utf8');
    if (!sql.trim()) {
      throw new Error(`Migration file "${fileName}" is empty.`);
    }

    migrations.push({
      version,
      name: match[2],
      filePath,
      sql,
      checksum: computeSqlChecksum(sql),
    });
  }

  migrations.sort((a, b) => a.version - b.version);
  return migrations;
}

/** Reads the migration ledger without creating or changing any database objects. */
export async function inspectPostgresMigrations(
  executor: QueryExecutor,
  customDir?: string
): Promise<MigrationStatusSummary> {
  const migrations = await loadMigrationFiles(customDir);
  const ledgerCheck = await executor.query<{ ledger_exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'schema_migrations'
     ) AS ledger_exists`
  );
  const ledgerExists = Boolean(ledgerCheck.rows[0]?.ledger_exists);
  if (!ledgerExists) {
    return {
      ledgerExists: false,
      totalFound: migrations.length,
      applied: [],
      pending: migrations,
      unknownApplied: [],
      checksumMismatches: [],
    };
  }

  const result = await executor.query<AppliedMigrationRecord>(
    'SELECT version, name, checksum FROM public.schema_migrations ORDER BY version ASC'
  );
  const localByVersion = new Map(migrations.map((migration) => [migration.version, migration]));
  const applied = result.rows.map((row) => ({ ...row, version: Number(row.version) }));
  const appliedByVersion = new Map(applied.map((row) => [row.version, row]));
  const pending = migrations.filter((migration) => !appliedByVersion.has(migration.version));
  const unknownApplied = applied.filter((row) => !localByVersion.has(row.version));
  const checksumMismatches = applied.flatMap((row) => {
    const local = localByVersion.get(row.version);
    return local && local.checksum !== row.checksum
      ? [{
          version: row.version,
          name: row.name,
          expectedChecksum: local.checksum,
          appliedChecksum: row.checksum,
        }]
      : [];
  });

  return {
    ledgerExists: true,
    totalFound: migrations.length,
    applied,
    pending,
    unknownApplied,
    checksumMismatches,
  };
}

export async function runPostgresMigrations(
  runInTransaction: <T>(fn: (client: QueryExecutor) => Promise<T>) => Promise<T>,
  customDir?: string
): Promise<MigrationRunSummary> {
  const migrations = await loadMigrationFiles(customDir);
  if (migrations.length === 0) {
    return {
      totalFound: 0,
      newlyApplied: [],
      alreadyApplied: [],
      latestVersion: null,
    };
  }

  return runInTransaction(async (client) => {
    // A transaction-scoped advisory lock serializes migration operators per database.
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [0x4e534d, 0x494752]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    // The runtime process may read migration status but must never change the ledger.
    await client.query('REVOKE INSERT, UPDATE, DELETE ON TABLE public.schema_migrations FROM nihongo_runtime');
    await client.query('GRANT SELECT ON TABLE public.schema_migrations TO nihongo_runtime');

    const existingResult = await client.query<AppliedMigrationRecord>(
      'SELECT version, name, checksum FROM public.schema_migrations ORDER BY version ASC'
    );
    const appliedByVersion = new Map<number, AppliedMigrationRecord>();
    for (const row of existingResult.rows) {
      appliedByVersion.set(Number(row.version), row);
    }

    const localVersions = new Set(migrations.map((migration) => migration.version));
    const unknownVersions = Array.from(appliedByVersion.keys()).filter(
      (version) => !localVersions.has(version)
    );
    if (unknownVersions.length > 0) {
      throw new Error(
        `Database migration history contains versions absent from this application: ${unknownVersions.join(', ')}. Refusing to apply migrations.`
      );
    }

    const newlyApplied: number[] = [];
    const alreadyApplied: number[] = [];

    for (const migration of migrations) {
      const existing = appliedByVersion.get(migration.version);
      if (existing) {
        if (existing.checksum !== migration.checksum) {
          throw new Error(
            `Migration checksum mismatch for version ${migration.version} (${migration.name}). Refusing to mutate applied history.`
          );
        }
        alreadyApplied.push(migration.version);
        continue;
      }

      await client.query(migration.sql);
      await client.query(
        'INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
        [migration.version, migration.name, migration.checksum]
      );
      newlyApplied.push(migration.version);
    }

    const latestVersion = migrations[migrations.length - 1]?.version ?? null;
    return {
      totalFound: migrations.length,
      newlyApplied,
      alreadyApplied,
      latestVersion,
    };
  });
}

export async function verifyExpectedTablesExist(
  executor: QueryExecutor,
  expectedTables: readonly string[] = EXPECTED_CLOUD_SCHEMA_TABLES
): Promise<{ ok: boolean; presentTables: string[]; missingTables: string[] }> {
  // Query pg_catalog.pg_tables rather than information_schema.tables because
  // PostgreSQL hides tables without caller privileges in information_schema
  // (e.g. rate_limit_buckets is intentionally inaccessible to nihongo_runtime).
  const result = await executor.query<{ table_name: string }>(
    `SELECT tablename AS table_name
     FROM pg_catalog.pg_tables
     WHERE schemaname = 'public'`
  );
  const presentSet = new Set(result.rows.map((r) => r.table_name));
  const presentTables = expectedTables.filter((t) => presentSet.has(t));
  const missingTables = expectedTables.filter((t) => !presentSet.has(t));
  return {
    ok: missingTables.length === 0,
    presentTables,
    missingTables,
  };
}
