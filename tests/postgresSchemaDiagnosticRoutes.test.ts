import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import type { PoolClient } from 'pg';
import {
  createPostgresSchemaDiagnosticRouter,
  POSTGRES_SCHEMA_DIAGNOSTIC_PATH,
} from '../server/db/schemaDiagnosticRoutes.ts';
import { PostgresDatabase } from '../server/db/postgres.ts';
import { InMemoryAuthRepository } from '../server/auth/authStore.ts';
import {
  generateSessionToken,
  hashSessionToken,
} from '../server/auth/crypto.ts';

const DIAGNOSTIC_URL = `/api/admin${POSTGRES_SCHEMA_DIAGNOSTIC_PATH}`;
const ADMIN_EMAIL = 'admin@example.com';
const TEST_ENV = {
  NODE_ENV: 'production',
  DEPLOYMENT_ENV: 'production',
  DATABASE_TARGET: 'production',
  DATABASE_URL:
    'postgresql://user:test-only-password@configured.example.com:5432/configured_db',
  DATABASE_EXPECTED_HOST: 'configured.example.com',
  PG_SSL_MODE: 'verify-full',
};

async function createClient(repo: InMemoryAuthRepository, email: string) {
  const user = await repo.createUser({
    email,
    displayName: email,
    passwordHash: 'test-only-hash',
  });
  const token = generateSessionToken();
  await repo.createSessionAndDevice({
    userId: user.id,
    deviceName: 'Diagnostic Test',
    platform: 'web-desktop',
    userAgent: null,
    ipAddress: '127.0.0.1',
    tokenHash: hashSessionToken(token),
    expiresAt: new Date(Date.now() + 60_000),
  });
  return { user, token };
}

