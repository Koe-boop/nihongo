import { Pool } from 'pg';
import type { PoolClient, PoolConfig, QueryResult, QueryResultRow } from 'pg';
import { X509Certificate } from 'node:crypto';
import tls from 'node:tls';
import { buildSafePublicError } from '../productionConfig.ts';
import {
  EXPECTED_CLOUD_SCHEMA_TABLES,
  inspectPostgresMigrations,
  runPostgresMigrations,
  verifyExpectedTablesExist,
} from './migrations.ts';
import type { MigrationRunSummary, MigrationStatusSummary, QueryExecutor } from './migrations.ts';

export type PostgresSslMode = 'disable' | 'require' | 'verify-full';

export interface PostgresConfig {
  configured: boolean;
  connectionString: string | null;
  sslMode: PostgresSslMode;
  caCertificate: string | null;
  maxPoolSize: number;
  idleTimeoutMs: number;
  connectionTimeoutMs: number;
  configError: string | null;
}

export interface PostgresHealthStatus {
  configured: boolean;
  connected: boolean;
  schemaReady: boolean;
  latestMigrationVersion: number | null;
  missingTablesCount: number;
  sslEnabled: boolean;
  error: string | null;
}

const POSTGRES_PLACEHOLDERS = new Set([
  'MY_DATABASE_URL',
  'CHANGE_ME',
  'postgresql://user:password@host:5432/nihongo_studio',
  'postgres://user:password@host:5432/nihongo_studio',
]);

function isLocalDatabaseHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host === 'postgres' ||
    host === 'db'
  );
}

function parseCaCertificate(rawCertificate: string): string | null {
  const pemPattern = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;
  const blocks = Array.from(rawCertificate.matchAll(pemPattern), (match) => match[0]);
  if (blocks.length === 0 || rawCertificate.replace(pemPattern, '').trim()) return null;
  try {
    const certificates = blocks.map((block) => new X509Certificate(block));
    if (certificates.some((certificate) => !certificate.ca)) return null;
    tls.createSecureContext({ ca: blocks });
    return rawCertificate;
  } catch {
    return null;
  }
}

