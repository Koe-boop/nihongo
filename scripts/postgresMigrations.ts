import { config as loadDotenv } from 'dotenv';
import fs from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import path from 'node:path';
import { loadPostgresConfig, PostgresDatabase, scrubDatabaseSecrets } from '../server/db/postgres.ts';
import {
  parseMigrationCommandArgs,
  productionMigrationApprovalPhrase,
  validateDistinctMigrationUser,
  validateMigrationTarget,
} from '../server/db/migrationSafety.ts';
import type { MigrationStatusSummary } from '../server/db/migrations.ts';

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

  const databaseUrl = options.mode === 'apply'
    ? (process.env.MIGRATION_DATABASE_URL || '').trim()
    : (process.env.DATABASE_URL || '').trim();
  if (options.mode === 'apply' && !databaseUrl) {
    throw new Error('MIGRATION_DATABASE_URL must be configured for migration apply.');
  }
  if (options.mode === 'apply') {
    validateDistinctMigrationUser(databaseUrl, process.env.DATABASE_URL);
  }
  const targetEnv = { ...process.env, DATABASE_URL: databaseUrl };
  const target = validateMigrationTarget(options.target, targetEnv);
  console.log(
    `Migration target: ${target.target} (database=${target.databaseHost}/${target.databaseName}, TLS=${target.sslMode})`
  );

  const db = new PostgresDatabase(loadPostgresConfig(targetEnv));
  if (!db.isConfigured()) {
    throw new Error(db.getConfigSummary().configError || 'PostgreSQL is not configured.');
  }

  try {
    const before = await db.inspectMigrations();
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
