import { lookup } from 'node:dns/promises';
import type { QueryExecutor } from './migrations.ts';

export type MigrationTarget = 'development' | 'staging' | 'production';
export type MigrationCommandMode = 'status' | 'apply';

export interface MigrationCommandOptions {
  mode: MigrationCommandMode;
  target: MigrationTarget;
}

export interface MigrationTargetSummary {
  target: MigrationTarget;
  databaseHost: string;
  databaseName: string;
  sslMode: string;
}

export interface MigrationConnectionIdentity {
  database: string;
  currentUser: string;
  currentSchema: string | null;
  currentSchemas: string[];
  searchPath: string | null;
  serverAddress: string | null;
  serverPort: number | null;
}

export interface MigrationIdentityValidationOptions {
  expectedServerAddresses?: readonly string[];
  requireServerAddress?: boolean;
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/**
 * node-pg has no array parser registered for PostgreSQL name[] values, so
 * current_schemas(false) arrives as the raw array literal string "{public}"
 * unless the query casts it to text[]. Accept both the parsed array form and
 * the raw literal form so the search path validation never silently drops the
 * schema list.
 */
function parseSchemaList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry));
  }
  if (typeof value === 'string') {
    const inner = value.trim().replace(/^\{/, '').replace(/\}$/, '');
    if (!inner) return [];
    return inner
      .split(',')
      .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'));
  }
  return [];
}

function normalizeServerAddress(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0] || value;
}

/**
 * Supabase Session Pooler hostnames (for example
 * aws-1-eu-west-1.pooler.supabase.com) terminate at a connection pooler, so
 * inet_server_addr() reports the backend database server address, which can
 * never match the pooler hostname's DNS records. Only hostnames inside
 * Supabase-controlled pooler domains are treated as pooled; every other host
 * keeps the strict backend-address vs DNS identity check.
 */
export function isSupabaseSessionPoolerHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, '');
  return (
    normalized.endsWith('.pooler.supabase.com') ||
    normalized.endsWith('.pooler.supabase.co')
  );
}

export async function inspectMigrationConnectionIdentity(
  client: QueryExecutor,
): Promise<MigrationConnectionIdentity> {
  const result = await client.query<{
    database: unknown;
    current_user: unknown;
    current_schema: unknown;
    current_schemas: unknown;
    search_path: unknown;
    server_address: unknown;
    server_port: unknown;
  }>(`
    SELECT
      current_database() AS database,
      current_user AS current_user,
      current_schema() AS current_schema,
      current_schemas(false)::text[] AS current_schemas,
      current_setting('search_path') AS search_path,
      inet_server_addr()::text AS server_address,
      inet_server_port() AS server_port
  `);
  const row = result.rows[0];
  if (!row) throw new Error('PostgreSQL connection identity returned no metadata.');
  const rawPort = row.server_port === null || row.server_port === undefined
    ? null
    : Number(row.server_port);
  return {
    database: String(row.database ?? ''),
    currentUser: String(row.current_user ?? ''),
    currentSchema: nullableString(row.current_schema),
    currentSchemas: parseSchemaList(row.current_schemas),
    searchPath: nullableString(row.search_path),
    serverAddress: nullableString(row.server_address),
    serverPort: rawPort !== null && Number.isFinite(rawPort) ? rawPort : null,
  };
}

export function validateMigrationConnectionIdentity(
  identity: MigrationConnectionIdentity,
  connectionUrl: string,
  options: MigrationIdentityValidationOptions = {},
): void {
  let parsed: URL;
  try {
    parsed = new URL(connectionUrl);
  } catch {
    throw new Error('Migration connection URL must be valid before identity verification.');
  }
  let expectedDatabase: string;
  try {
    expectedDatabase = decodeURIComponent(parsed.pathname.slice(1));
  } catch {
    throw new Error('Migration connection URL has an invalid database name.');
  }
  if (!expectedDatabase || identity.database !== expectedDatabase) {
    throw new Error('Connected database does not match the configured migration target database.');
  }
  if (!identity.currentUser) {
    throw new Error('Connected PostgreSQL user identity is unavailable.');
  }
  const expectedPort = Number(parsed.port || 5432);
  if (identity.serverPort !== expectedPort) {
    throw new Error('Connected PostgreSQL port does not match the configured migration target.');
  }
  if (identity.currentSchema !== 'public' || !identity.currentSchemas.includes('public')) {
    throw new Error('Migration connection search_path must resolve to the public schema.');
  }
  if (options.requireServerAddress && !identity.serverAddress) {
    throw new Error('Remote migration connection did not report a PostgreSQL server address.');
  }
  // Direct connections verify the backend address against the configured
  // hostname's DNS records. Supabase Session Pooler connections are exempt:
  // inet_server_addr() then reports the backend database server, which can
  // never match pooler DNS. For pooled connections the endpoint identity is
  // the configured hostname itself, pinned to DATABASE_EXPECTED_HOST by
  // validateMigrationTarget before any connection and cryptographically
  // verified by TLS verify-full, so the pooler domain cannot be spoofed
  // without a valid provider certificate. Database, port, user, and
  // search_path identity checks above still apply unchanged.
  if (options.expectedServerAddresses && !isSupabaseSessionPoolerHostname(parsed.hostname)) {
    const expectedAddresses = new Set(
      options.expectedServerAddresses.map((address) => normalizeServerAddress(address)),
    );
    if (
      !identity.serverAddress ||
      !expectedAddresses.has(normalizeServerAddress(identity.serverAddress))
    ) {
      throw new Error('Connected PostgreSQL server address does not match the configured hostname.');
    }
  }
}

