import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import express from "express";
import { createAuthRouters } from "../server/auth/authRoutes.ts";
import { InMemoryAuthRepository } from "../server/auth/authStore.ts";
import { createRegistrationDiagnosticEntry } from "../server/auth/registrationDiagnostics.ts";

const LOG_PREFIX = "[auth-registration] ";
const REGISTER_BODY = {
  displayName: "Diagnostic User",
  email: "diagnostic@example.com",
  password: "ValidPass1!",
};

function setDeploymentEnv(t: any, value: string | undefined): void {
  const previous = process.env.DEPLOYMENT_ENV;
  if (value === undefined) delete process.env.DEPLOYMENT_ENV;
  else process.env.DEPLOYMENT_ENV = value;
  t.after(() => {
    if (previous === undefined) delete process.env.DEPLOYMENT_ENV;
    else process.env.DEPLOYMENT_ENV = previous;
  });
}

function captureErrorLogs(t: any): string[] {
  const original = console.error;
  const logs: string[] = [];
  console.error = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = original;
  });
  return logs;
}

function parseLog(entry: string): Record<string, unknown> {
  assert.ok(entry.startsWith(LOG_PREFIX), `unexpected log prefix: ${entry}`);
  return JSON.parse(entry.slice(LOG_PREFIX.length));
}

async function startRegistrationServer(
  t: any,
  error: Error & { code?: string },
  isProduction: boolean,
): Promise<string> {
  const repo = new InMemoryAuthRepository();
  repo.findUserByEmail = async () => {
    throw error;
  };
  const app = express();
  const { authRouter, stopRateLimiters } = createAuthRouters({
    getRepository: () => repo,
    runtimeConfig: {
      isProduction,
      appUrl: "http://127.0.0.1",
      allowedOrigins: [],
    },
  });
  app.use((req, _res, next) => {
    (req as express.Request & { requestId: string }).requestId = "req_test_1";
    next();
  });
  app.use("/api/auth", authRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  t.after(async () => {
    stopRateLimiters();
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });
  return `http://127.0.0.1:${port}`;
}

async function postRegistration(baseUrl: string): Promise<Response> {
  return fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "NihongoStudio",
    },
    body: JSON.stringify(REGISTER_BODY),
  });
}

test("registration diagnostic entries redact PII, credentials, SQL parameters, paths, and certificates", () => {
  const error = new Error(
    'relation "user_profiles" does not exist\n' +
      "DETAIL: Key (email)=(private@example.com) already exists.\n" +
      "password=super-secret-value\n" +
      "DATABASE_URL=postgresql://user:pass@example.com/database\n" +
      "-----BEGIN CERTIFICATE-----\nprivate-certificate-material\n-----END CERTIFICATE-----",
  ) as Error & { code?: string };
  error.name = "PostgresError";
  error.code = "42P01";
  error.stack = [
    "PostgresError: relation \"user_profiles\" does not exist",
    "    at PostgresAuthRepository.findUserByEmail (C:\\Users\\user\\project\\server\\authStore.ts:120:10)",
    "    at createUser (/home/user/project/server/authStore.ts:130:5)",
    "    at query (params: $1 = 'private@example.com')",
  ].join("\n");

  const entry = createRegistrationDiagnosticEntry({ requestId: "req_diag_1" }, error);
  const serialized = JSON.stringify(entry);
  assert.equal(entry.requestId, "req_diag_1");
  assert.equal(entry.errorName, "PostgresError");
  assert.equal(entry.code, "42P01");
  assert.match(entry.message, /relation/);
  assert.match(entry.stack ?? "", /REDACTED_PATH/);
  for (const forbidden of [
    "private@example.com",
    "super-secret-value",
    "postgresql://",
    "private-certificate-material",
    "C:\\Users",
    "/home/user",
    "$1 =",
  ]) {
    assert.ok(!serialized.includes(forbidden), `diagnostic leaked: ${forbidden}`);
  }

  const edgeCaseEntry = createRegistrationDiagnosticEntry(
    { requestId: "req_diag_2" },
    new Error(
      "Key (email)=(same-line@example.com) already exists.\n" +
        "password super-secret-without-equals\n" +
        "host=db.example.test user=postgres password=another-secret",
    ),
  );
  const edgeCaseSerialized = JSON.stringify(edgeCaseEntry);
  for (const forbidden of [
    "same-line@example.com",
    "super-secret-without-equals",
    "db.example.test",
    "another-secret",
  ]) {
    assert.ok(
      !edgeCaseSerialized.includes(forbidden),
      `edge-case diagnostic leaked: ${forbidden}`,
    );
  }
});