export function scrubDatabaseSecrets(rawMessage: string): string {
  return rawMessage
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(password|passwd|pwd|secret|token|api[_-]?key)\b\s*[:=]\s*([^\s&,'"]+)/gi, '$1=[REDACTED]');
}

export function loadPostgresConfig(
  env: Record<string, string | undefined> = process.env
): PostgresConfig {
  const rawUrl = (env.DATABASE_URL || '').trim();
  const rawCaCertificate = (env.DATABASE_CA_CERT || '').trim();
  const caCertificate = rawCaCertificate ? parseCaCertificate(rawCaCertificate) : null;
  const maxPoolRaw = Number(env.PG_POOL_MAX);
  const maxPoolSize =
    Number.isInteger(maxPoolRaw) && maxPoolRaw >= 1 && maxPoolRaw <= 25 ? maxPoolRaw : 5;

  if (!rawUrl || POSTGRES_PLACEHOLDERS.has(rawUrl)) {
    return {
      configured: false,
      connectionString: null,
      sslMode: 'disable',
      caCertificate,
      maxPoolSize,
      idleTimeoutMs: 30_000,
      connectionTimeoutMs: 5_000,
      configError: null,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      configured: false,
      connectionString: null,
      sslMode: 'disable',
      caCertificate,
      maxPoolSize,
      idleTimeoutMs: 30_000,
      connectionTimeoutMs: 5_000,
      configError: 'DATABASE_URL must be a valid postgresql:// or postgres:// connection URI.',
    };
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    return {
      configured: false,
      connectionString: null,
      sslMode: 'disable',
      caCertificate,
      maxPoolSize,
      idleTimeoutMs: 30_000,
      connectionTimeoutMs: 5_000,
      configError: 'DATABASE_URL must use the postgresql:// or postgres:// scheme.',
    };
  }

  if (!parsed.hostname) {
    return {
      configured: false,
      connectionString: null,
      sslMode: 'disable',
      caCertificate,
      maxPoolSize,
      idleTimeoutMs: 30_000,
      connectionTimeoutMs: 5_000,
      configError: 'DATABASE_URL is missing a database host.',
    };
  }

  const rawSslMode = (env.PG_SSL_MODE || parsed.searchParams.get('sslmode') || '').trim().toLowerCase();
  let sslMode: PostgresSslMode;
  if (rawSslMode === 'disable' || rawSslMode === 'false') {
    sslMode = 'disable';
  } else if (rawSslMode === 'verify-full' || rawSslMode === 'verify-ca') {
    sslMode = 'verify-full';
  } else if (rawSslMode === 'require' || rawSslMode === 'true' || !isLocalDatabaseHost(parsed.hostname)) {
    sslMode = 'require';
  } else {
    sslMode = 'disable';
  }

  const isSupabaseHost =
    parsed.hostname.toLowerCase().endsWith('.supabase.com') ||
    parsed.hostname.toLowerCase().endsWith('.supabase.co');
  const caConfigError = rawCaCertificate && !caCertificate
    ? 'DATABASE_CA_CERT must contain a PEM-encoded certificate.'
    : sslMode === 'verify-full' && isSupabaseHost && !caCertificate
      ? 'DATABASE_CA_CERT must contain the Supabase database root certificate when PG_SSL_MODE=verify-full.'
      : null;
  const remoteTlsDisabled = sslMode === 'disable' && !isLocalDatabaseHost(parsed.hostname);
  if (caConfigError || remoteTlsDisabled) {
    return {
      configured: false,
      connectionString: null,
      sslMode,
      caCertificate,
      maxPoolSize,
      idleTimeoutMs: 30_000,
      connectionTimeoutMs: 5_000,
      configError: caConfigError || 'TLS verification cannot be disabled for a remote PostgreSQL host.',
    };
  }

  return {
    configured: true,
    connectionString: rawUrl,
    sslMode,
    caCertificate,
    maxPoolSize,
    idleTimeoutMs: 30_000,
    connectionTimeoutMs: 5_000,
    configError: null,
  };
}

export function buildPoolConfig(config: PostgresConfig): PoolConfig {
  if (!config.configured || !config.connectionString) {
    throw new Error(config.configError || 'PostgreSQL DATABASE_URL is not configured.');
  }

  const parsedConnectionString = new URL(config.connectionString);
  if (config.sslMode === 'disable' && !isLocalDatabaseHost(parsedConnectionString.hostname)) {
    throw new Error('TLS verification cannot be disabled for a remote PostgreSQL host.');
  }

  // pg parses connectionString after Pool options and may let URI SSL options
  // override the verified TLS object. SSL is configured here, so remove those
  // query parameters before handing the URI to the driver.
  const sslOptions = new Set([
    'ssl', 'sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'sslpassword',
    'sslnegotiation', 'uselibpqcompat',
  ]);
  for (const key of Array.from(parsedConnectionString.searchParams.keys())) {
    if (sslOptions.has(key.toLowerCase())) parsedConnectionString.searchParams.delete(key);
  }

  const ssl: PoolConfig['ssl'] = config.sslMode === 'disable'
    ? false
    : {
        // Node TLS verifies both certificate chain and host identity by default.
        rejectUnauthorized: true,
        ...(config.caCertificate ? { ca: config.caCertificate } : {}),
      };

  return {
    connectionString: parsedConnectionString.toString(),
    ssl,
    max: config.maxPoolSize,
    idleTimeoutMillis: config.idleTimeoutMs,
    connectionTimeoutMillis: config.connectionTimeoutMs,
    allowExitOnIdle: true,
  };
}

export class PostgresDatabase {
  private readonly config: PostgresConfig;
  private pool: Pool | null = null;
  private latestMigrationVersion: number | null = null;
  private lastInitError: string | null = null;

  constructor(config: PostgresConfig = loadPostgresConfig()) {
    this.config = config;
    if (config.configError) {
      this.lastInitError = config.configError;
    }
  }

  isConfigured(): boolean {
    return this.config.configured && !this.config.configError;
  }

  getConfigSummary(): Omit<PostgresConfig, 'connectionString' | 'caCertificate'> {
    return {
      configured: this.config.configured,
      sslMode: this.config.sslMode,
      maxPoolSize: this.config.maxPoolSize,
      idleTimeoutMs: this.config.idleTimeoutMs,
      connectionTimeoutMs: this.config.connectionTimeoutMs,
      configError: this.config.configError,
    };
  }

  private getOrCreatePool(): Pool {
    if (!this.isConfigured()) {
      throw new Error(this.config.configError || 'PostgreSQL is not configured.');
    }
    if (!this.pool) {
      this.pool = new Pool(buildPoolConfig(this.config));
      this.pool.on('error', (err) => {
        const safe = scrubDatabaseSecrets(err.message || 'PostgreSQL idle client error');
        console.error(`[postgres] Pool background error: ${safe}`);
      });
    }
    return this.pool;
  }

  async query<R extends QueryResultRow = Record<string, unknown>>(
    text: string,
    params?: unknown[]
  ): Promise<QueryResult<R>> {
    const pool = this.getOrCreatePool();
    return pool.query<R>(text, params);
  }

  async withClient<T>(
    fn: (client: PoolClient) => Promise<T>,
    options: { signal?: AbortSignal } = {},
  ): Promise<T> {
    const signal = options.signal;
    if (signal?.aborted) {
      throw new Error('PostgreSQL client operation aborted.');
    }

    const pool = this.getOrCreatePool();
    const client: PoolClient = await pool.connect();
    let released = false;
    const release = (error?: Error) => {
      if (released) return;
      released = true;
      if (error) {
        try {
          client.release(error);
        } catch {
          // The driver may already have closed the client.
        }
        return;
      }
      client.release();
    };

    let rejectAborted: ((reason: Error) => void) | undefined;
    const aborted = signal
      ? new Promise<never>((_, reject) => {
          rejectAborted = reject;
        })
      : undefined;
    const onAbort = () => {
      const error = new Error('PostgreSQL client operation aborted.');
      release(error);
      rejectAborted?.(error);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      let operation: Promise<T>;
      if (signal?.aborted) {
        onAbort();
        operation = Promise.reject(
          new Error('PostgreSQL client operation aborted.'),
        );
      } else {
        operation = fn(client);
      }
      return aborted ? await Promise.race([operation, aborted]) : await operation;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      release();
    }
  }

  async withTransaction<T>(
    fn: (client: QueryExecutor) => Promise<T>,
    options: { readOnly?: boolean } = {},
  ): Promise<T> {
    const pool = this.getOrCreatePool();
    const client: PoolClient = await pool.connect();
    try {
      await client.query(options.readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
      const result = await fn({
        query: async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => {
          const res = await client.query<R & QueryResultRow>(sql, params);
          return { rows: res.rows, rowCount: res.rowCount };
        },
      });
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback failure after original error
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async inspectMigrations(customMigrationsDir?: string): Promise<MigrationStatusSummary> {
    if (!this.isConfigured()) {
      throw new Error(this.config.configError || 'PostgreSQL DATABASE_URL is not configured.');
    }
    return inspectPostgresMigrations(
      {
        query: async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => {
          const result = await this.query<R & QueryResultRow>(sql, params);
          return { rows: result.rows, rowCount: result.rowCount };
        },
      },
      customMigrationsDir
    );
  }

  async runMigrationsAndVerify(customMigrationsDir?: string): Promise<{
    initialized: boolean;
    migrationSummary: MigrationRunSummary | null;
    schemaVerified: boolean;
    missingTables: string[];
  }> {
    if (!this.isConfigured()) {
      return {
        initialized: false,
        migrationSummary: null,
        schemaVerified: false,
        missingTables: [],
      };
    }

    try {
      const summary = await runPostgresMigrations(
        (fn) => this.withTransaction(fn),
        customMigrationsDir
      );
      const tableCheck = await verifyExpectedTablesExist(
        {
          query: async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => {
            const res = await this.query<R & QueryResultRow>(sql, params);
            return { rows: res.rows, rowCount: res.rowCount };
          },
        },
        EXPECTED_CLOUD_SCHEMA_TABLES
      );
      this.latestMigrationVersion = summary.latestVersion;
      this.lastInitError = tableCheck.ok
        ? null
        : `Missing required schema tables: ${tableCheck.missingTables.join(', ')}`;

      return {
        initialized: tableCheck.ok,
        migrationSummary: summary,
        schemaVerified: tableCheck.ok,
        missingTables: tableCheck.missingTables,
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      this.lastInitError = scrubDatabaseSecrets(rawMsg);
      throw new Error(this.lastInitError);
    }
  }

  async checkHealth(isProduction = false): Promise<PostgresHealthStatus> {
    if (this.config.configError) {
      return {
        configured: false,
        connected: false,
        schemaReady: false,
        latestMigrationVersion: null,
        missingTablesCount: EXPECTED_CLOUD_SCHEMA_TABLES.length,
        sslEnabled: false,
        error: this.config.configError,
      };
    }

    if (!this.config.configured) {
      return {
        configured: false,
        connected: false,
        schemaReady: false,
        latestMigrationVersion: null,
        missingTablesCount: EXPECTED_CLOUD_SCHEMA_TABLES.length,
        sslEnabled: false,
        error: null,
      };
    }

    try {
      await this.query('SELECT 1 AS ok');
      const tableCheck = await verifyExpectedTablesExist(
        {
          query: async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => {
            const res = await this.query<R & QueryResultRow>(sql, params);
            return { rows: res.rows, rowCount: res.rowCount };
          },
        },
        EXPECTED_CLOUD_SCHEMA_TABLES
      );

      let latestVersion = this.latestMigrationVersion;
      if (tableCheck.presentTables.includes('schema_migrations')) {
        const migRow = await this.query<{ max_version: number | null }>(
          'SELECT MAX(version) AS max_version FROM public.schema_migrations'
        );
        latestVersion = migRow.rows[0]?.max_version ?? null;
        this.latestMigrationVersion = latestVersion;
      }

      return {
        configured: true,
        connected: true,
        schemaReady: tableCheck.ok,
        latestMigrationVersion: latestVersion,
        missingTablesCount: tableCheck.missingTables.length,
        sslEnabled: this.config.sslMode !== 'disable',
        error: tableCheck.ok ? null : this.lastInitError || 'Database schema migrations pending.',
      };
    } catch (err) {
      const scrubbed = scrubDatabaseSecrets(err instanceof Error ? err.message : String(err));
      return {
        configured: true,
        connected: false,
        schemaReady: false,
        latestMigrationVersion: this.latestMigrationVersion,
        missingTablesCount: EXPECTED_CLOUD_SCHEMA_TABLES.length,
        sslEnabled: this.config.sslMode !== 'disable',
        error: buildSafePublicError(scrubbed, 'PostgreSQL connection check failed.', isProduction),
      };
    }
  }

  async close(): Promise<void> {
    if (this.pool) {
      const current = this.pool;
      this.pool = null;
      await current.end();
    }
  }
}

let sharedPostgresDb: PostgresDatabase | null = null;

export function getSharedPostgresDatabase(): PostgresDatabase {
  if (!sharedPostgresDb) {
    sharedPostgresDb = new PostgresDatabase(loadPostgresConfig());
  }
  return sharedPostgresDb;
}

export async function closeSharedPostgresDatabase(): Promise<void> {
  if (sharedPostgresDb) {
    const db = sharedPostgresDb;
    sharedPostgresDb = null;
    await db.close();
  }
}