export async function resolveMigrationServerAddresses(
  connectionUrl: string,
): Promise<string[]> {
  const parsed = new URL(connectionUrl);
  const addresses = await lookup(parsed.hostname, { all: true, verbatim: true });
  if (addresses.length === 0) {
    throw new Error('Could not resolve the configured migration database hostname.');
  }
  return addresses.map((entry) => normalizeServerAddress(entry.address));
}

export function getPostgresHost(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:'
      ? parsed.hostname.toLowerCase()
      : null;
  } catch {
    return null;
  }
}

export function validateDistinctMigrationUser(
  migrationUrl: string | undefined,
  runtimeUrl: string | undefined,
): void {
  let migration: URL;
  let runtime: URL;
  try {
    migration = new URL(migrationUrl || '');
    runtime = new URL(runtimeUrl || '');
  } catch {
    throw new Error('Both migration and runtime database URLs must be valid connection URIs.');
  }
  const validProtocol = (url: URL) => url.protocol === 'postgres:' || url.protocol === 'postgresql:';
  if (!validProtocol(migration) || !validProtocol(runtime) || !migration.username || !runtime.username) {
    throw new Error('Both migration and runtime URLs must use PostgreSQL credentials.');
  }

  const decode = (value: string): string | null => {
    try {
      return decodeURIComponent(value);
    } catch {
      return null;
    }
  };
  const identity = (url: URL) => {
    const databaseName = decode(url.pathname.slice(1));
    const username = decode(url.username);
    if (!url.hostname || !databaseName || !username) return null;
    return {
      host: url.hostname.toLowerCase().replace(/\.$/, ''),
      port: url.port || '5432',
      databaseName,
      username,
    };
  };
  const migrationIdentity = identity(migration);
  const runtimeIdentity = identity(runtime);
  if (!migrationIdentity || !runtimeIdentity) {
    throw new Error('Both database URLs must identify a host, port, database, and username.');
  }
  if (
    migrationIdentity.host !== runtimeIdentity.host ||
    migrationIdentity.port !== runtimeIdentity.port ||
    migrationIdentity.databaseName !== runtimeIdentity.databaseName
  ) {
    throw new Error('MIGRATION_DATABASE_URL must target the same host, port, and database as DATABASE_URL.');
  }
  if (migrationIdentity.username === runtimeIdentity.username) {
    throw new Error('MIGRATION_DATABASE_URL must use a separate migration role.');
  }
}

const MIGRATION_TARGETS = new Set<MigrationTarget>([
  'development',
  'staging',
  'production',
]);

export function parseMigrationCommandArgs(args: readonly string[]): MigrationCommandOptions {
  if (
    args.length !== 3 ||
    (args[0] !== 'status' && args[0] !== 'apply') ||
    args[1] !== '--target' ||
    !MIGRATION_TARGETS.has(args[2] as MigrationTarget)
  ) {
    throw new Error(
      'Usage: postgresMigrations.ts <status|apply> --target <development|staging|production>'
    );
  }
  return {
    mode: args[0],
    target: args[2] as MigrationTarget,
  };
}

