import { accessSync, constants as fsConstants, statSync } from "node:fs";
import path from "node:path";
import express from "express";
import {
  createRequireAuthMiddleware,
  createRequireAdminMiddleware,
  parseAdminEmails,
} from "./auth/authMiddleware.ts";
import type { AuthRepository } from "./auth/authStore.ts";
import type { ProductionRuntimeConfig } from "./productionConfig.ts";

export const YOUTUBE_COOKIE_DIAGNOSTIC_PATH = "/diagnostics/youtube-cookies";

export interface YoutubeCookieDiagnosticState {
  configured: boolean;
  exists: boolean;
  isFile: boolean;
  readable: boolean;
}

function isAbsolutePath(value: string): boolean {
  return (
    path.isAbsolute(value) ||
    path.win32.isAbsolute(value) ||
    path.posix.isAbsolute(value)
  );
}

export function getYoutubeCookieDiagnosticState(
  getConfiguredPath: () => string | undefined = () =>
    process.env.YOUTUBE_COOKIES_FILE,
): YoutubeCookieDiagnosticState {
  const configuredPath = getConfiguredPath()?.trim() ?? "";
  if (!configuredPath) {
    return { configured: false, exists: false, isFile: false, readable: false };
  }

  const state: YoutubeCookieDiagnosticState = {
    configured: true,
    exists: false,
    isFile: false,
    readable: false,
  };
  if (!isAbsolutePath(configuredPath)) return state;

  try {
    const stats = statSync(configuredPath);
    state.exists = true;
    state.isFile = stats.isFile();
    if (!state.isFile) return state;

    accessSync(configuredPath, fsConstants.R_OK);
    state.readable = true;
  } catch {
    // Filesystem errors are intentionally reduced to boolean states.
  }
  return state;
}

export function createYoutubeCookieDiagnosticRouter(options: {
  getAuthRepository: () => AuthRepository | null;
  runtimeConfig: Pick<
    ProductionRuntimeConfig,
    "isProduction" | "appUrl" | "allowedOrigins"
  >;
  allowedEmails?: ReadonlySet<string>;
  getConfiguredPath?: () => string | undefined;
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

  router.get(
    YOUTUBE_COOKIE_DIAGNOSTIC_PATH,
    requireAuth,
    requireAdmin,
    (_req, res) => {
      res.set("Cache-Control", "no-store");
      res.json(getYoutubeCookieDiagnosticState(options.getConfiguredPath));
    },
  );
  return router;
}
