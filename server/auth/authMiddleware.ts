import type express from "express";
import { isOriginAllowed } from "../productionConfig.ts";
import type { ProductionRuntimeConfig } from "../productionConfig.ts";
import { hashSessionToken, normalizeEmail } from "./crypto.ts";
import type {
  AuthRepository,
  AuthSessionSummary,
  PublicAuthUser,
} from "./authStore.ts";

export const SESSION_COOKIE_NAME = "ns_session";

export interface AuthenticatedContext {
  userId: string;
  user: PublicAuthUser;
  session: AuthSessionSummary;
  tokenHash: string;
  authMethod: "cookie" | "bearer";
}

export type AuthenticatedRequest = express.Request & {
  auth?: AuthenticatedContext;
};

export type OptionalWebSocketSession =
  | { status: "guest"; userId: null }
  | { status: "authenticated"; userId: string }
  | { status: "invalid" | "unavailable"; userId: null };

export async function resolveOptionalWebSocketSession(
  rawToken: string | null,
  repository: AuthRepository | null,
): Promise<OptionalWebSocketSession> {
  if (!rawToken) return { status: "guest", userId: null };
  if (!repository) return { status: "unavailable", userId: null };

  try {
    const lookup = await repository.findSessionByTokenHash(
      hashSessionToken(rawToken),
    );
    if (lookup.status !== "valid" || !lookup.user || !lookup.session) {
      return { status: "invalid", userId: null };
    }
    await repository.touchSession(lookup.session.id, lookup.session.deviceId);
    return { status: "authenticated", userId: lookup.user.id };
  } catch {
    return { status: "unavailable", userId: null };
  }
}

export function parseCookieHeader(
  rawCookie: string | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawCookie || typeof rawCookie !== "string") return out;
  for (const part of rawCookie.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function isHttpsRequest(req: express.Request): boolean {
  return req.secure;
}

export function setSessionCookie(
  req: express.Request,
  res: express.Response,
  rawToken: string,
  maxAgeSeconds: number,
  isProduction: boolean,
): void {
  const https = isHttpsRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (https || isProduction) {
    parts.push("Secure", "SameSite=None", "Partitioned");
  } else {
    parts.push("SameSite=Lax");
  }
  res.setHeader("Set-Cookie", parts.join("; "));
}

export function clearSessionCookie(
  req: express.Request,
  res: express.Response,
  isProduction: boolean,
): void {
  const https = isHttpsRequest(req);
  const parts = [`${SESSION_COOKIE_NAME}=`, "Path=/", "HttpOnly", "Max-Age=0"];
  if (https || isProduction) {
    parts.push("Secure", "SameSite=None", "Partitioned");
  } else {
    parts.push("SameSite=Lax");
  }
  res.setHeader("Set-Cookie", parts.join("; "));
}

export function extractSessionCredentials(req: express.Request): {
  rawToken: string | null;
  authMethod: "cookie" | "bearer" | null;
} {
  const authHeader = req.headers.authorization;
  if (
    typeof authHeader === "string" &&
    authHeader.toLowerCase().startsWith("bearer ")
  ) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) {
      return { rawToken: bearer, authMethod: "bearer" };
    }
  }

  const cookies = parseCookieHeader(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  if (cookieToken) {
    return { rawToken: cookieToken, authMethod: "cookie" };
  }

  return { rawToken: null, authMethod: null };
}

export function verifyCookieCsrf(
  req: express.Request,
  runtimeConfig: Pick<
    ProductionRuntimeConfig,
    "isProduction" | "appUrl" | "allowedOrigins"
  >,
): boolean {
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return true;
  }

  // Bearer token requests are immune to browser CSRF
  const authHeader = req.headers.authorization;
  if (
    typeof authHeader === "string" &&
    authHeader.toLowerCase().startsWith("bearer ")
  ) {
    return true;
  }

  const originHeader =
    typeof req.headers.origin === "string" ? req.headers.origin : undefined;
  const hostHeader =
    (typeof req.headers["x-forwarded-host"] === "string"
      ? req.headers["x-forwarded-host"]
      : req.get("host")) || undefined;

  if (
    originHeader &&
    isOriginAllowed(originHeader, hostHeader, runtimeConfig, req.protocol)
  ) {
    return true;
  }

  const customHeader = req.headers["x-requested-with"];
  if (typeof customHeader === "string" && customHeader.trim().length > 0) {
    return true;
  }

  return false;
}

export function createRequireAuthMiddleware(options: {
  getRepository: () => AuthRepository | null;
  runtimeConfig: Pick<
    ProductionRuntimeConfig,
    "isProduction" | "appUrl" | "allowedOrigins"
  >;
}) {
  return async (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    const repo = options.getRepository();
    if (!repo) {
      res.status(503).json({
        error: "Authentication database is not configured.",
        code: "AUTH_STORAGE_UNAVAILABLE",
      });
      return;
    }

    const { rawToken, authMethod } = extractSessionCredentials(req);
    if (!rawToken || !authMethod) {
      res.status(401).json({
        error: "Authentication required. Please sign in to continue.",
        code: "UNAUTHENTICATED",
      });
      return;
    }

    if (
      authMethod === "cookie" &&
      !verifyCookieCsrf(req, options.runtimeConfig)
    ) {
      res.status(403).json({
        error: "Cross-site request rejected.",
        code: "CSRF_REJECTED",
      });
      return;
    }

    try {
      const tokenHash = hashSessionToken(rawToken);
      const lookup = await repo.findSessionByTokenHash(tokenHash);

      if (lookup.status === "expired") {
        clearSessionCookie(req, res, options.runtimeConfig.isProduction);
        res.status(401).json({
          error: "Your session has expired. Please sign in again.",
          code: "SESSION_EXPIRED",
        });
        return;
      }

      if (lookup.status !== "valid" || !lookup.user || !lookup.session) {
        clearSessionCookie(req, res, options.runtimeConfig.isProduction);
        res.status(401).json({
          error: "Your session is no longer valid. Please sign in again.",
          code: "SESSION_INVALID",
        });
        return;
      }

      await repo.touchSession(lookup.session.id, lookup.session.deviceId);
      (req as AuthenticatedRequest).auth = {
        userId: lookup.user.id,
        user: lookup.user,
        session: lookup.session,
        tokenHash,
        authMethod,
      };
      next();
    } catch {
      res.status(500).json({
        error: "Unable to verify session right now.",
        code: "AUTH_CHECK_FAILED",
      });
    }
  };
}

export function parseAdminEmails(raw: string | undefined): ReadonlySet<string> {
  const emails = new Set<string>();
  if (!raw) return emails;

  for (const entry of raw.split(",")) {
    const email = normalizeEmail(entry);
    if (email) emails.add(email);
  }
  return emails;
}

export function createRequireAdminMiddleware(options: {
  allowedEmails: ReadonlySet<string>;
}) {
  return (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ): void => {
    const auth = (req as AuthenticatedRequest).auth;
    if (!auth) {
      res.status(401).json({
        error: "Authentication required. Please sign in to continue.",
        code: "UNAUTHENTICATED",
      });
      return;
    }

    const email = normalizeEmail(auth.user.email);
    if (!email || !options.allowedEmails.has(email)) {
      res.status(403).json({
        error: "Administrator authorization required.",
        code: "ADMIN_REQUIRED",
      });
      return;
    }
    next();
  };
}
