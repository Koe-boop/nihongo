import path from 'node:path';
import { loadPostgresConfig } from './postgres.ts';
import type { PostgresConfig, PostgresDatabase } from './postgres.ts';
import { loadMigrationFiles } from './migrations.ts';
import type { MigrationFile, QueryExecutor } from './migrations.ts';
import { validateMigrationTarget } from './migrationSafety.ts';
import type { MigrationTargetSummary } from './migrationSafety.ts';

const USAGE = 'Usage: npm run db:schema:diagnose -- --target production';
const EXPECTED_RELATIONS = ['user_profiles', 'devices', 'auth_sessions'] as const;

export interface DiagnosticError {
  stage: string;
  code: string | null;
  message: string;
}

export interface DiagnosticMigrationFile {
  version: number;
  name: string;
  fileName: string;
  checksum: string;
}

export interface AppliedMigrationRow {
  version: unknown;
  name: unknown;
  checksum: unknown;
}

export interface ActualDatabaseMetadata {
  serverAddress: string | null;
  serverPort: number | null;
  database: string | null;
  currentUser: string;
  currentUserPresent: boolean;
  currentSchema: string | null;
  currentSchemas: string[];
  searchPath: string | null;
}

export interface RelationDiagnostic {
  name: string;
  exists: boolean | null;
  requiredFor: string[];
  columns: Array<{
    name: string;
    dataType: string;
    nullable: boolean;
  }>;
  primaryKey: string[];
  indexes: Array<{
    name: string;
    definition: string;
  }>;
}

export interface MigrationLedgerDiagnostic {
  exists: boolean | null;
  complete: boolean;
  applied: Array<{ version: number; name: string }>;
  available: Array<{ version: number; name: string; fileName: string }>;
  pending: number[];
  unknown: Array<{ version: number; name: string }>;
  checksumMismatches: Array<{
    version: number;
    name: string;
    expectedChecksum: string;
    appliedChecksum: string;
  }>;
}

export interface DiagnosticReport {
  productionConnection: {
    targetValidated: boolean;
    connected: boolean;
    tlsVerificationRequired: boolean;
    readOnlyTransaction: boolean;
    configured: {
      target: string;
      databaseHost: string;
      databaseName: string;
      sslMode: string;
    };
  };
  actual: ActualDatabaseMetadata | null;
  authentication: {
    relations: RelationDiagnostic[];
  };
  migrationLedger: MigrationLedgerDiagnostic;
  errors: DiagnosticError[];
}

export function parseDiagnosticArgs(args: readonly string[]): 'production' {
  if (
    args.length !== 2 ||
    args[0] !== '--target' ||
    args[1] !== 'production'
  ) {
    throw new Error(USAGE);
  }
  return 'production';
}

export function loadDiagnosticProductionConfig(
  env: Record<string, string | undefined>,
): { target: MigrationTargetSummary; config: PostgresConfig } {
  if (env.NODE_ENV?.trim().toLowerCase() !== 'production') {
    throw new Error('NODE_ENV must be production for this diagnostic.');
  }

  const target = validateMigrationTarget('production', env);
  const config = loadPostgresConfig(env);
  if (!config.configured || config.configError || !config.connectionString) {
    throw new Error(
      config.configError || 'Production PostgreSQL configuration is unavailable.',
    );
  }
  if (config.sslMode !== 'verify-full') {
    throw new Error('Production diagnostic requires PG_SSL_MODE=verify-full.');
  }
  return { target, config };
}

export function createInitialReport(
  target: MigrationTargetSummary,
): DiagnosticReport {
  return {
    productionConnection: {
      targetValidated: true,
      connected: false,
      tlsVerificationRequired: true,
      readOnlyTransaction: true,
      configured: {
        target: target.target,
        databaseHost: target.databaseHost,
        databaseName: target.databaseName,
        sslMode: target.sslMode,
      },
    },
    actual: null,
    authentication: {
      relations: EXPECTED_RELATIONS.map((name) => ({
        name: `public.${name}`,
        exists: null,
        requiredFor:
          name === 'user_profiles'
            ? [
                'initial-login-user-lookup',
                'session-lookup',
                'session-creation',
              ]
            : ['session-lookup', 'session-creation'],
        columns: [],
        primaryKey: [],
        indexes: [],
      })),
    },
    migrationLedger: {
      exists: null,
      complete: false,
      applied: [],
      available: [],
      pending: [],
      unknown: [],
      checksumMismatches: [],
    },
    errors: [],
  };
}

