import express from "express";
import { buildSafePublicError } from "../productionConfig.ts";
import type { ProductionRuntimeConfig } from "../productionConfig.ts";
import {
  clearSessionCookie,
  createRequireAuthMiddleware,
  extractSessionCredentials,
  setSessionCookie,
  verifyCookieCsrf,
} from "./authMiddleware.ts";
import type { AuthenticatedRequest } from "./authMiddleware.ts";
import { toPublicAuthUser } from "./authStore.ts";
import type { AuthRepository } from "./authStore.ts";
import {
  detectDevicePlatform,
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  normalizeDeviceName,
  normalizeDisplayName,
  normalizeEmail,
  validatePasswordStrength,
  verifyPassword,
} from "./crypto.ts";
import { getTrustedClientIp, SlidingWindowRateLimiter } from "./rateLimiter.ts";
import {
  logAuthDiagnostic,
  logRegistrationDiagnostic,
} from "./registrationDiagnostics.ts";

export interface AuthRouterOptions {
  getRepository: () => AuthRepository | null;
  runtimeConfig: Pick<
    ProductionRuntimeConfig,
    "isProduction" | "appUrl" | "allowedOrigins"
  >;
  sessionTtlHours?: number;
  shortSessionTtlHours?: number;
}

export function parseSessionTtlHours(
  raw: string | undefined,
  fallback = 168,
): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 1 || num > 720) {
    return fallback;
  }
  return Math.round(num);
}

