import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import { InMemoryAuthRepository } from '../server/auth/authStore.ts';
import { generateSessionToken, hashSessionToken } from '../server/auth/crypto.ts';
import {
  PostgresTranscriptionJobRepository,
} from '../server/db/transcriptionJobs.ts';
import type {
  TranscriptionJobDatabase,
  TranscriptionJobRepository,
} from '../server/db/transcriptionJobs.ts';
import { createTranscriptionJobRouter } from '../server/jobs/transcriptionJobRoutes.ts';
import { InMemorySyncRepository } from '../server/sync/syncStore.ts';

type FakeRow = {
  id: string;
  user_id: string;
  media_key: string;
  r2_bucket: string | null;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  metadata: string;
  error_code: string | null;
  error_message: string | null;
  claim_token: string | null;
  claimed_at: Date | null;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

function cloneRow(row: FakeRow): FakeRow {
  return { ...row };
}

/**
 * Small SQL fake for the statements used by PostgresTranscriptionJobRepository.
 * Transactions are serialized, which also exercises duplicate-claim behavior
 * without requiring a live PostgreSQL instance.
 */
class FakePostgresDatabase {
  readonly rows = new Map<string, FakeRow>();
  sawSkipLocked = false;
  private tail: Promise<void> = Promise.resolve();

  query = async <R = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<{ rows: R[]; rowCount: number | null }> => {
    await this.tail;
    return this.execute<R>(sql, params);
  };

  withTransaction = async <T>(
    fn: (client: {
      query: <R = Record<string, unknown>>(
        sql: string,
        params?: unknown[],
      ) => Promise<{ rows: R[]; rowCount: number | null }>;
    }) => Promise<T>,
  ): Promise<T> => {
    const run = this.tail.then(() =>
      fn({
        query: async <R = Record<string, unknown>>(
          sql: string,
          params: unknown[] = [],
        ) => this.execute<R>(sql, params),
      }),
    );
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  private async execute<R>(
    sql: string,
    params: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }> {
    const statement = sql.replace(/\s+/g, ' ').trim();
    const result = <T>(rows: T[]): { rows: R[]; rowCount: number } => ({
      rows: rows as unknown as R[],
      rowCount: rows.length,
    });

    if (statement.startsWith('INSERT INTO transcription_jobs')) {
      const id = String(params[0]);
      if (this.rows.has(id)) {
        throw Object.assign(new Error('duplicate job'), { code: '23505' });
      }
      const now = new Date();
      const row: FakeRow = {
        id,
        user_id: String(params[1]),
        media_key: String(params[2]),
        r2_bucket: params[3] as string | null,
        status: 'queued',
        metadata: String(params[4]),
        error_code: null,
        error_message: null,
        claim_token: null,
        claimed_at: null,
        started_at: null,
        completed_at: null,
        created_at: now,
        updated_at: now,
      };
      this.rows.set(id, row);
      return result([cloneRow(row)]);
    }

    if (statement.includes('FOR UPDATE SKIP LOCKED')) {
      this.sawSkipLocked = true;
      const row = Array.from(this.rows.values())
        .filter((item) => item.status === 'queued' && item.claim_token === null)
        .sort(
          (a, b) =>
            a.created_at.getTime() - b.created_at.getTime() ||
            a.id.localeCompare(b.id),
        )[0];
      return result(row ? [cloneRow(row)] : []);
    }

    if (statement.includes('FOR UPDATE')) {
      const row = this.rows.get(String(params[0]));
      const match = row && row.user_id === String(params[1]) ? row : undefined;
      return result(match ? [cloneRow(match)] : []);
    }

    if (statement.startsWith('SELECT') && statement.includes('WHERE id = $1 AND user_id = $2')) {
      const row = this.rows.get(String(params[0]));
      const match = row && row.user_id === String(params[1]) ? row : undefined;
      return result(match ? [cloneRow(match)] : []);
    }

    if (statement.startsWith('SELECT') && statement.includes('WHERE user_id = $1')) {
      const userId = String(params[0]);
      const limit = Number(params[1]);
      const rows = Array.from(this.rows.values())
        .filter((item) => item.user_id === userId)
        .sort(
          (a, b) =>
            b.created_at.getTime() - a.created_at.getTime() ||
            b.id.localeCompare(a.id),
        )
        .slice(0, limit)
        .map(cloneRow);
      return result(rows);
    }

    if (statement.startsWith('UPDATE transcription_jobs') && statement.includes('status = $3')) {
      const id = String(params[0]);
      const userId = String(params[1]);
      const nextStatus = params[2] as FakeRow['status'];
      const expectedStatus = params[6] as FakeRow['status'];
      const row = this.rows.get(id);
      if (!row || row.user_id !== userId || row.status !== expectedStatus) {
        return result([]);
      }
      const now = new Date();
      row.status = nextStatus;
      row.claim_token = params[3] as string | null;
      row.error_code = params[4] as string | null;
      row.error_message = params[5] as string | null;
      if (nextStatus === 'processing') {
        row.claimed_at = now;
        row.started_at = now;
        row.completed_at = null;
      } else if (nextStatus === 'completed' || nextStatus === 'failed') {
        row.completed_at = now;
      }
      row.updated_at = now;
      return result([cloneRow(row)]);
    }

    if (statement.startsWith('UPDATE transcription_jobs')) {
      const row = this.rows.get(String(params[0]));
      if (!row || row.status !== 'queued' || row.claim_token !== null) {
        return result([]);
      }
      const now = new Date();
      row.status = 'processing';
      row.claim_token = String(params[1]);
      row.claimed_at = now;
      row.started_at = now;
      row.completed_at = null;
      row.error_code = null;
      row.error_message = null;
      row.updated_at = now;
      return result([cloneRow(row)]);
    }

    throw new Error(`Unexpected SQL in transcription job fake: ${statement}`);
  }
}

function makeRepository(): {
  db: FakePostgresDatabase;
  repository: PostgresTranscriptionJobRepository;
} {
  const db = new FakePostgresDatabase();
  const repository = new PostgresTranscriptionJobRepository(
    db as unknown as TranscriptionJobDatabase,
  );
  return { db, repository };
}

function jobInput(userId: string, id: string, mediaKey?: string) {
  return {
    id,
    userId,
    mediaKey: mediaKey ?? `users/${userId}/audio-files/mat_1/audio.mp3`,
    r2Bucket: 'test-bucket',
    metadata: {
      fileName: 'audio.mp3',
      mimeType: 'audio/mpeg',
      sizeBytes: 128,
      sha256Checksum: 'a'.repeat(64),
    },
  };
}

test('job repository creates, lists, and isolates jobs by owner', async () => {
  const { repository } = makeRepository();
  const aliceJob = await repository.createJob(jobInput('usr_alice', 'job_alice_1'));
  await repository.createJob(jobInput('usr_bob', 'job_bob_1'));

  assert.equal(aliceJob.status, 'queued');
  assert.equal(aliceJob.userId, 'usr_alice');
  assert.equal(aliceJob.metadata.fileName, 'audio.mp3');
  assert.equal((await repository.getJobById(aliceJob.id, 'usr_alice'))?.id, aliceJob.id);
  assert.equal(await repository.getJobById(aliceJob.id, 'usr_bob'), null);
  assert.deepEqual(
    (await repository.listJobsByOwner('usr_alice')).map((job) => job.id),
    [aliceJob.id],
  );
  assert.deepEqual(
    (await repository.listJobsByOwner('usr_bob')).map((job) => job.id),
    ['job_bob_1'],
  );
});

test('job repository enforces status transitions and claim credentials', async () => {
  const { repository } = makeRepository();
  const job = await repository.createJob(jobInput('usr_alice', 'job_transition_1'));

  await assert.rejects(
    () => repository.updateJobStatus(job.id, 'usr_alice', 'completed'),
    /Invalid transcription job status transition/,
  );

  const processing = await repository.updateJobStatus(
    job.id,
    'usr_alice',
    'processing',
    { claimToken: 'claim_alice_001' },
  );
  assert.equal(processing.status, 'processing');
  assert.ok(processing.claimedAt);
  assert.ok(processing.startedAt);

  await assert.rejects(
    () =>
      repository.updateJobStatus(job.id, 'usr_alice', 'completed', {
        claimToken: 'wrong_claim_001',
      }),
    /claim token/,
  );

  const completed = await repository.updateJobStatus(
    job.id,
    'usr_alice',
    'completed',
    { claimToken: 'claim_alice_001', expectedStatus: 'processing' },
  );
  assert.equal(completed.status, 'completed');
  assert.ok(completed.completedAt);

  await assert.rejects(
    () =>
      repository.updateJobStatus(job.id, 'usr_alice', 'failed', {
        claimToken: 'claim_alice_001',
      }),
    /Invalid transcription job status transition/,
  );
});

test('queued jobs can fail with redacted error metadata', async () => {
  const { repository } = makeRepository();
  const job = await repository.createJob(jobInput('usr_alice', 'job_failed_1'));
  const failed = await repository.updateJobStatus(job.id, 'usr_alice', 'failed', {
    errorCode: 'TRANSCRIPTION_FAILED',
    errorMessage:
      'postgresql://user:TopSecret99@db.example.test/app AccessKeyId=AKIA_EXAMPLE SecretAccessKey=TopSecret99',
  });

  assert.equal(failed.status, 'failed');
  assert.equal(failed.errorCode, 'TRANSCRIPTION_FAILED');
  assert.ok(failed.errorMessage);
  assert.ok(!failed.errorMessage.includes('TopSecret99'));
  assert.ok(!failed.errorMessage.includes('AKIA_EXAMPLE'));
  assert.ok(!failed.errorMessage.includes('db.example.test'));
});

test('queue claiming is transactional and prevents duplicate claims', async () => {
  const { db, repository } = makeRepository();
  const job = await repository.createJob(jobInput('usr_alice', 'job_queue_1'));

  const claims = await Promise.all([
    repository.claimNextQueuedJob(),
    repository.claimNextQueuedJob(),
  ]);
  assert.equal(claims.filter((claim) => claim !== null).length, 1);
  const claim = claims.find((item) => item !== null);
  assert.equal(claim?.job.id, job.id);
  assert.equal(claim?.job.status, 'processing');
  assert.ok(claim?.claimToken);
  assert.equal(await repository.claimNextQueuedJob(), null);
  assert.equal(db.sawSkipLocked, true);
});

async function createClient(
  authRepo: InMemoryAuthRepository,
  email: string,
): Promise<{ userId: string; token: string }> {
  const user = await authRepo.createUser({
    email,
    displayName: 'Test Learner',
    passwordHash: 'test-only-hash',
  });
  const token = generateSessionToken();
  await authRepo.createSessionAndDevice({
    userId: user.id,
    deviceName: 'Test Browser',
    platform: 'web-desktop',
    userAgent: null,
    ipAddress: '127.0.0.1',
    tokenHash: hashSessionToken(token),
    expiresAt: new Date(Date.now() + 60_000),
  });
  return { userId: user.id, token };
}

async function registerR2Media(
  syncRepo: InMemorySyncRepository,
  userId: string,
  objectKey: string,
): Promise<void> {
  await syncRepo.registerMediaObject({
    userId,
    sha256Checksum: 'a'.repeat(64),
    category: 'audio-files',
    fileName: 'audio.mp3',
    mimeType: 'audio/mpeg',
    sizeBytes: 128,
    storageProvider: 'cloudflare-r2',
    r2Bucket: 'test-bucket',
    r2ObjectKey: objectKey,
    etag: 'test-etag',
  });
}

async function startJobServer(options?: {
  jobRepository?: TranscriptionJobRepository;
}) {
  const authRepo = new InMemoryAuthRepository();
  const syncRepo = new InMemorySyncRepository();
  const { repository: defaultJobRepository } = makeRepository();
  const jobRepository = options?.jobRepository ?? defaultJobRepository;
  const app = express();
  app.use(
    '/api/transcription-jobs',
    createTranscriptionJobRouter({
      getAuthRepository: () => authRepo,
      getJobRepository: () => jobRepository,
      getMediaRepository: () => syncRepo,
      runtimeConfig: {
        isProduction: false,
        appUrl: 'http://127.0.0.1',
        allowedOrigins: [],
      },
    }),
  );
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    authRepo,
    syncRepo,
    close: async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

function authenticatedFetch(
  baseUrl: string,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

test('authenticated routes enforce auth, ownership, and R2 media validation', async () => {
  const server = await startJobServer();
  try {
    const alice = await createClient(server.authRepo, 'alice@example.com');
    const bob = await createClient(server.authRepo, 'bob@example.com');
    const mediaKey = 'users/alice/audio-files/mat_1/audio.mp3';
    await registerR2Media(server.syncRepo, alice.userId, mediaKey);

    const unauthenticated = await fetch(`${server.baseUrl}/api/transcription-jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaKey }),
    });
    assert.equal(unauthenticated.status, 401);

    const createdResponse = await authenticatedFetch(
      server.baseUrl,
      alice.token,
      '/api/transcription-jobs',
      { method: 'POST', body: JSON.stringify({ mediaKey }) },
    );
    assert.equal(createdResponse.status, 201);
    const created = (await createdResponse.json()) as {
      job: { id: string; userId: string; mediaKey: string; metadata: Record<string, unknown> };
    };
    assert.equal(created.job.userId, alice.userId);
    assert.equal(created.job.mediaKey, mediaKey);
    assert.equal(created.job.metadata.fileName, 'audio.mp3');

    const ownerResponse = await authenticatedFetch(
      server.baseUrl,
      alice.token,
      `/api/transcription-jobs/${created.job.id}`,
    );
    assert.equal(ownerResponse.status, 200);

    const otherOwnerResponse = await authenticatedFetch(
      server.baseUrl,
      bob.token,
      `/api/transcription-jobs/${created.job.id}`,
    );
    assert.equal(otherOwnerResponse.status, 404);

    const otherOwnerMediaResponse = await authenticatedFetch(
      server.baseUrl,
      bob.token,
      '/api/transcription-jobs',
      { method: 'POST', body: JSON.stringify({ mediaKey }) },
    );
    assert.equal(otherOwnerMediaResponse.status, 404);

    const arbitraryMediaResponse = await authenticatedFetch(
      server.baseUrl,
      alice.token,
      '/api/transcription-jobs',
      {
        method: 'POST',
        body: JSON.stringify({ mediaKey: 'users/alice/audio-files/mat_1/arbitrary.mp3' }),
      },
    );
    assert.equal(arbitraryMediaResponse.status, 404);

    const listResponse = await authenticatedFetch(
      server.baseUrl,
      alice.token,
      '/api/transcription-jobs',
    );
    assert.equal(listResponse.status, 200);
    const list = (await listResponse.json()) as { jobs: Array<{ id: string }> };
    assert.deepEqual(list.jobs.map((job) => job.id), [created.job.id]);
  } finally {
    await server.close();
  }
});

test('route errors redact database secrets and return generic messages', async () => {
  const failingRepository = {
    getJobById: async () => {
      throw new Error('postgresql://user:TopSecret99@db.example.test/app');
    },
  } as unknown as TranscriptionJobRepository;
  const server = await startJobServer({ jobRepository: failingRepository });
  try {
    const client = await createClient(server.authRepo, 'redaction@example.com');
    const response = await authenticatedFetch(
      server.baseUrl,
      client.token,
      '/api/transcription-jobs/job_redaction_1',
    );
    assert.equal(response.status, 500);
    const body = await response.json() as Record<string, unknown>;
    const text = JSON.stringify(body);
    assert.ok(!text.includes('TopSecret99'));
    assert.ok(!text.includes('postgresql://'));
    assert.deepEqual(body, {
      error: 'Unable to load transcription job.',
      code: 'INTERNAL_ERROR',
    });
  } finally {
    await server.close();
  }
});