export function sanitizeDiagnosticError(
  error: unknown,
  stage: string,
): DiagnosticError {
  const err = error as { code?: unknown; message?: unknown };
  const code =
    typeof err.code === 'string' && /^[0-9A-Z]{5}$/i.test(err.code)
      ? err.code.toUpperCase()
      : null;
  const raw = typeof err.message === 'string' ? err.message : '';
  const lower = raw.toLowerCase();
  let message = 'Database diagnostic query failed.';

  if (code === '42501') {
    message = 'Permission denied for database diagnostic query.';
  } else if (code === '42P01') {
    message = 'Required database relation is missing.';
  } else if (code === '28P01' || code === '28000') {
    message = 'PostgreSQL authentication failed.';
  } else if (
    /connection|timeout|tls|ssl|certificate|econn|etimedout|enotfound/.test(
      lower,
    )
  ) {
    message = 'Database connection or TLS verification failed.';
  }

  return { stage, code, message };
}

export function assertReadOnlyStatement(text: string): void {
  if (!/^\s*(SELECT|SHOW)\b/i.test(text)) {
    throw new Error('Only SELECT and SHOW statements are allowed.');
  }
}

export async function selectRows(
  client: QueryExecutor,
  text: string,
  params?: unknown[],
): Promise<Record<string, unknown>[]> {
  assertReadOnlyStatement(text);
  const result = await client.query<Record<string, unknown>>(text, params);
  return result.rows;
}

export async function inReadOnlyTransaction<T>(
  client: QueryExecutor,
  callback: () => Promise<T>,
): Promise<T> {
  await client.query('BEGIN READ ONLY');
  try {
    const result = await callback();
    await client.query('ROLLBACK');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original diagnostic error.
    }
    throw error;
  }
}

export function summarizeMigrationLedger(
  available: DiagnosticMigrationFile[],
  appliedRows: AppliedMigrationRow[],
  ledgerExists: boolean,
  filesLoaded: boolean,
): MigrationLedgerDiagnostic {
  const appliedRecords = ledgerExists
    ? appliedRows.map((row) => ({
        version: Number(row.version),
        name: String(row.name),
        checksum: String(row.checksum),
      }))
    : [];
  const availableByVersion = new Map(
    available.map((file) => [file.version, file]),
  );
  const appliedByVersion = new Map(
    appliedRecords.map((record) => [record.version, record]),
  );
  const pending = filesLoaded
    ? available
        .filter((file) => !appliedByVersion.has(file.version))
        .map((file) => file.version)
    : [];
  const unknown = appliedRecords
    .filter((record) => !availableByVersion.has(record.version))
    .map((record) => ({ version: record.version, name: record.name }));
  const checksumMismatches = filesLoaded
    ? appliedRecords.flatMap((record) => {
        const local = availableByVersion.get(record.version);
        return local && local.checksum !== record.checksum
          ? [
              {
                version: record.version,
                name: record.name,
                expectedChecksum: local.checksum,
                appliedChecksum: record.checksum,
              },
            ]
          : [];
      })
    : [];

  return {
    exists: ledgerExists,
    complete: filesLoaded,
    applied: appliedRecords.map((record) => ({
      version: record.version,
      name: record.name,
    })),
    available: available.map((file) => ({
      version: file.version,
      name: file.name,
      fileName: file.fileName,
    })),
    pending,
    unknown,
    checksumMismatches,
  };
}

function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (typeof value !== 'string') return [];
  const trimmed = value.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    return trimmed
      .slice(1, -1)
      .split(',')
      .map((item) => item.trim().replace(/^"|"$/g, ''))
      .filter(Boolean);
  }
  return [trimmed];
}

async function collectMetadata(
  client: QueryExecutor,
  report: DiagnosticReport,
): Promise<void> {
  const metadata = await inReadOnlyTransaction(client, async () => {
    await selectRows(client, 'SELECT 1 AS ok');
    const rows = await selectRows(
      client,
      `SELECT
         inet_server_addr() AS server_address,
         inet_server_port() AS server_port,
         current_database() AS database_name,
         current_user AS current_user,
         current_schema() AS current_schema,
         current_schemas(true) AS current_schemas`,
    );
    const searchRows = await selectRows(client, 'SHOW search_path');
    const row = rows[0] ?? {};
    return {
      serverAddress: textOrNull(row.server_address),
      serverPort: numberOrNull(row.server_port),
      database: textOrNull(row.database_name),
      currentUser: '[redacted]',
      currentUserPresent: Boolean(row.current_user),
      currentSchema: textOrNull(row.current_schema),
      currentSchemas: normalizeStringArray(row.current_schemas),
      searchPath: textOrNull(searchRows[0]?.search_path),
    } satisfies ActualDatabaseMetadata;
  });
  report.actual = metadata;
}

function relationForReport(
  report: DiagnosticReport,
  tableName: unknown,
): RelationDiagnostic | undefined {
  const relationName = `public.${String(tableName)}`;
  return report.authentication.relations.find(
    (relation) => relation.name === relationName,
  );
}

