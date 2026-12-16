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
  env: Record<string, string | undefined>
): MigrationTargetSummary {
  if (env.DEPLOYMENT_ENV?.trim().toLowerCase() !== target) {
    throw new Error(`DEPLOYMENT_ENV must match the explicit migration target "${target}".`);
  }
  if (env.DATABASE_TARGET?.trim().toLowerCase() !== target) {
    throw new Error(`DATABASE_TARGET must match the explicit migration target "${target}".`);
  }

  const rawUrl = (env.DATABASE_URL || '').trim();
  if (!rawUrl || rawUrl === 'MY_DATABASE_URL' || rawUrl === 'CHANGE_ME') {
    throw new Error('DATABASE_URL must be configured for the selected target.');
  }

  let databaseUrl: URL;
  try {
    databaseUrl = new URL(rawUrl);
  } catch {
    throw new Error('DATABASE_URL must be a valid PostgreSQL connection URI.');
  }
  if (
    (databaseUrl.protocol !== 'postgres:' && databaseUrl.protocol !== 'postgresql:') ||
    !databaseUrl.hostname ||
    !databaseUrl.pathname ||
    databaseUrl.pathname === '/'
  ) {
    throw new Error('DATABASE_URL must identify a PostgreSQL host and database.');
  }

  const sslMode = (
    env.PG_SSL_MODE || databaseUrl.searchParams.get('sslmode') || ''
  ).trim().toLowerCase();
  const isLocalHost = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'postgres', 'db']).has(
    databaseUrl.hostname.toLowerCase()
  );
  if (
    (target !== 'development' || !isLocalHost) &&
    sslMode !== 'verify-full' &&
    sslMode !== 'verify-ca'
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