export function validateMigrationTarget(
  target: MigrationTarget,
  env: Record<string, string | undefined>,
  connectionVariable = 'DATABASE_URL',
): MigrationTargetSummary {
  if (env.DEPLOYMENT_ENV?.trim().toLowerCase() !== target) {
    throw new Error(`DEPLOYMENT_ENV must match the explicit migration target "${target}".`);
  }
  if (env.DATABASE_TARGET?.trim().toLowerCase() !== target) {
    throw new Error(`DATABASE_TARGET must match the explicit migration target "${target}".`);
  }
  if (target !== 'development' && env.NODE_ENV?.trim().toLowerCase() !== 'production') {
    throw new Error(`NODE_ENV=production is required for ${target} migration commands.`);
  }

  const rawUrl = (env[connectionVariable] || '').trim();
  if (!rawUrl || rawUrl === 'MY_DATABASE_URL' || rawUrl === 'CHANGE_ME') {
    throw new Error(`${connectionVariable} must be configured for the selected target.`);
  }

  let databaseUrl: URL;
  try {
    databaseUrl = new URL(rawUrl);
  } catch {
    throw new Error(`${connectionVariable} must be a valid PostgreSQL connection URI.`);
  }
  if (
    (databaseUrl.protocol !== 'postgres:' && databaseUrl.protocol !== 'postgresql:') ||
    !databaseUrl.hostname ||
    !databaseUrl.pathname ||
    databaseUrl.pathname === '/'
  ) {
    throw new Error(`${connectionVariable} must identify a PostgreSQL host and database.`);
  }

  const sslMode = (
    env.PG_SSL_MODE || databaseUrl.searchParams.get('sslmode') || ''
  ).trim().toLowerCase();
  const isLocalHost = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'postgres', 'db']).has(
    databaseUrl.hostname.toLowerCase()
  );
  if (
    (target !== 'development' || !isLocalHost) &&
    sslMode !== 'verify-full'
  ) {
    throw new Error('Remote migration targets require PG_SSL_MODE=verify-full.');
  }
  if (target !== 'development') {
    const expectedHost = (env.DATABASE_EXPECTED_HOST || '').trim().toLowerCase();
    if (!expectedHost || expectedHost !== databaseUrl.hostname.toLowerCase()) {
      throw new Error('DATABASE_EXPECTED_HOST must match the selected target database hostname.');
    }
  }

  return {
    target,
    databaseHost: databaseUrl.hostname,
    databaseName: databaseUrl.pathname.slice(1),
    sslMode: target === 'development' ? sslMode || 'provider default' : 'verify-full',
  };
}

export function validateProductionResourceTargets(input: {
  isProductionRuntime: boolean;
  deploymentEnv: string | undefined;
  databaseConfigured: boolean;
  databaseTarget: string | undefined;
  databaseSslMode: string | undefined;
  databaseHost: string | null;
  databaseExpectedHost: string | undefined;
  r2Configured: boolean;
  r2Target: string | undefined;
  r2BucketName: string | null;
  r2ExpectedBucketName: string | undefined;
}): void {
  if (!input.isProductionRuntime || (!input.databaseConfigured && !input.r2Configured)) {
    return;
  }

  const deploymentEnv = input.deploymentEnv?.trim().toLowerCase();
  if (deploymentEnv !== 'staging' && deploymentEnv !== 'production') {
    throw new Error('DEPLOYMENT_ENV must be staging or production when cloud services are configured.');
  }
  if (
    input.databaseConfigured &&
    input.databaseTarget?.trim().toLowerCase() !== deploymentEnv
  ) {
    throw new Error('DATABASE_TARGET must match DEPLOYMENT_ENV.');
  }
  if (input.databaseConfigured && input.databaseSslMode !== 'verify-full') {
    throw new Error('Production runtimes require PostgreSQL TLS certificate verification.');
  }
  if (
    input.databaseConfigured &&
    (!input.databaseHost ||
      input.databaseExpectedHost?.trim().toLowerCase() !== input.databaseHost.toLowerCase())
  ) {
    throw new Error('DATABASE_EXPECTED_HOST must match the configured database hostname.');
  }
  if (input.r2Configured && input.r2Target?.trim().toLowerCase() !== deploymentEnv) {
    throw new Error('R2_TARGET must match DEPLOYMENT_ENV.');
  }
  if (
    input.r2Configured &&
    (!input.r2BucketName ||
      input.r2ExpectedBucketName?.trim().toLowerCase() !== input.r2BucketName.toLowerCase())
  ) {
    throw new Error('R2_EXPECTED_BUCKET_NAME must match the configured R2 bucket.');
  }
}

export function productionMigrationApprovalPhrase(target: MigrationTargetSummary): string {
  return `APPLY MIGRATIONS TO production ${target.databaseHost}/${target.databaseName}`;
}
