import os from "os";
import path from "path";

export type StorageBackendMode = "ephemeral-temp" | "r2-object-storage";

export interface ProductionRuntimeConfig {
  nodeEnv: "development" | "production" | "test";
  isProduction: boolean;
  port: number;
  appUrl: string | null;
  allowedOrigins: string[];
  mediaTempDir: string;
  mediaTempTtlHours: number;
  trustProxyHops: number;
  storageMode: StorageBackendMode;
}

/**
 * Future Cloud Sync Architecture Seam (Prompt 3 preparation only — not active yet).
 * Ephemeral local temp storage handles active FFmpeg / upload streams in Prompt 3;
 * Cloudflare R2 / PostgreSQL implementations will plug into these interfaces in later phases.
 */
export interface StorageHealthReport {
  mode: StorageBackendMode;
  persistent: boolean;
  writable: boolean;
  mediaDirReady: boolean;
  jobsDirReady: boolean;
  ttlHours: number;
  activeMediaFiles: number;
  pendingUploads: number;
  activeJobs: number;
  lastCleanupAt: string | null;
  lastCleanupRemovedCount: number;
}

const PLACEHOLDER_VALUES = new Set([
  "MY_APP_URL",
  "MY_GEMINI_API_KEY",
  "MY_DATABASE_URL",
  "MY_R2_ACCOUNT_ID",
  "MY_R2_ACCESS_KEY_ID",
  "MY_R2_SECRET_ACCESS_KEY",
  "MY_R2_BUCKET_NAME",
  "CHANGE_ME",
  "https://your-app.example.com",
  "https://your-account-id.r2.cloudflarestorage.com",
]);

function hasNonPlaceholderEnv(raw: string | undefined): boolean {
  const trimmed = (raw || "").trim();
  return Boolean(trimmed) && !PLACEHOLDER_VALUES.has(trimmed);
}

export function normalizeOrigin(
  rawUrl: string | undefined | null,
): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === "null" || PLACEHOLDER_VALUES.has(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function parseAllowedOrigins(
  rawCsv: string | undefined | null,
): string[] {
  if (!rawCsv || typeof rawCsv !== "string") return [];
  const seen = new Set<string>();
  for (const token of rawCsv.split(",")) {
    const normalized = normalizeOrigin(token);
    if (normalized) {
      seen.add(normalized);
    }
  }
  return Array.from(seen);
}

export function parsePort(
  rawPort: string | undefined,
  fallback = 3000,
): number {
  const num = Number(rawPort);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    return fallback;
  }
  return num;
}

export function parseTtlHours(
  rawHours: string | undefined,
  fallback = 24,
): number {
  const num = Number(rawHours);
  if (!Number.isFinite(num) || num < 1 || num > 720) {
    return fallback;
  }
  return Math.round(num);
}

export function loadProductionConfig(
  env: Record<string, string | undefined> = process.env,
): ProductionRuntimeConfig {
  const rawEnv = (env.NODE_ENV || "development").trim().toLowerCase();
  const nodeEnv: ProductionRuntimeConfig["nodeEnv"] =
    rawEnv === "production"
      ? "production"
      : rawEnv === "test"
        ? "test"
        : "development";
  const isProduction = nodeEnv === "production";

  const rawTempDir = (env.MEDIA_TEMP_DIR || "").trim();
  const mediaTempDir = rawTempDir ? path.resolve(rawTempDir) : os.tmpdir();

  const hasR2Creds =
    hasNonPlaceholderEnv(env.R2_ACCESS_KEY_ID) &&
    hasNonPlaceholderEnv(env.R2_SECRET_ACCESS_KEY) &&
    hasNonPlaceholderEnv(env.R2_BUCKET_NAME) &&
    (hasNonPlaceholderEnv(env.R2_ENDPOINT) ||
      hasNonPlaceholderEnv(env.R2_ACCOUNT_ID));

  return {
    nodeEnv,
    isProduction,
    port: parsePort(env.PORT, 3000),
    appUrl: normalizeOrigin(env.APP_URL),
    allowedOrigins: parseAllowedOrigins(env.ALLOWED_ORIGINS),
    mediaTempDir,
    mediaTempTtlHours: parseTtlHours(env.MEDIA_TEMP_TTL_HOURS, 24),
    trustProxyHops: 1,
    storageMode: hasR2Creds ? "r2-object-storage" : "ephemeral-temp",
  };
}

function isLocalDevelopmentOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]"
    );
  } catch {
    return false;
  }
}

export function isOriginAllowed(
  originHeader: string | undefined,
  requestHost: string | undefined,
  config: Pick<
    ProductionRuntimeConfig,
    "isProduction" | "appUrl" | "allowedOrigins"
  >,
  requestProtocol?: string,
): boolean {
  // Same-origin non-fetch requests (curl, server health probes, browser navigation) have no Origin header
  if (!originHeader) {
    return true;
  }

  const normalizedOrigin = normalizeOrigin(originHeader);
  if (!normalizedOrigin) {
    return false;
  }

  if (config.appUrl && normalizedOrigin === config.appUrl) {
    return true;
  }

  if (config.allowedOrigins.includes(normalizedOrigin)) {
    return true;
  }

  if (requestHost) {
    const cleanHost = requestHost.split(",")[0].trim().toLowerCase();
    try {
      const parsedOrigin = new URL(normalizedOrigin);
      const normalizedRequestProtocol = requestProtocol
        ? `${requestProtocol.replace(/:$/, "").toLowerCase()}:`
        : null;
      if (
        cleanHost &&
        parsedOrigin.host.toLowerCase() === cleanHost &&
        normalizedRequestProtocol === parsedOrigin.protocol
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }

  if (!config.isProduction && isLocalDevelopmentOrigin(normalizedOrigin)) {
    return true;
  }

  return false;
}

const INTERNAL_ERROR_PATTERNS: RegExp[] = [
  /\b(ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|ENOSPC|EMFILE|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|28P01|3D000)\b/i,
  /(?:^|\s)\/(?:app|tmp|var|usr|home|Users|etc|opt)\/[^\s'"]+/i,
  /[A-Z]:\\[^\s'"]+/i,
  /\bat\s+[A-Za-z0-9_.$]+\s+\([^)]+:\d+:\d+\)/,
  /node_modules/i,
  /postgres(?:ql)?:\/\/[^\s'"]+/i,
  /(AccessKeyId|SecretAccessKey|password|secret|token)=[^\s&'"]+/i,
];

export function buildSafePublicError(
  err: unknown,
  fallbackMessage: string,
  isProduction: boolean,
): string {
  const raw =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const trimmed = raw.trim();
  if (!trimmed) {
    return fallbackMessage;
  }

  if (!isProduction) {
    return trimmed;
  }

  for (const pattern of INTERNAL_ERROR_PATTERNS) {
    if (pattern.test(trimmed)) {
      return fallbackMessage;
    }
  }

  // Clamp overly verbose or multi-line stack-like error strings in production
  const firstLine = trimmed.split("\n")[0].trim();
  if (!firstLine || firstLine.length > 260) {
    return fallbackMessage;
  }

  return firstLine;
}

export function sanitizeUrlForLogging(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, "http://localhost");
    if (/^\/api\/media\/m_[a-f0-9]{32}$/i.test(parsed.pathname)) {
      parsed.pathname = "/api/media/[REDACTED_MEDIA_KEY]";
    }
    const sensitiveParams = [
      "key",
      "apikey",
      "api_key",
      "token",
      "access_token",
      "secret",
      "password",
      "auth",
    ];
    for (const param of sensitiveParams) {
      if (parsed.searchParams.has(param)) {
        parsed.searchParams.set(param, "[REDACTED]");
      }
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return rawUrl.split("?")[0] || "/";
  }
}

export function formatRequestLogLine(entry: {
  method: string;
  url: string;
  statusCode: number;
  durationMs: number;
  requestId?: string;
}): string {
  const safePath = sanitizeUrlForLogging(entry.url);
  const reqIdPart = entry.requestId ? ` req=${entry.requestId}` : "";
  return `[http] ${entry.method} ${safePath} ${entry.statusCode} ${entry.durationMs.toFixed(1)}ms${reqIdPart}`;
}
