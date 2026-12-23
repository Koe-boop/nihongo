import express from 'express';
import {
  createRequireAuthMiddleware,
  createRequireAdminMiddleware,
  parseAdminEmails,
} from '../auth/authMiddleware.ts';
import type { AuthRepository } from '../auth/authStore.ts';
import type { ProductionRuntimeConfig } from '../productionConfig.ts';
import type { PostgresDatabase } from './postgres.ts';
import {
  loadDiagnosticProductionConfig,
  runProductionSchemaDiagnostic,
  sanitizeDiagnosticError,
} from './schemaDiagnostic.ts';

export const POSTGRES_SCHEMA_DIAGNOSTIC_PATH = '/diagnostics/postgres-schema';
export const POSTGRES_SCHEMA_DIAGNOSTIC_TIMEOUT_MS = 10_000;
const DIAGNOSTIC_TIMEOUT_CODE = 'DIAGNOSTIC_TIMEOUT';

export function createPostgresSchemaDiagnosticRouter(options: {
  getAuthRepository: () => AuthRepository | null;
  runtimeConfig: Pick<
    ProductionRuntimeConfig,
    'isProduction' | 'appUrl' | 'allowedOrigins'
  >;
  getDatabase: () => PostgresDatabase;
  allowedEmails?: ReadonlySet<string>;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}): express.Router {
  const router = express.Router();
  const requireAuth = createRequireAuthMiddleware({
    getRepository: options.getAuthRepository,
    runtimeConfig: options.runtimeConfig,
  });
  const requireAdmin = createRequireAdminMiddleware({
    allowedEmails:
      options.allowedEmails ?? parseAdminEmails(process.env.ADMIN_EMAILS),
  });
  const timeoutMs =
    options.timeoutMs ?? POSTGRES_SCHEMA_DIAGNOSTIC_TIMEOUT_MS;

  router.post(
    POSTGRES_SCHEMA_DIAGNOSTIC_PATH,
    (_req, res, next) => {
      res.set('Cache-Control', 'no-store');
      next();
    },
    requireAuth,
    requireAdmin,
    async (_req, res) => {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;

      try {
        const { target } = loadDiagnosticProductionConfig(
          options.env ?? process.env,
        );
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            const error = Object.assign(
              new Error('Database diagnostic timed out.'),
              { code: DIAGNOSTIC_TIMEOUT_CODE },
            );
            controller.abort(error);
            reject(error);
          }, timeoutMs);
        });
        const report = await Promise.race([
          runProductionSchemaDiagnostic(options.getDatabase(), target, {
            signal: controller.signal,
          }),
          timeout,
        ]);
        res.status(200).json(report);
      } catch (error) {
        if (timedOut) {
          res.status(504).json({
            error: 'Database diagnostic timed out.',
            code: DIAGNOSTIC_TIMEOUT_CODE,
          });
          return;
        }
        res.status(500).json({
          errors: [sanitizeDiagnosticError(error, 'endpoint')],
        });
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  );

  return router;
}