export function createAuthRouters(options: AuthRouterOptions): {
  authRouter: express.Router;
  cloudRouter: express.Router;
  stopRateLimiters: () => void;
} {
  const defaultTtlHours =
    options.sessionTtlHours ??
    parseSessionTtlHours(process.env.AUTH_SESSION_TTL_HOURS, 168);
  const shortTtlHours = options.shortSessionTtlHours ?? 24;

  const registerLimiter = new SlidingWindowRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxAttempts: 5,
  });
  const loginIpLimiter = new SlidingWindowRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxAttempts: 12,
  });
  const loginEmailLimiter = new SlidingWindowRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxAttempts: 6,
  });
  const passwordLimiter = new SlidingWindowRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxAttempts: 5,
  });

  const requireAuth = createRequireAuthMiddleware({
    getRepository: options.getRepository,
    runtimeConfig: options.runtimeConfig,
  });

  const authRouter = express.Router();
  authRouter.use(express.json({ limit: "32kb" }));

  // Public auth subsystem readiness (no secrets or PII, avoids spurious 401 console errors on guest boot)
  authRouter.get("/status", async (req, res) => {
    const repo = options.getRepository();
    let hasActiveSession = false;
    let sessionExpired = false;

    if (repo) {
      const { rawToken } = extractSessionCredentials(req);
      if (rawToken) {
        const lookup = await repo
          .findSessionByTokenHash(hashSessionToken(rawToken))
          .catch(() => null);
        if (lookup?.status === "valid") {
          hasActiveSession = true;
        } else if (lookup?.status === "expired") {
          sessionExpired = true;
          clearSessionCookie(req, res, options.runtimeConfig.isProduction);
        }
      }
    }

    res.json({
      authReady: Boolean(repo),
      storageBackend: repo?.backendName ?? null,
      sessionTtlHours: defaultTtlHours,
      shortSessionTtlHours: shortTtlHours,
      hasActiveSession,
      sessionExpired,
    });
  });

  // Register a new user account + start authenticated session
  authRouter.post("/register", async (req, res) => {
    const repo = options.getRepository();
    if (!repo) {
      res.status(503).json({
        error:
          "Cloud account registration requires a configured PostgreSQL database.",
        code: "AUTH_STORAGE_UNAVAILABLE",
      });
      return;
    }

    if (!verifyCookieCsrf(req, options.runtimeConfig)) {
      res
        .status(403)
        .json({ error: "Cross-site registration request rejected." });
      return;
    }

    const clientIp = getTrustedClientIp(req);
    const rate = registerLimiter.consume(`reg:${clientIp}`);
    if (!rate.allowed) {
      res.setHeader("Retry-After", String(rate.retryAfterSeconds));
      res.status(429).json({
        error: `Too many registration attempts. Please try again in ${rate.retryAfterSeconds} seconds.`,
      });
      return;
    }

    const email = normalizeEmail(req.body?.email);
    if (!email) {
      res.status(400).json({ error: "Please enter a valid email address." });
      return;
    }

    const pwCheck = validatePasswordStrength(req.body?.password);
    if (!pwCheck.ok) {
      res.status(400).json({ error: pwCheck.error });
      return;
    }

    const nameCheck = normalizeDisplayName(req.body?.displayName, email);
    if (!nameCheck.ok) {
      res.status(400).json({ error: nameCheck.error });
      return;
    }

    try {
      const existing = await repo.findUserByEmail(email);
      if (existing) {
        // Keep status and response identical to a newly accepted registration.
        res.status(202).json({ message: "If this address can be registered, the request has been processed. Try signing in." });
        return;
      }

      const passwordHash = await hashPassword(pwCheck.password);
      await repo.createUser({
        email,
        displayName: nameCheck.displayName,
        passwordHash,
      });
      res.status(202).json({ message: "If this address can be registered, the request has been processed. Try signing in." });
    } catch (err) {
      logRegistrationDiagnostic(req, err, options.runtimeConfig.isProduction);
      const errObj = err as { code?: string };
      if (errObj?.code === "23505") {
        res.status(202).json({ message: "If this address can be registered, the request has been processed. Try signing in." });
        return;
      }
      res.status(500).json({
        error: options.runtimeConfig.isProduction
          ? "Unable to create your account right now. Please try again."
          : buildSafePublicError(
              err,
              "Unable to create your account right now. Please try again.",
              false,
            ),
      });
    }
  });

  // Login with email + password
  authRouter.post("/login", async (req, res) => {
    const repo = options.getRepository();
    if (!repo) {
      res.status(503).json({
        error: "Account sign-in requires a configured PostgreSQL database.",
        code: "AUTH_STORAGE_UNAVAILABLE",
      });
      return;
    }

    if (!verifyCookieCsrf(req, options.runtimeConfig)) {
      res.status(403).json({ error: "Cross-site sign-in request rejected." });
      return;
    }

    const clientIp = getTrustedClientIp(req);
    // Consume synchronously before any asynchronous account lookup or password
    // verification so concurrent requests cannot all pass a check first.
    const ipDecision = loginIpLimiter.consume(`ip:${clientIp}`);
    if (!ipDecision.allowed) {
      res.setHeader("Retry-After", String(ipDecision.retryAfterSeconds));
      res.status(429).json({
        error: `Too many sign-in attempts. Please wait ${ipDecision.retryAfterSeconds} seconds before trying again.`,
      });
      return;
    }

    const email = normalizeEmail(req.body?.email);
    const password =
      typeof req.body?.password === "string" ? req.body.password : "";
    if (!email || !password || password.length > 128) {
      res.status(400).json({ error: "Valid email and password are required." });
      return;
    }

    const emailDecision = loginEmailLimiter.consume(`email:${email}`);
    if (!emailDecision.allowed) {
      res.setHeader("Retry-After", String(emailDecision.retryAfterSeconds));
      res.status(429).json({
        error: `Too many failed attempts for this account. Please wait ${emailDecision.retryAfterSeconds} seconds.`,
      });
      return;
    }

    try {
      const user = await repo.findUserByEmail(email);
      const valid = await verifyPassword(password, user?.passwordHash);

      if (!user || !valid || user.status !== "active") {
        res.status(401).json({
          error: "Invalid email or password.",
          code: "INVALID_CREDENTIALS",
        });
        return;
      }

      // Reset per-account failure count on verified login
      loginEmailLimiter.reset(`email:${email}`);

      const rememberDevice = req.body?.rememberMe !== false;
      const ttlHours = rememberDevice ? defaultTtlHours : shortTtlHours;
      const ttlSeconds = ttlHours * 3600;
      const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

      const rawToken = generateSessionToken();
      const tokenHash = hashSessionToken(rawToken);
      const userAgent =
        typeof req.headers["user-agent"] === "string"
          ? req.headers["user-agent"].slice(0, 300)
          : null;

      const session = await repo.createSessionAndDevice({
        userId: user.id,
        deviceName: normalizeDeviceName(
          req.body?.deviceName,
          userAgent || undefined,
        ),
        platform: detectDevicePlatform(
          req.body?.platform,
          userAgent || undefined,
        ),
        userAgent,
        ipAddress: clientIp,
        tokenHash,
        expiresAt,
      });

      setSessionCookie(
        req,
        res,
        rawToken,
        ttlSeconds,
        options.runtimeConfig.isProduction,
      );
      res.json({
        user: toPublicAuthUser(user),
        session,
        accessToken: rawToken,
        storageBackend: repo.backendName,
      });
    } catch (err) {
      logAuthDiagnostic(req, err, options.runtimeConfig.isProduction, "login");
      res.status(500).json({
        error: options.runtimeConfig.isProduction
          ? "Unable to complete sign-in right now."
          : buildSafePublicError(
              err,
              "Unable to complete sign-in right now.",
              false,
            ),
      });
    }
  });

  // Logout current session
  authRouter.post("/logout", async (req, res) => {
    const repo = options.getRepository();
    const { rawToken, authMethod } = extractSessionCredentials(req);
    if (
      authMethod === "cookie" &&
      !verifyCookieCsrf(req, options.runtimeConfig)
    ) {
      res.status(403).json({ error: "Cross-site logout request rejected." });
      return;
    }

    if (repo && rawToken) {
      await repo
        .revokeSessionByTokenHash(hashSessionToken(rawToken))
        .catch(() => {});
    }
    clearSessionCookie(req, res, options.runtimeConfig.isProduction);
    res.json({ ok: true });
  });

  // Current authenticated user & session metadata (protected)
  authRouter.get("/me", requireAuth, (req, res) => {
    const auth = (req as AuthenticatedRequest).auth!;
    const repo = options.getRepository()!;
    res.json({
      user: auth.user,
      session: auth.session,
      storageBackend: repo.backendName,
    });
  });

  // Update authenticated user's profile display name (protected)
  authRouter.patch("/profile", requireAuth, async (req, res) => {
    const auth = (req as AuthenticatedRequest).auth!;
    const repo = options.getRepository()!;
    const nameCheck = normalizeDisplayName(req.body?.displayName);
    if (!nameCheck.ok) {
      res.status(400).json({ error: nameCheck.error });
      return;
    }

    const updated = await repo.updateDisplayName(
      auth.userId,
      nameCheck.displayName,
    );
    if (!updated) {
      res.status(404).json({ error: "Account not found." });
      return;
    }
    res.json({ user: updated });
  });

  // Change authenticated user's password (protected + rate limited)
  authRouter.post("/password", requireAuth, async (req, res) => {
    const auth = (req as AuthenticatedRequest).auth!;
    const repo = options.getRepository()!;

    const rate = passwordLimiter.consume(`pw:${auth.userId}`);
    if (!rate.allowed) {
      res.setHeader("Retry-After", String(rate.retryAfterSeconds));
      res.status(429).json({
        error: `Too many password change attempts. Please wait ${rate.retryAfterSeconds} seconds.`,
      });
      return;
    }

    const currentPassword =
      typeof req.body?.currentPassword === "string"
        ? req.body.currentPassword
        : "";
    if (!currentPassword || currentPassword.length > 128) {
      res.status(400).json({ error: "Current password is required." });
      return;
    }

    const pwCheck = validatePasswordStrength(req.body?.newPassword);
    if (!pwCheck.ok) {
      res.status(400).json({ error: pwCheck.error });
      return;
    }

    const fullUser = await repo.findUserById(auth.userId);
    if (
      !fullUser ||
      !(await verifyPassword(currentPassword, fullUser.passwordHash))
    ) {
      res.status(401).json({ error: "Current password is incorrect." });
      return;
    }

    const newHash = await hashPassword(pwCheck.password);
    const revokeOthers = req.body?.revokeOtherSessions !== false;
    await repo.updatePasswordHash(
      auth.userId,
      newHash,
      revokeOthers ? auth.session.id : undefined,
    );
    res.json({ ok: true, otherSessionsRevoked: revokeOthers });
  });

  // List active sessions/devices belonging strictly to req.auth.userId (protected)
  authRouter.get("/sessions", requireAuth, async (req, res) => {
    const auth = (req as AuthenticatedRequest).auth!;
    const repo = options.getRepository()!;
    const sessions = await repo.listUserSessions(auth.userId);
    res.json({
      currentSessionId: auth.session.id,
      sessions,
    });
  });

  // Revoke a specific session ONLY if owned by req.auth.userId (protected)
  authRouter.delete("/sessions/:sessionId", requireAuth, async (req, res) => {
    const auth = (req as AuthenticatedRequest).auth!;
    const repo = options.getRepository()!;
    const sessionId = String(req.params.sessionId || "").trim();
    if (!sessionId || sessionId.length > 120) {
      res.status(400).json({ error: "Invalid session ID." });
      return;
    }

    const outcome = await repo.revokeSessionById(sessionId, auth.userId);
    if (outcome === "forbidden") {
      res
        .status(403)
        .json({ error: "You do not have permission to revoke that session." });
      return;
    }
    if (outcome === "not_found") {
      res.status(404).json({ error: "Session not found." });
      return;
    }

    if (sessionId === auth.session.id) {
      clearSessionCookie(req, res, options.runtimeConfig.isProduction);
    }

    res.json({
      ok: true,
      revokedCurrentSession: sessionId === auth.session.id,
    });
  });

  // Protected user-scoped private cloud data summary (Prompt 5 verification + Prompt 6 seam)
  const cloudRouter = express.Router();
  cloudRouter.get("/overview", requireAuth, async (req, res) => {
    const auth = (req as AuthenticatedRequest).auth!;
    const repo = options.getRepository()!;
    const overview = await repo.getUserCloudOverview(auth.userId);
    res.json(overview);
  });

  return {
    authRouter,
    cloudRouter,
    stopRateLimiters: () => {
      registerLimiter.stop();
      loginIpLimiter.stop();
      loginEmailLimiter.stop();
      passwordLimiter.stop();
    },
  };
}
