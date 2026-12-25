import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import {
  createYoutubeCookieDiagnosticRouter,
  getYoutubeCookieDiagnosticState,
  YOUTUBE_COOKIE_DIAGNOSTIC_PATH,
} from "../server/youtubeCookieDiagnostic.ts";
import { parseAdminEmails } from "../server/auth/authMiddleware.ts";
import { InMemoryAuthRepository } from "../server/auth/authStore.ts";
import {
  generateSessionToken,
  hashSessionToken,
} from "../server/auth/crypto.ts";

const DIAGNOSTIC_URL = `/api/admin${YOUTUBE_COOKIE_DIAGNOSTIC_PATH}`;
const ADMIN_EMAIL = "admin@example.com";

async function makeTempDir(t: any): Promise<string> {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "nihongo-cookie-diagnostic-test-"),
  );
  t.after(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
}

async function createClient(repo: InMemoryAuthRepository, email: string) {
  const user = await repo.createUser({
    email,
    displayName: email,
    passwordHash: "test-only-hash",
  });
  const token = generateSessionToken();
  await repo.createSessionAndDevice({
    userId: user.id,
    deviceName: "Diagnostic Test",
    platform: "web-desktop",
    userAgent: null,
    ipAddress: "127.0.0.1",
    tokenHash: hashSessionToken(token),
    expiresAt: new Date(Date.now() + 60_000),
  });
  return { user, token };
}

async function startDiagnosticServer(options: {
  repo?: InMemoryAuthRepository;
  allowedEmails?: ReadonlySet<string>;
  getConfiguredPath?: () => string | undefined;
}) {
  const repo = options.repo ?? new InMemoryAuthRepository();
  const app = express();
  app.use(
    "/api/admin",
    createYoutubeCookieDiagnosticRouter({
      getAuthRepository: () => repo,
      runtimeConfig: {
        isProduction: false,
        appUrl: "http://127.0.0.1",
        allowedOrigins: [],
      },
      allowedEmails: options.allowedEmails ?? new Set([ADMIN_EMAIL]),
      getConfiguredPath: options.getConfiguredPath,
    }),
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    repo,
    close: async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

function authenticatedFetch(baseUrl: string, token: string): Promise<Response> {
  return fetch(`${baseUrl}${DIAGNOSTIC_URL}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

test("admin email parsing normalizes valid entries and fails closed on invalid input", () => {
  assert.deepEqual(
    [
      ...parseAdminEmails(
        " Admin@Example.com, invalid, admin@example.com,Other@Example.com ",
      ),
    ],
    ["admin@example.com", "other@example.com"],
  );
  assert.equal(parseAdminEmails(undefined).size, 0);
  assert.equal(parseAdminEmails("not-an-email").size, 0);
});

test("cookie diagnostic returns only safe boolean states for missing and invalid paths", async (t) => {
  const tempDir = await makeTempDir(t);
  const filePath = path.join(tempDir, "cookies.txt");
  await fs.writeFile(filePath, "test-only-cookie-content", "utf8");

  assert.deepEqual(getYoutubeCookieDiagnosticState(() => undefined), {
    configured: false,
    exists: false,
    isFile: false,
    readable: false,
  });
  assert.deepEqual(getYoutubeCookieDiagnosticState(() => "   "), {
    configured: false,
    exists: false,
    isFile: false,
    readable: false,
  });
  assert.deepEqual(
    getYoutubeCookieDiagnosticState(() => "relative/cookies.txt"),
    { configured: true, exists: false, isFile: false, readable: false },
  );
  assert.deepEqual(
    getYoutubeCookieDiagnosticState(() => path.join(tempDir, "missing.txt")),
    { configured: true, exists: false, isFile: false, readable: false },
  );
  assert.deepEqual(getYoutubeCookieDiagnosticState(() => tempDir), {
    configured: true,
    exists: true,
    isFile: false,
    readable: false,
  });
  assert.deepEqual(getYoutubeCookieDiagnosticState(() => filePath), {
    configured: true,
    exists: true,
    isFile: true,
    readable: true,
  });
});

test("diagnostic endpoint requires authentication and admin authorization before filesystem checks", async (t) => {
  const tempDir = await makeTempDir(t);
  const filePath = path.join(tempDir, "cookies.txt");
  const fileContents = "test-only-cookie-content";
  await fs.writeFile(filePath, fileContents, "utf8");
  let filesystemChecks = 0;
  const server = await startDiagnosticServer({
    allowedEmails: new Set([ADMIN_EMAIL]),
    getConfiguredPath: () => {
      filesystemChecks += 1;
      return filePath;
    },
  });

  try {
    const admin = await createClient(server.repo, ADMIN_EMAIL);
    const regularUser = await createClient(server.repo, "user@example.com");

    const unauthenticated = await fetch(`${server.baseUrl}${DIAGNOSTIC_URL}`);
    assert.equal(unauthenticated.status, 401);

    const forbidden = await authenticatedFetch(
      server.baseUrl,
      regularUser.token,
    );
    assert.equal(forbidden.status, 403);
    assert.deepEqual(await forbidden.json(), {
      error: "Administrator authorization required.",
      code: "ADMIN_REQUIRED",
    });
    assert.equal(filesystemChecks, 0);

    const authorized = await authenticatedFetch(server.baseUrl, admin.token);
    assert.equal(authorized.status, 200);
    assert.equal(authorized.headers.get("cache-control"), "no-store");
    const body = await authorized.json();
    assert.deepEqual(body, {
      configured: true,
      exists: true,
      isFile: true,
      readable: true,
    });
    assert.equal(filesystemChecks, 1);
    assert.ok(!JSON.stringify(body).includes(filePath));
    assert.ok(!JSON.stringify(body).includes(fileContents));
  } finally {
    await server.close();
  }
});

test("an empty admin allowlist denies every authenticated user", async (t) => {
  const server = await startDiagnosticServer({
    allowedEmails: new Set(),
    getConfiguredPath: () => undefined,
  });

  try {
    const admin = await createClient(server.repo, ADMIN_EMAIL);
    const response = await authenticatedFetch(server.baseUrl, admin.token);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), {
      error: "Administrator authorization required.",
      code: "ADMIN_REQUIRED",
    });
  } finally {
    await server.close();
  }
});