async function collectAuthenticationSchema(
  client: QueryExecutor,
  report: DiagnosticReport,
): Promise<void> {
  const relationNames = [...EXPECTED_RELATIONS];
  await inReadOnlyTransaction(client, async () => {
    const tableRows = await selectRows(
      client,
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_type = 'BASE TABLE'
         AND table_name = ANY($1::text[])`,
      [relationNames],
    );
    const present = new Set(
      tableRows.map((row) => String(row.table_name)),
    );
    for (const relation of report.authentication.relations) {
      relation.exists = present.has(relation.name.slice('public.'.length));
    }

    const columnRows = await selectRows(
      client,
      `SELECT table_name, column_name, data_type, is_nullable, ordinal_position
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])
       ORDER BY table_name, ordinal_position`,
      [relationNames],
    );
    for (const row of columnRows) {
      relationForReport(report, row.table_name)?.columns.push({
        name: String(row.column_name),
        dataType: String(row.data_type),
        nullable: String(row.is_nullable).toUpperCase() === 'YES',
      });
    }

    const primaryKeyRows = await selectRows(
      client,
      `SELECT tc.table_name, kcu.column_name
       FROM information_schema.table_constraints AS tc
       JOIN information_schema.key_column_usage AS kcu
         ON tc.constraint_catalog = kcu.constraint_catalog
        AND tc.constraint_schema = kcu.constraint_schema
        AND tc.constraint_name = kcu.constraint_name
        AND tc.table_name = kcu.table_name
       WHERE tc.constraint_type = 'PRIMARY KEY'
         AND tc.table_schema = 'public'
         AND tc.table_name = ANY($1::text[])
       ORDER BY tc.table_name, kcu.ordinal_position`,
      [relationNames],
    );
    for (const row of primaryKeyRows) {
      relationForReport(report, row.table_name)?.primaryKey.push(
        String(row.column_name),
      );
    }

    const indexRows = await selectRows(
      client,
      `SELECT tablename, indexname, indexdef
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename = ANY($1::text[])
       ORDER BY tablename, indexname`,
      [relationNames],
    );
    for (const row of indexRows) {
      relationForReport(report, row.tablename)?.indexes.push({
        name: String(row.indexname),
        definition: String(row.indexdef),
      });
    }
  });
}

async function collectMigrationLedger(
  client: QueryExecutor,
  report: DiagnosticReport,
  available: DiagnosticMigrationFile[],
  filesLoaded: boolean,
): Promise<void> {
  await inReadOnlyTransaction(client, async () => {
    const ledgerRows = await selectRows(
      client,
      `SELECT EXISTS (
         SELECT 1
         FROM information_schema.tables
         WHERE table_schema = 'public'
           AND table_name = 'schema_migrations'
           AND table_type = 'BASE TABLE'
       ) AS ledger_exists`,
    );
    const exists = Boolean(ledgerRows[0]?.ledger_exists);
    const appliedRows: AppliedMigrationRow[] = exists
      ? (await selectRows(
          client,
          'SELECT version, name, checksum FROM public.schema_migrations ORDER BY version ASC',
        )).map((row) => ({
          version: row.version,
          name: row.name,
          checksum: row.checksum,
        }))
      : [];
    report.migrationLedger = summarizeMigrationLedger(
      available,
      appliedRows,
      exists,
      filesLoaded,
    );
  });
}

export async function runDiagnostic(
  client: QueryExecutor,
  report: DiagnosticReport,
  signal?: AbortSignal,
): Promise<void> {
  const throwIfAborted = () => {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error('Database diagnostic aborted.');
    }
  };

  let available: DiagnosticMigrationFile[] = [];
  let filesLoaded = true;
  try {
    const files: MigrationFile[] = await loadMigrationFiles();
    available = files.map((file) => ({
      version: file.version,
      name: file.name,
      fileName: path.basename(file.filePath),
      checksum: file.checksum,
    }));
  } catch (error) {
    filesLoaded = false;
    report.errors.push(sanitizeDiagnosticError(error, 'migration-files'));
  }

  const attempt = async (
    stage: string,
    callback: () => Promise<void>,
  ): Promise<void> => {
    throwIfAborted();
    try {
      await callback();
    } catch (error) {
      throwIfAborted();
      report.errors.push(sanitizeDiagnosticError(error, stage));
    }
  };

  await attempt('connection-metadata', () =>
    collectMetadata(client, report),
  );
  await attempt('authentication-schema', () =>
    collectAuthenticationSchema(client, report),
  );
  await attempt('migration-ledger', () =>
    collectMigrationLedger(client, report, available, filesLoaded),
  );
}



export async function runProductionSchemaDiagnostic(
  database: PostgresDatabase,
  target: MigrationTargetSummary,
  options: { signal?: AbortSignal; report?: DiagnosticReport } = {},
): Promise<DiagnosticReport> {
  const report = options.report ?? createInitialReport(target);
  await database.withClient(
    async (client) => {
      report.productionConnection.connected = true;
      await runDiagnostic(
        client as unknown as QueryExecutor,
        report,
        options.signal,
      );
    },
    { signal: options.signal },
  );
  return report;
}
