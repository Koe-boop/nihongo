import { config as loadDotenv } from 'dotenv';
import fs from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import path from 'node:path';
import { loadPostgresConfig, PostgresDatabase, scrubDatabaseSecrets } from '../server/db/postgres.ts';
import {
  inspectMigrationConnectionIdentity,
  parseMigrationCommandArgs,
  productionMigrationApprovalPhrase,
  resolveMigrationServerAddresses,
  validateDistinctMigrationUser,
  validateMigrationConnectionIdentity,
  validateMigrationTarget,
} from '../server/db/migrationSafety.ts';
import type {
  MigrationConnectionIdentity,
  MigrationTarget,
} from '../server/db/migrationSafety.ts';
import { inspectPostgresMigrations } from '../server/db/migrations.ts';
import type { MigrationStatusSummary, QueryExecutor } from '../server/db/migrations.ts';
import { assertReadOnlyStatement } from '../server/db/schemaDiagnostic.ts';

function printStatus(status: MigrationStatusSummary): void {
  console.log(`Migration ledger: ${status.ledgerExists ? 'present' : 'not initialized'}`);
  console.log(`Local migrations: ${status.totalFound}`);
  console.log(`Applied: ${status.applied.map((item) => item.version).join(', ') || 'none'}`);
  console.log(`Pending: ${status.pending.map((item) => item.version).join(', ') || 'none'}`);
  if (status.unknownApplied.length > 0) {
    console.error(
      `Unknown applied versions: ${status.unknownApplied.map((item) => item.version).join(', ')}`
    );
  }
  if (status.checksumMismatches.length > 0) {
    console.error(
      `Checksum mismatches: ${status.checksumMismatches.map((item) => item.version).join(', ')}`
    );
  }
}

function printConnectionIdentity(identity: MigrationConnectionIdentity): void {
  console.log(
    `Connection identity: database=${identity.database}, schema=${identity.currentSchema || 'unknown'}, server=${identity.serverAddress || 'unknown'}:${identity.serverPort || 'unknown'}`
  );
  console.log(`Search path: ${identity.searchPath || 'unknown'}`);
}

function readOnlyClient(client: QueryExecutor): QueryExecutor {
  return {
    query: async <R = Record<string, unknown>>(text: string, params?: unknown[]) => {
      assertReadOnlyStatement(text);
      return client.query<R>(text, params);
    },
  };
}

async function inspectVerifiedMigrations(
  db: PostgresDatabase,
  connectionUrl: string,
  target: MigrationTarget,
  expectedServerAddresses?: readonly string[],
): Promise<{ status: MigrationStatusSummary; identity: MigrationConnectionIdentity }> {
  return db.withTransaction(async (client) => {
    const readOnly = readOnlyClient(client);
    const identity = await inspectMigrationConnectionIdentity(readOnly);
    validateMigrationConnectionIdentity(identity, connectionUrl, {
      expectedServerAddresses,
      requireServerAddress: target !== 'development',
    });
    const status = await inspectPostgresMigrations(readOnly);
    return { status, identity };
  }, { readOnly: true });
}

function requiredEnvironment(name: string): string {
  const value = (process.env[name] || '').trim();
  if (!value) throw new Error(`${name} must be configured for the selected migration command.`);
  return value;
}

async function confirmProductionMigration(phrase: string): Promise<void> {
  if (!stdin.isTTY) {
    throw new Error('Production migration requires an interactive terminal confirmation.');
  }
  const readline = createInterface({ input: stdin, output: stdout });
  try {
    const answer = await readline.question(`Type exactly "${phrase}" to continue: `);
    if (answer !== phrase) {
      throw new Error('Production migration confirmation did not match; no migration was run.');
    }
  } finally {
    readline.close();
  }
}

async function main(): Promise<void> {
  const options = parseMigrationCommandArgs(process.argv.slice(2));
  const envFile = path.resolve(process.cwd(), `.env.${options.target}`);
  if (fs.existsSync(envFile)) {
    const result = loadDotenv({ path: envFile, override: false });
    if (result.error) throw result.error;
  }
  if (options.target === 'development') {
    const rootEnvFile = path.resolve(process.cwd(), '.env');
    if (fs.existsSync(rootEnvFile)) {
      const result = loadDotenv({ path: rootEnvFile, override: false });
      if (result.error) throw result.error;
    }
  }

  const connectionVariable = options.mode === 'status'
    ? 'MIGRATION_STATUS_DATABASE_URL'
    : 'MIGRATION_DATABASE_URL';
  if (options.mode === 'status' && !(process.env.MIGRATION_STATUS_DATABASE_URL || '').trim()) {
    throw new Error(
      'MIGRATION_STATUS_DATABASE_URL must be configured for migration status; DATABASE_URL is never used as a fallback.'
    );
  }
  const databaseUrl = requiredEnvironment(connectionVariable);
  const runtimeUrl = options.mode === 'apply' ? requiredEnvironment('DATABASE_URL') : undefined;
  if (runtimeUrl) validateDistinctMigrationUser(databaseUrl, runtimeUrl);

  const targetEnv = { ...process.env, DATABASE_URL: runtimeUrl || databaseUrl };
  const target = options.mode === 'apply'
    ? validateMigrationTarget(options.target, targetEnv)
    : validateMigrationTarget(options.target, targetEnv, connectionVariable);
  if (options.mode === 'apply') {
    validateMigrationTarget(options.target, { ...process.env, DATABASE_URL: databaseUrl }, connectionVariable);
  }
  console.log(
    `Migration target: ${target.target} (database=${target.databaseHost}/${target.databaseName}, TLS=${target.sslMode})`
  );

  const db = new PostgresDatabase(loadPostgresConfig({
    ...process.env,
    DATABASE_URL: databaseUrl,
    PG_POOL_MAX: '1',
  }));
  if (!db.isConfigured()) {
    throw new Error(db.getConfigSummary().configError || 'PostgreSQL is not configured.');
  }

  try {
    const expectedServerAddresses = options.target === 'development'
      ? undefined
      : await resolveMigrationServerAddresses(databaseUrl);
    const { status: before, identity } = await inspectVerifiedMigrations(
      db,
      databaseUrl,
      options.target,
      expectedServerAddresses,
    );
    printConnectionIdentity(identity);
    printStatus(before);
    if (options.mode === 'status') return;

    if (before.unknownApplied.length > 0 || before.checksumMismatches.length > 0) {
      throw new Error('Migration apply refused because database history needs operator review.');
    }
    if (options.target === 'production') {
      await confirmProductionMigration(productionMigrationApprovalPhrase(target));
    }

    const result = await db.runMigrationsAndVerify();
    console.log(
      `Migration execution complete (newlyApplied=${result.migrationSummary?.newlyApplied.join(', ') || 'none'}, schemaVerified=${result.schemaVerified}).`
    );
    if (!result.schemaVerified) {
      throw new Error(`Database schema verification failed; missing tables=${result.missingTables.join(', ') || 'unknown'}.`);
    }
  } finally {
    await db.close();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`PostgreSQL migration command failed: ${scrubDatabaseSecrets(message)}`);
  process.exitCode = 1;
});