function successfulFakeDatabase(statements: string[]): PostgresDatabase {
  const client = {
    query: async (text: string) => {
      statements.push(text);
      if (text.includes('inet_server_addr')) {
        return {
          rows: [
            {
              server_address: '127.0.0.1',
              server_port: 5432,
              database_name: 'configured_db',
              current_user: 'sensitive-user',
              current_schema: 'public',
              current_schemas: ['public', 'pg_catalog'],
            },
          ],
          rowCount: 1,
        };
      }
      if (text === 'SHOW search_path') {
        return { rows: [{ search_path: 'public' }], rowCount: 1 };
      }
      if (text.includes('SELECT EXISTS')) {
        return { rows: [{ ledger_exists: false }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => undefined,
  } as unknown as PoolClient;

  return {
    withClient: <T>(fn: (client: PoolClient) => Promise<T>): Promise<T> =>
      fn(client),
  } as unknown as PostgresDatabase;
}

async function startDiagnosticServer(options: {
  repo?: InMemoryAuthRepository;
  allowedEmails?: ReadonlySet<string>;
  database: PostgresDatabase;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}) {
  const repo = options.repo ?? new InMemoryAuthRepository();
  const app = express();
  app.use(
    '/api/admin',
    createPostgresSchemaDiagnosticRouter({
      getAuthRepository: () => repo,
      runtimeConfig: {
        isProduction: false,
        appUrl: 'http://127.0.0.1',
        allowedOrigins: [],
      },
      getDatabase: () => options.database,
      allowedEmails: options.allowedEmails ?? new Set([ADMIN_EMAIL]),
      env: options.env ?? TEST_ENV,
      timeoutMs: options.timeoutMs,
    }),
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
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

function authenticatedFetch(
  baseUrl: string,
  token: string,
): Promise<Response> {
  return fetch(`${baseUrl}${DIAGNOSTIC_URL}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
}

test('database diagnostic requires authentication and admin authorization before database access', async () => {
  let databaseCalls = 0;
  const database = {
    withClient: async () => {
      databaseCalls += 1;
      throw new Error('must not be called');
    },
  } as unknown as PostgresDatabase;
  const server = await startDiagnosticServer({ database });

  try {
    const regularUser = await createClient(server.repo, 'user@example.com');
    const unauthenticated = await fetch(`${server.baseUrl}${DIAGNOSTIC_URL}`, {
      method: 'POST',
    });
    assert.equal(unauthenticated.status, 401);

    const forbidden = await authenticatedFetch(
      server.baseUrl,
      regularUser.token,
    );
    assert.equal(forbidden.status, 403);
    assert.deepEqual(await forbidden.json(), {
      error: 'Administrator authorization required.',
      code: 'ADMIN_REQUIRED',
    });
    assert.equal(databaseCalls, 0);
  } finally {
    await server.close();
  }
});

test('admin diagnostic returns a sanitized report using only read-only statements', async () => {
  const statements: string[] = [];
  const server = await startDiagnosticServer({
    database: successfulFakeDatabase(statements),
  });

  try {
    const admin = await createClient(server.repo, ADMIN_EMAIL);
    const response = await authenticatedFetch(server.baseUrl, admin.token);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.equal(body.productionConnection.targetValidated, true);
    assert.equal(body.productionConnection.readOnlyTransaction, true);
    assert.equal(body.actual.currentUser, '[redacted]');
    assert.ok(!JSON.stringify(body).includes('sensitive-user'));
    assert.ok(!JSON.stringify(body).includes('test-only-password'));
    assert.ok(
      statements.includes('BEGIN READ ONLY') && statements.includes('ROLLBACK'),
    );
    for (const statement of statements) {
      if (statement === 'BEGIN READ ONLY' || statement === 'ROLLBACK') continue;
      assert.match(statement, /^\s*(SELECT|SHOW)\b/i);
    }
  } finally {
    await server.close();
  }
});

test('database diagnostic sanitizes connection errors', async () => {
  const error = Object.assign(
    new Error(
      'postgresql://user:test-only-password@configured.example.com/db token=test-only-token',
    ),
    { code: '42501' },
  );
  const database = {
    withClient: async () => {
      throw error;
    },
  } as unknown as PostgresDatabase;
  const server = await startDiagnosticServer({ database });

  try {
    const admin = await createClient(server.repo, ADMIN_EMAIL);
    const response = await authenticatedFetch(server.baseUrl, admin.token);
    assert.equal(response.status, 500);
    const body = await response.json();
    assert.deepEqual(body, {
      errors: [
        {
          stage: 'endpoint',
          code: '42501',
          message: 'Permission denied for database diagnostic query.',
        },
      ],
    });
    assert.ok(!JSON.stringify(body).includes('test-only-password'));
    assert.ok(!JSON.stringify(body).includes('test-only-token'));
  } finally {
    await server.close();
  }
});

test('database diagnostic timeout aborts the operation and returns HTTP 504', async () => {
  let abortObserved = false;
  const database = {
    withClient: (
      _fn: unknown,
      options?: { signal?: AbortSignal },
    ): Promise<never> =>
      new Promise<never>((_, reject) => {
        options?.signal?.addEventListener(
          'abort',
          () => {
            abortObserved = true;
            reject(new Error('aborted'));
          },
          { once: true },
        );
      }),
  } as unknown as PostgresDatabase;
  const server = await startDiagnosticServer({ database, timeoutMs: 25 });

  try {
    const admin = await createClient(server.repo, ADMIN_EMAIL);
    const response = await authenticatedFetch(server.baseUrl, admin.token);
    assert.equal(response.status, 504);
    assert.deepEqual(await response.json(), {
      error: 'Database diagnostic timed out.',
      code: 'DIAGNOSTIC_TIMEOUT',
    });
    assert.equal(abortObserved, true);
  } finally {
    await server.close();
  }
});

test('database diagnostic does not fall back when production target validation fails', async () => {
  let databaseCalls = 0;
  const database = {
    withClient: async () => {
      databaseCalls += 1;
    },
  } as unknown as PostgresDatabase;
  const server = await startDiagnosticServer({
    database,
    env: { ...TEST_ENV, NODE_ENV: 'development' },
  });

  try {
    const admin = await createClient(server.repo, ADMIN_EMAIL);
    const response = await authenticatedFetch(server.baseUrl, admin.token);
    assert.equal(response.status, 500);
    const body = await response.json();
    assert.equal(body.errors[0].stage, 'endpoint');
    assert.ok(!JSON.stringify(body).includes('test-only-password'));
    assert.equal(databaseCalls, 0);
  } finally {
    await server.close();
  }
});

test('pool client abort destroys the client and rejects the waiting operation', async () => {
  const database = new PostgresDatabase({
    configured: true,
    connectionString:
      'postgresql://user:test-only-password@configured.example.com:5432/configured_db',
    sslMode: 'verify-full',
    caCertificate: null,
    maxPoolSize: 1,
    idleTimeoutMs: 1_000,
    connectionTimeoutMs: 1_000,
    configError: null,
  });
  const releases: Array<Error | boolean | undefined> = [];
  const client = {
    release: (error?: Error | boolean) => {
      releases.push(error);
    },
  } as unknown as PoolClient;
  (database as unknown as { pool: unknown }).pool = {
    connect: async () => client,
  };

  const controller = new AbortController();
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let finishOperation!: () => void;
  const operation = new Promise<void>((resolve) => {
    finishOperation = resolve;
  });
  const pending = database.withClient(
    () => {
      markStarted();
      return operation;
    },
    { signal: controller.signal },
  );

  await started;
  controller.abort();
  await assert.rejects(pending, /aborted/);
  assert.equal(releases.length, 1);
  assert.ok(releases[0] instanceof Error);
  finishOperation();
});
