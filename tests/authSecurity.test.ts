import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import express from "express";
import { createAuthRouters } from "../server/auth/authRoutes.ts";
import {
  isHttpsRequest,
  resolveOptionalWebSocketSession,
} from "../server/auth/authMiddleware.ts";
import { InMemoryAuthRepository } from "../server/auth/authStore.ts";
import {
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  normalizeEmail,
  validatePasswordStrength,
  verifyPassword,
} from "../server/auth/crypto.ts";
import {
  createIpRateLimitMiddleware,
  SlidingWindowRateLimiter,
} from "../server/auth/rateLimiter.ts";
import {
  EXPECTED_CLOUD_SCHEMA_TABLES,
  loadMigrationFiles,
} from "../server/db/migrations.ts";
import {
  createPublicApiProtection,
  createWebSocketMessageRateGuard,
} from "../server/publicApiProtection.ts";

async function startTestAuthServer(options?: {
  repo?: InMemoryAuthRepository | null;
  isProduction?: boolean;
}) {
  const repo =
    options && "repo" in options
      ? (options.repo ?? null)
      : new InMemoryAuthRepository();
  const isProduction = options?.isProduction ?? false;
  const app = express();
  const { authRouter, cloudRouter, stopRateLimiters } = createAuthRouters({
    getRepository: () => repo,
    runtimeConfig: {
      isProduction,
      appUrl: "http://127.0.0.1",
      allowedOrigins: [],
    },
  });
  app.use("/api/auth", authRouter);
  app.use("/api/cloud", cloudRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    repo,
    close: async () => {
      stopRateLimiters();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

test("Password hashing uses unique salts and verifies strictly without plaintext storage", async () => {
  const hash1 = await hashPassword("NihongoStudy2026!");
  const hash2 = await hashPassword("NihongoStudy2026!");
  assert.notEqual(hash1, hash2);
  assert.ok(hash1.startsWith("scrypt$"));
  assert.ok(!hash1.includes("NihongoStudy2026!"));

  assert.equal(await verifyPassword("NihongoStudy2026!", hash1), true);
  assert.equal(await verifyPassword("WrongPassword2026!", hash1), false);
  assert.equal(await verifyPassword("AnyPassword1!", null), false);

  assert.equal(normalizeEmail("  Learner@Example.COM "), "learner@example.com");
  assert.equal(normalizeEmail("not-an-email"), null);

  assert.equal(validatePasswordStrength("short1").ok, false);
  assert.equal(validatePasswordStrength("password").ok, false);
  assert.equal(validatePasswordStrength("12345678").ok, false);
  assert.equal(validatePasswordStrength("ValidPass1").ok, true);
});

test("Migration 002 defines auth_sessions and user_profiles password columns", async () => {
  const migrations = await loadMigrationFiles();
  const m2 = migrations.find((m) => m.version === 2);
  assert.ok(m2, "Expected migration 002_auth_and_sessions.sql");
  assert.match(m2.sql, /CREATE TABLE IF NOT EXISTS public\.auth_sessions/i);
  assert.match(m2.sql, /password_hash TEXT/i);
  assert.match(m2.sql, /token_hash TEXT NOT NULL UNIQUE/i);
  assert.ok(EXPECTED_CLOUD_SCHEMA_TABLES.includes("auth_sessions"));
});

test("SlidingWindowRateLimiter enforces attempt limits and supports key reset", () => {
  const limiter = new SlidingWindowRateLimiter({
    windowMs: 60_000,
    maxAttempts: 3,
  });
  try {
    const t0 = 1_000_000;
    assert.equal(limiter.consume("ip:1", t0).allowed, true);
    assert.equal(limiter.consume("ip:1", t0 + 10).allowed, true);
    assert.equal(limiter.consume("ip:1", t0 + 20).allowed, true);
    const blocked = limiter.consume("ip:1", t0 + 30);
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSeconds >= 1);

    limiter.reset("ip:1");
    assert.equal(limiter.check("ip:1", t0 + 40).allowed, true);
  } finally {
    limiter.stop();
  }
});

test("SlidingWindowRateLimiter atomically caps concurrent consumes and expires old entries", async () => {
  const limiter = new SlidingWindowRateLimiter({
    windowMs: 100,
    maxAttempts: 7,
    maxKeys: 1,
  });
  try {
    const decisions = await Promise.all(
      Array.from({ length: 50 }, () => Promise.resolve(limiter.consume("same-key", 1_000))),
    );
    assert.equal(decisions.filter((decision) => decision.allowed).length, 7);
    assert.equal(limiter.consume("new-key", 1_001).allowed, false);

    limiter.pruneExpired(1_101);
    assert.equal(limiter.consume("new-key", 1_101).allowed, true);
  } finally {
    limiter.stop();
  }
});

test("IP rate limiting ignores spoofed X-Forwarded-For when Express proxy trust is disabled", async () => {
  const app = express();
  app.set("trust proxy", false);
  const limiter = new SlidingWindowRateLimiter({
    windowMs: 60_000,
    maxAttempts: 2,
  });
  app.get(
    "/limited",
    createIpRateLimitMiddleware(limiter, "test", "Too many requests."),
    (_req, res) => res.status(200).end(),
  );
  app.get("/secure-check", (req, res) =>
    res.json({ secure: isHttpsRequest(req) }),
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  try {
    const first = await fetch(`http://127.0.0.1:${port}/limited`, {
      headers: { "X-Forwarded-For": "198.51.100.10" },
    });
    const second = await fetch(`http://127.0.0.1:${port}/limited`, {
      headers: { "X-Forwarded-For": "203.0.113.20" },
    });
    const third = await fetch(`http://127.0.0.1:${port}/limited`, {
      headers: { "X-Forwarded-For": "192.0.2.30" },
    });

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(third.status, 429);
    assert.ok(third.headers.get("retry-after"));
    assert.deepEqual(await third.json(), {
      error: "Too many requests.",
      code: "RATE_LIMITED",
    });
    const spoofedProtocol = await fetch(
      `http://127.0.0.1:${port}/secure-check`,
      { headers: { "X-Forwarded-Proto": "https" } },
    );
    assert.deepEqual(await spoofedProtocol.json(), { secure: false });
  } finally {
    limiter.stop();
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

test("Public AI and media endpoints are IP-limited while sync stays separately protected", async () => {
  const protection = createPublicApiProtection({
    ai: { windowMs: 60_000, maxAttempts: 1 },
    uploads: { windowMs: 60_000, maxAttempts: 1 },
  });
  const app = express();
  app.set("trust proxy", false);
  app.use("/api", protection.middleware);
  app.post("/api/kaiwa/chat", (_req, res) => res.status(200).end());
  app.post("/api/media/upload-init", (_req, res) => res.status(200).end());
  app.post("/api/sync/push", (_req, res) => res.status(200).end());

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

  try {
    const aiFirst = await fetch(`${baseUrl}/api/kaiwa/chat`, {
      method: "POST",
      headers: { "X-Forwarded-For": "198.51.100.10" },
    });
    const aiSpoofedRetry = await fetch(`${baseUrl}/api/kaiwa/chat`, {
      method: "POST",
      headers: { "X-Forwarded-For": "203.0.113.20" },
    });
    const uploadFirst = await fetch(`${baseUrl}/api/media/upload-init`, {
      method: "POST",
    });
    const uploadRetry = await fetch(`${baseUrl}/api/media/upload-init`, {
      method: "POST",
    });
    const syncRequest = await fetch(`${baseUrl}/api/sync/push`, {
      method: "POST",
    });

    assert.equal(aiFirst.status, 200);
    assert.equal(aiSpoofedRetry.status, 429);
    assert.equal(uploadFirst.status, 200);
    assert.equal(uploadRetry.status, 429);
    assert.equal(syncRequest.status, 200);
    assert.ok(aiSpoofedRetry.headers.get("retry-after"));
  } finally {
    protection.stop();
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

test("Optional WebSocket authentication allows guests and rejects invalid, expired, and revoked sessions", async () => {
  const repo = new InMemoryAuthRepository();
  const user = await repo.createUser({
    email: "websocket-security@example.com",
    displayName: "WebSocket Test",
    passwordHash: "test-only-hash",
  });

  const validToken = generateSessionToken();
  await repo.createSessionAndDevice({
    userId: user.id,
    deviceName: "Test Browser",
    platform: "web-desktop",
    userAgent: null,
    ipAddress: "127.0.0.1",
    tokenHash: hashSessionToken(validToken),
    expiresAt: new Date(Date.now() + 60_000),
  });

  const expiredToken = generateSessionToken();
  await repo.createSessionAndDevice({
    userId: user.id,
    deviceName: "Expired Browser",
    platform: "web-desktop",
    userAgent: null,
    ipAddress: "127.0.0.1",
    tokenHash: hashSessionToken(expiredToken),
    expiresAt: new Date(Date.now() - 60_000),
  });

  const revokedToken = generateSessionToken();
  await repo.createSessionAndDevice({
    userId: user.id,
    deviceName: "Revoked Browser",
    platform: "web-desktop",
    userAgent: null,
    ipAddress: "127.0.0.1",
    tokenHash: hashSessionToken(revokedToken),
    expiresAt: new Date(Date.now() + 60_000),
  });
  await repo.revokeSessionByTokenHash(hashSessionToken(revokedToken));

  assert.deepEqual(await resolveOptionalWebSocketSession(null, repo), {
    status: "guest",
    userId: null,
  });
  assert.deepEqual(await resolveOptionalWebSocketSession(validToken, repo), {
    status: "authenticated",
    userId: user.id,
  });
  assert.deepEqual(
    await resolveOptionalWebSocketSession("unknown-token", repo),
    {
      status: "invalid",
      userId: null,
    },
  );
  assert.deepEqual(await resolveOptionalWebSocketSession(expiredToken, repo), {
    status: "invalid",
    userId: null,
  });
  assert.deepEqual(await resolveOptionalWebSocketSession(revokedToken, repo), {
    status: "invalid",
    userId: null,
  });
});

test("WebSocket message guard permits Kaiwa audio cadence and rejects bursts", () => {
  const allowCadence = createWebSocketMessageRateGuard(20, 1000);
  for (let frame = 0; frame < 40; frame++) {
    assert.equal(allowCadence(frame * 250), true);
  }

  const rejectBurst = createWebSocketMessageRateGuard(20, 1000);
  for (let message = 0; message < 20; message++) {
    assert.equal(rejectBurst(1000), true);
  }
  assert.equal(rejectBurst(1999), false);
  assert.equal(rejectBurst(2001), true);
});

test("Auth API supports registration, login, incorrect password, cookie persistence, protected routes, cross-user isolation, session expiration, and logout", async () => {
  const srv = await startTestAuthServer();
  try {
    // 1. Unauthenticated access to protected routes must fail with 401
    const unauthMe = await fetch(`${srv.baseUrl}/api/auth/me`);
    assert.equal(unauthMe.status, 401);
    const unauthOverview = await fetch(`${srv.baseUrl}/api/cloud/overview`);
    assert.equal(unauthOverview.status, 401);

    // 2. Register User A
    const regA = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "NihongoStudio",
      },
      body: JSON.stringify({
        displayName: "Akira",
        email: "akira@example.com",
        password: "StudyJapanese1!",
        deviceName: "Test Laptop",
      }),
    });
    assert.equal(regA.status, 202);
    const regAData = (await regA.json()) as { message: string };
    assert.match(regAData.message, /If this address can be registered/i);

    const loginA = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "NihongoStudio" },
      body: JSON.stringify({ email: "akira@example.com", password: "StudyJapanese1!", deviceName: "Test Laptop" }),
    });
    assert.equal(loginA.status, 200);
    const setCookieA = loginA.headers.get("set-cookie") || "";
    assert.match(setCookieA, /ns_session=/);
    assert.match(setCookieA, /HttpOnly/i);
    const cookieHeaderA = setCookieA.split(";")[0];
    const loginAData = (await loginA.json()) as {
      user: {
        id: string;
        email: string;
        displayName: string;
        passwordHash?: unknown;
      };
      session: { id: string; deviceName: string };
      accessToken: string;
    };
    assert.equal(loginAData.user.email, "akira@example.com");
    assert.equal(loginAData.user.passwordHash, undefined);
    assert.equal(loginAData.session.deviceName, "Test Laptop");

    // Duplicate email has the same generic response to avoid account enumeration.
    const dupReg = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "NihongoStudio",
      },
      body: JSON.stringify({
        displayName: "Akira 2",
        email: "AKIRA@example.com",
        password: "StudyJapanese1!",
      }),
    });
    assert.equal(dupReg.status, 202);
    assert.deepEqual(await dupReg.json(), regAData);

    // 3. Session persistence via HttpOnly cookie
    const meWithCookie = await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { Cookie: cookieHeaderA },
    });
    assert.equal(meWithCookie.status, 200);
    const meData = (await meWithCookie.json()) as {
      user: { id: string; email: string };
    };
    assert.equal(meData.user.id, loginAData.user.id);

    // Protected cloud overview scoped to User A
    const overviewA = await fetch(`${srv.baseUrl}/api/cloud/overview`, {
      headers: { Cookie: cookieHeaderA },
    });
    assert.equal(overviewA.status, 200);
    const overviewData = (await overviewA.json()) as {
      userId: string;
      counts: { activeSessions: number };
    };
    assert.equal(overviewData.userId, loginAData.user.id);
    assert.equal(overviewData.counts.activeSessions, 1);

    // Cookie-authenticated mutation without Origin or X-Requested-With is blocked by CSRF check (403)
    const csrfBlocked = await fetch(`${srv.baseUrl}/api/auth/profile`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookieHeaderA,
      },
      body: JSON.stringify({ displayName: "CsrfAttempt" }),
    });
    assert.equal(csrfBlocked.status, 403);

    // Profile update succeeds with X-Requested-With header
    const profilePatch = await fetch(`${srv.baseUrl}/api/auth/profile`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookieHeaderA,
        "X-Requested-With": "NihongoStudio",
      },
      body: JSON.stringify({ displayName: "Akira Updated" }),
    });
    assert.equal(profilePatch.status, 200);

    // 4. Register User B and verify User A cannot access or revoke User B's session
    const regB = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "NihongoStudio",
      },
      body: JSON.stringify({
        displayName: "Mina",
        email: "mina@example.com",
        password: "AnotherPassword2!",
        deviceName: "Android Phone",
      }),
    });
    assert.equal(regB.status, 202);
    const loginAccountB = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "NihongoStudio" },
      body: JSON.stringify({ email: "mina@example.com", password: "AnotherPassword2!", deviceName: "Android Phone" }),
    });
    assert.equal(loginAccountB.status, 200);
    const loginBData = (await loginAccountB.json()) as { session: { id: string } };

    const crossRevoke = await fetch(
      `${srv.baseUrl}/api/auth/sessions/${encodeURIComponent(loginBData.session.id)}`,
      {
        method: "DELETE",
        headers: {
          Cookie: cookieHeaderA,
          "X-Requested-With": "NihongoStudio",
        },
      },
    );
    assert.equal(crossRevoke.status, 403);

    // User A's session list only includes User A's sessions
    const listA = await fetch(`${srv.baseUrl}/api/auth/sessions`, {
      headers: { Cookie: cookieHeaderA },
    });
    const listAData = (await listA.json()) as {
      sessions: Array<{ id: string }>;
    };
    assert.equal(listAData.sessions.length, 1);
    assert.equal(listAData.sessions[0].id, loginAData.session.id);

    // 5. Incorrect password login returns 401 and rate limiter triggers 429 after repeated failures
    for (let i = 0; i < 6; i++) {
      const badLogin = await fetch(`${srv.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "NihongoStudio",
        },
        body: JSON.stringify({
          email: "akira@example.com",
          password: "WrongPassword999!",
        }),
      });
      assert.equal(badLogin.status, 401);
      const errBody = (await badLogin.json()) as { error: string };
      assert.equal(errBody.error, "Invalid email or password.");
    }

    const rateLimitedLogin = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "NihongoStudio",
      },
      body: JSON.stringify({
        email: "akira@example.com",
        password: "WrongPassword999!",
      }),
    });
    assert.equal(rateLimitedLogin.status, 429);
    assert.ok(rateLimitedLogin.headers.get("retry-after"));

    // 6. Logout revokes session & clears cookie
    const logoutRes = await fetch(`${srv.baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: {
        Cookie: cookieHeaderA,
        "X-Requested-With": "NihongoStudio",
      },
    });
    assert.equal(logoutRes.status, 200);
    assert.match(logoutRes.headers.get("set-cookie") || "", /Max-Age=0/i);

    const afterLogoutMe = await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { Cookie: cookieHeaderA },
    });
    assert.equal(afterLogoutMe.status, 401);

    // 7. Session expiration enforcement (expired session returns 401 SESSION_EXPIRED)
    const expiredToken = "ns_sess_expired_test_token";
    await srv.repo!.createSessionAndDevice({
      userId: loginAData.user.id,
      deviceName: "Expired Device",
      platform: "web-android",
      userAgent: null,
      ipAddress: "127.0.0.1",
      tokenHash: hashSessionToken(expiredToken),
      expiresAt: new Date(Date.now() - 10_000),
    });

    const expiredMe = await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${expiredToken}` },
    });
    assert.equal(expiredMe.status, 401);
    const expiredBody = (await expiredMe.json()) as { code?: string };
    assert.equal(expiredBody.code, "SESSION_EXPIRED");

    // 8. Valid login with User B works cleanly
    const loginB = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "NihongoStudio",
      },
      body: JSON.stringify({
        email: "mina@example.com",
        password: "AnotherPassword2!",
        deviceName: "Pixel 8 Chrome",
      }),
    });
    assert.equal(loginB.status, 200);
  } finally {
    await srv.close();
  }
});

test("Production auth routes fail closed with 503 when PostgreSQL repository is unavailable", async () => {
  const srv = await startTestAuthServer({ repo: null, isProduction: true });
  try {
    const statusRes = await fetch(`${srv.baseUrl}/api/auth/status`);
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as { authReady: boolean };
    assert.equal(statusBody.authReady, false);

    const regRes = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "NihongoStudio",
      },
      body: JSON.stringify({
        displayName: "ProdTest",
        email: "prod@example.com",
        password: "ProdPassword1!",
      }),
    });
    assert.equal(regRes.status, 503);
  } finally {
    await srv.close();
  }
});
