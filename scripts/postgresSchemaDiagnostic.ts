import { parse as parseDotenv } from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PostgresDatabase, scrubDatabaseSecrets } from '../server/db/postgres.ts';
import {
  createInitialReport,
  loadDiagnosticProductionConfig,
  parseDiagnosticArgs,
  runProductionSchemaDiagnostic,
  sanitizeDiagnosticError,
} from '../server/db/schemaDiagnostic.ts';
import type { DiagnosticError } from '../server/db/schemaDiagnostic.ts';
import { buildSafePublicError } from '../server/productionConfig.ts';

/**
 * Load `.env.production` with non-overriding semantics so the production
 * diagnostic CLI matches `scripts/postgresMigrations.ts --target production`.
 * Never reads `.env` or falls back to development credentials.
 */
export function loadProductionDiagnosticEnv(
  baseEnv: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...baseEnv };
  const envFile = path.resolve(cwd, '.env.production');
  if (fs.existsSync(envFile)) {
    const parsed = parseDotenv(fs.readFileSync(envFile, 'utf8'));
    for (const [key, value] of Object.entries(parsed)) {
      if (merged[key] === undefined) {
        merged[key] = value;
      }
    }
  }
  return merged;
}

function sanitizeStartupError(error: unknown): DiagnosticError {
  const raw = error instanceof Error ? error.message : String(error);
  return {
    stage: 'startup',
    code: null,
    message: buildSafePublicError(
      scrubDatabaseSecrets(raw),
      'Database diagnostic configuration failed.',
      true,
    ),
  };
}

export async function main(): Promise<void> {
  parseDiagnosticArgs(process.argv.slice(2));
  const { target, config } = loadDiagnosticProductionConfig(
    loadProductionDiagnosticEnv(process.env, process.cwd()),
  );
  const report = createInitialReport(target);
  const database = new PostgresDatabase(config);

  try {
    await runProductionSchemaDiagnostic(database, target, { report });
  } catch (error) {
    report.errors.push(sanitizeDiagnosticError(error, 'connection'));
  } finally {
    try {
      await database.close();
    } catch (error) {
      report.errors.push(sanitizeDiagnosticError(error, 'connection-close'));
    }
  }

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.errors.length > 0) process.exitCode = 1;
}

const entryPath = process.argv[1];
const isMain =
  entryPath && import.meta.url === pathToFileURL(path.resolve(entryPath)).href;

if (isMain) {
  void main().catch((error: unknown) => {
    const safeError = sanitizeStartupError(error);
    process.stdout.write(
      `${JSON.stringify(
        {
          productionConnection: { targetValidated: false },
          errors: [safeError],
        },
        null,
        2,
      )}\n`,
    );
    process.exitCode = 1;
  });
}