test("development registration failures emit one request-correlated sanitized diagnostic", async (t) => {
  setDeploymentEnv(t, "development");
  const logs = captureErrorLogs(t);
  const error = new Error('relation "user_profiles" does not exist') as Error & {
    code?: string;
  };
  error.code = "42P01";
  error.stack = [
    'Error: relation "user_profiles" does not exist',
    "    at PostgresAuthRepository.findUserByEmail (server/auth/authStore.ts:120:10)",
  ].join("\n");
  const baseUrl = await startRegistrationServer(t, error, false);

  const response = await postRegistration(baseUrl);
  assert.equal(response.status, 500);
  const body = (await response.json()) as { error?: unknown };
  assert.equal(typeof body.error, "string");
  assert.deepEqual(Object.keys(body), ["error"]);
  assert.equal(logs.length, 1);
  const entry = parseLog(logs[0]);
  assert.equal(entry.requestId, "req_test_1");
  assert.equal(entry.code, "42P01");
  assert.match(String(entry.message), /relation/);
  assert.match(String(entry.stack), /authStore\.ts/);
  assert.ok(!JSON.stringify(entry).includes(REGISTER_BODY.email));
  assert.ok(!JSON.stringify(entry).includes(REGISTER_BODY.password));
});

test("production registration failures do not emit diagnostics or expose exception details", async (t) => {
  setDeploymentEnv(t, "development");
  const logs = captureErrorLogs(t);
  const error = new Error("password=super-secret-value") as Error & { code?: string };
  error.code = "28P01";
  const baseUrl = await startRegistrationServer(t, error, true);

  const response = await postRegistration(baseUrl);
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: "Unable to create your account right now. Please try again.",
  });
  assert.equal(logs.length, 0);
});

test("non-development deployment environment suppresses registration diagnostics", async (t) => {
  setDeploymentEnv(t, "production");
  const logs = captureErrorLogs(t);
  const baseUrl = await startRegistrationServer(
    t,
    new Error('relation "user_profiles" does not exist'),
    false,
  );

  const response = await postRegistration(baseUrl);
  assert.equal(response.status, 500);
  assert.equal(logs.length, 0);
});

test("duplicate-key registration responses remain unchanged and are logged only once", async (t) => {
  setDeploymentEnv(t, "development");
  const logs = captureErrorLogs(t);
  const error = new Error(
    'duplicate key value violates unique constraint "user_profiles_email_key"\n' +
      "DETAIL: Key (email)=(duplicate@example.com) already exists.",
  ) as Error & { code?: string };
  error.code = "23505";
  const baseUrl = await startRegistrationServer(t, error, false);

  const response = await postRegistration(baseUrl);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    message:
      "If this address can be registered, the request has been processed. Try signing in.",
  });
  assert.equal(logs.length, 1);
  const entry = parseLog(logs[0]);
  assert.equal(entry.code, "23505");
  assert.ok(!JSON.stringify(entry).includes("duplicate@example.com"));
});

test("production login diagnostics are opt-in and redact sensitive data", async (t) => {
  setDeploymentEnv(t, "production");
  const previousFlag = process.env.AUTH_DIAGNOSTIC_LOGGING;
  delete process.env.AUTH_DIAGNOSTIC_LOGGING;
  t.after(() => {
    if (previousFlag === undefined) delete process.env.AUTH_DIAGNOSTIC_LOGGING;
    else process.env.AUTH_DIAGNOSTIC_LOGGING = previousFlag;
  });
  const logs = captureErrorLogs(t);
  const error = new Error(
    'relation "user_profiles" does not exist\n' +
      "password=super-secret-value\n" +
      "DATABASE_URL=postgresql://user:pass@example.com/database",
  ) as Error & { code?: string };
  error.name = "PostgresError";
  error.code = "42501";
  error.stack = [
    'PostgresError: relation "user_profiles" does not exist',
    "    at PostgresAuthRepository.findUserByEmail (/opt/render/project/src/server/auth/authStore.ts:158:10)",
    "    at query (params: $1 = 'private@example.com')",
  ].join("\n");
  const baseUrl = await startRegistrationServer(t, error, true);
  const postLogin = () =>
    fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "NihongoStudio",
      },
      body: JSON.stringify({
        email: "diagnostic@example.com",
        password: "ValidPass1!",
      }),
    });

  const firstResponse = await postLogin();
  assert.equal(firstResponse.status, 500);
  const firstBody = (await firstResponse.json()) as { error?: unknown };
  assert.deepEqual(firstBody, {
    error: "Unable to complete sign-in right now.",
  });
  assert.equal(logs.length, 0);

  process.env.AUTH_DIAGNOSTIC_LOGGING = "1";
  const secondResponse = await postLogin();
  assert.equal(secondResponse.status, 500);
  await secondResponse.json();
  assert.equal(logs.length, 1);
  const entry = JSON.parse(
    logs[0].slice("[auth-login] ".length),
  ) as Record<string, any>;
  assert.equal(entry.requestId, "req_test_1");
  assert.equal(entry.route, "/api/auth/login");
  assert.equal(entry.operation, "login");
  assert.equal(entry.errorName, "PostgresError");
  assert.equal(entry.code, "42501");
  assert.match(String(entry.message), /relation/);
  assert.match(String(entry.stack), /findUserByEmail/);
  assert.match(String(entry.stack), /REDACTED_PATH/);
  const serialized = JSON.stringify(entry);
  for (const forbidden of [
    "super-secret-value",
    "ValidPass1!",
    "diagnostic@example.com",
    "private@example.com",
    "postgresql://",
    "/opt/render",
    "$1 =",
  ]) {
    assert.ok(!serialized.includes(forbidden), `diagnostic leaked: ${forbidden}`);
  }
});
