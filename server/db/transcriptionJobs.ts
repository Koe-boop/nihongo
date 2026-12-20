import crypto from 'crypto';
import type { QueryExecutor } from './migrations.ts';
import type { PostgresDatabase } from './postgres.ts';
import { scrubDatabaseSecrets } from './postgres.ts';
import { assertSafeObjectKey, scrubR2Secrets } from '../storage/r2Storage.ts';

export const TRANSCRIPTION_JOB_STATUSES = [
  'queued',
  'processing',
  'completed',
  'failed',
] as const;

export type TranscriptionJobStatus = (typeof TRANSCRIPTION_JOB_STATUSES)[number];

export interface TranscriptionJob {
  id: string;
  userId: string;
  /** Canonical R2 object key, verified by the authenticated API. */
  mediaKey: string;
  r2Bucket: string | null;
  status: TranscriptionJobStatus;
  metadata: Record<string, unknown>;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  claimedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface TranscriptionJobClaim {
  job: TranscriptionJob;
  /** Internal worker credential; never expose this through the public API. */
  claimToken: string;
}

export interface CreateTranscriptionJobInput {
  id?: string;
  userId: string;
  mediaKey: string;
  r2Bucket?: string | null;
  metadata: Record<string, unknown>;
}

export interface UpdateTranscriptionJobStatusInput {
  expectedStatus?: TranscriptionJobStatus;
  claimToken?: string;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export interface TranscriptionJobRepository {
  createJob(input: CreateTranscriptionJobInput): Promise<TranscriptionJob>;
  getJobById(id: string, userId: string): Promise<TranscriptionJob | null>;
  listJobsByOwner(userId: string, limit?: number): Promise<TranscriptionJob[]>;
  updateJobStatus(
    id: string,
    userId: string,
    nextStatus: TranscriptionJobStatus,
    input?: UpdateTranscriptionJobStatusInput,
  ): Promise<TranscriptionJob>;
  claimNextQueuedJob(): Promise<TranscriptionJobClaim | null>;
}

export type TranscriptionJobDatabase = Pick<
  PostgresDatabase,
  'query' | 'withTransaction'
>;

export class TranscriptionJobRepositoryError extends Error {
  readonly code: string;
  readonly status: number;
  readonly publicMessage: string;

  constructor(code: string, publicMessage: string, status = 400) {
    super(publicMessage);
    this.name = 'TranscriptionJobRepositoryError';
    this.code = code;
    this.status = status;
    this.publicMessage = publicMessage;
  }
}

const JOB_COLUMNS = `
  id, user_id, media_key, r2_bucket, status, metadata,
  error_code, error_message, claim_token, claimed_at, started_at,
  completed_at, created_at, updated_at
`;

const VALID_STATUS_TRANSITIONS: Record<
  TranscriptionJobStatus,
  readonly TranscriptionJobStatus[]
> = {
  queued: ['processing', 'failed'],
  processing: ['completed', 'failed'],
  completed: [],
  failed: [],
};

type TranscriptionJobRow = {
  id: string;
  user_id: string;
  media_key: string;
  r2_bucket: string | null;
  status: TranscriptionJobStatus;
  metadata: Record<string, unknown> | string | null;
  error_code: string | null;
  error_message: string | null;
  claim_token: string | null;
  claimed_at: Date | string | null;
  started_at: Date | string | null;
  completed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

function isTranscriptionJobStatus(value: unknown): value is TranscriptionJobStatus {
  return (
    typeof value === 'string' &&
    (TRANSCRIPTION_JOB_STATUSES as readonly string[]).includes(value)
  );
}

function assertJobId(value: string): void {
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(value)) {
    throw new TranscriptionJobRepositoryError(
      'INVALID_JOB_ID',
      'Invalid transcription job ID.',
    );
  }
}

function assertUserId(value: string): void {
  if (typeof value !== 'string' || !value.trim() || value.length > 128) {
    throw new TranscriptionJobRepositoryError(
      'INVALID_USER_ID',
      'Invalid job owner.',
    );
  }
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return new Date(value).toISOString();
  return new Date(String(value)).toISOString();
}

function toNullableIso(value: unknown): string | null {
  return value === null || value === undefined ? null : toIso(value);
}

function parseMetadata(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall through to the safe empty metadata value.
    }
    return {};
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function toJob(row: TranscriptionJobRow): TranscriptionJob {
  return {
    id: row.id,
    userId: row.user_id,
    mediaKey: row.media_key,
    r2Bucket: row.r2_bucket,
    status: row.status,
    metadata: parseMetadata(row.metadata),
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    claimedAt: toNullableIso(row.claimed_at),
    startedAt: toNullableIso(row.started_at),
    completedAt: toNullableIso(row.completed_at),
  };
}

function normalizeMetadata(value: Record<string, unknown>): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TranscriptionJobRepositoryError(
      'INVALID_JOB_METADATA',
      'Job metadata must be an object.',
    );
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new TranscriptionJobRepositoryError(
      'INVALID_JOB_METADATA',
      'Job metadata must be JSON serializable.',
    );
  }
  if (!serialized || serialized.length > 16_384) {
    throw new TranscriptionJobRepositoryError(
      'INVALID_JOB_METADATA',
      'Job metadata is too large.',
    );
  }
  return JSON.parse(serialized) as Record<string, unknown>;
}

function normalizeClaimToken(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(value)) {
    throw new TranscriptionJobRepositoryError(
      'INVALID_CLAIM_TOKEN',
      'A valid claim token is required.',
      409,
    );
  }
  return value;
}

function normalizeErrorCode(value: unknown): string {
  if (value === null || value === undefined || value === '') {
    return 'TRANSCRIPTION_FAILED';
  }
  if (typeof value !== 'string' || !/^[A-Z0-9_]{1,64}$/.test(value)) {
    throw new TranscriptionJobRepositoryError(
      'INVALID_ERROR_CODE',
      'Invalid error code.',
    );
  }
  return value;
}

function sanitizeErrorMessage(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const raw = String(value);
  const scrubbed = scrubR2Secrets(scrubDatabaseSecrets(raw))
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim();
  return scrubbed ? scrubbed.slice(0, 500) : null;
}

function assertTransition(
  current: TranscriptionJobStatus,
  next: TranscriptionJobStatus,
): void {
  if (!VALID_STATUS_TRANSITIONS[current].includes(next)) {
    throw new TranscriptionJobRepositoryError(
      'INVALID_STATUS_TRANSITION',
      `Invalid transcription job status transition from ${current} to ${next}.`,
      409,
    );
  }
}

async function selectJobForUpdate(
  tx: QueryExecutor,
  id: string,
  userId: string,
): Promise<TranscriptionJobRow | null> {
  const result = await tx.query<TranscriptionJobRow>(
    `SELECT ${JOB_COLUMNS}
     FROM transcription_jobs
     WHERE id = $1 AND user_id = $2
     FOR UPDATE`,
    [id, userId],
  );
  return result.rows[0] ?? null;
}

export class PostgresTranscriptionJobRepository implements TranscriptionJobRepository {
  private readonly db: TranscriptionJobDatabase;

  constructor(db: TranscriptionJobDatabase) {
    this.db = db;
  }

  async createJob(input: CreateTranscriptionJobInput): Promise<TranscriptionJob> {
    assertUserId(input.userId);
    assertSafeObjectKey(input.mediaKey);
    const id = input.id ?? `job_${crypto.randomUUID().replace(/-/g, '')}`;
    assertJobId(id);
    if (
      input.r2Bucket !== null &&
      input.r2Bucket !== undefined &&
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(input.r2Bucket)
    ) {
      throw new TranscriptionJobRepositoryError(
        'INVALID_R2_BUCKET',
        'Invalid R2 bucket name.',
      );
    }
    const metadata = normalizeMetadata(input.metadata);
    const result = await this.db.query<TranscriptionJobRow>(
      `INSERT INTO transcription_jobs (
         id, user_id, media_key, r2_bucket, status, metadata,
         error_code, error_message, claim_token, claimed_at, started_at, completed_at
       ) VALUES (
         $1, $2, $3, $4, 'queued', $5::jsonb,
         NULL, NULL, NULL, NULL, NULL, NULL
       )
       RETURNING ${JOB_COLUMNS}`,
      [
        id,
        input.userId,
        input.mediaKey,
        input.r2Bucket ?? null,
        JSON.stringify(metadata),
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new TranscriptionJobRepositoryError(
        'JOB_CREATE_FAILED',
        'Unable to create transcription job.',
        500,
      );
    }
    return toJob(row);
  }

  async getJobById(id: string, userId: string): Promise<TranscriptionJob | null> {
    assertJobId(id);
    assertUserId(userId);
    const result = await this.db.query<TranscriptionJobRow>(
      `SELECT ${JOB_COLUMNS}
       FROM transcription_jobs
       WHERE id = $1 AND user_id = $2
       LIMIT 1`,
      [id, userId],
    );
    const row = result.rows[0];
    return row ? toJob(row) : null;
  }

  async listJobsByOwner(userId: string, limit = 50): Promise<TranscriptionJob[]> {
    assertUserId(userId);
    const safeLimit = Number.isFinite(limit)
      ? Math.max(1, Math.min(100, Math.floor(limit)))
      : 50;
    const result = await this.db.query<TranscriptionJobRow>(
      `SELECT ${JOB_COLUMNS}
       FROM transcription_jobs
       WHERE user_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [userId, safeLimit],
    );
    return result.rows.map(toJob);
  }

  async updateJobStatus(
    id: string,
    userId: string,
    nextStatus: TranscriptionJobStatus,
    input: UpdateTranscriptionJobStatusInput = {},
  ): Promise<TranscriptionJob> {
    assertJobId(id);
    assertUserId(userId);
    if (!isTranscriptionJobStatus(nextStatus)) {
      throw new TranscriptionJobRepositoryError(
        'INVALID_JOB_STATUS',
        'Invalid transcription job status.',
      );
    }
    if (input.expectedStatus && !isTranscriptionJobStatus(input.expectedStatus)) {
      throw new TranscriptionJobRepositoryError(
        'INVALID_JOB_STATUS',
        'Invalid expected transcription job status.',
      );
    }

    return this.db.withTransaction(async (tx) => {
      const current = await selectJobForUpdate(tx, id, userId);
      if (!current) {
        throw new TranscriptionJobRepositoryError(
          'JOB_NOT_FOUND',
          'Transcription job not found.',
          404,
        );
      }
      if (input.expectedStatus && current.status !== input.expectedStatus) {
        throw new TranscriptionJobRepositoryError(
          'STATUS_CONFLICT',
          'Transcription job status changed; reload the job and retry.',
          409,
        );
      }
      assertTransition(current.status, nextStatus);

      let claimToken = current.claim_token;
      let errorCode: string | null = current.error_code;
      let errorMessage: string | null = current.error_message;

      if (nextStatus === 'processing') {
        if (current.status !== 'queued' || current.claim_token) {
          throw new TranscriptionJobRepositoryError(
            'INVALID_CLAIM',
            'Only a queued job without a claim can be started.',
            409,
          );
        }
        claimToken = normalizeClaimToken(input.claimToken);
        errorCode = null;
        errorMessage = null;
      } else if (current.status === 'processing') {
        if (!current.claim_token || input.claimToken !== current.claim_token) {
          throw new TranscriptionJobRepositoryError(
            'INVALID_CLAIM',
            'The job claim token is missing or does not match.',
            409,
          );
        }
        if (nextStatus === 'completed') {
          errorCode = null;
          errorMessage = null;
        } else {
          errorCode = normalizeErrorCode(input.errorCode);
          errorMessage = sanitizeErrorMessage(input.errorMessage);
        }
      } else if (nextStatus === 'failed') {
        errorCode = normalizeErrorCode(input.errorCode);
        errorMessage = sanitizeErrorMessage(input.errorMessage);
      }

      const result = await tx.query<TranscriptionJobRow>(
        `UPDATE transcription_jobs
         SET status = $3,
             claim_token = $4,
             claimed_at = CASE WHEN $3 = 'processing' THEN NOW() ELSE claimed_at END,
             started_at = CASE WHEN $3 = 'processing' THEN NOW() ELSE started_at END,
             completed_at = CASE WHEN $3 IN ('completed', 'failed') THEN NOW() ELSE completed_at END,
             error_code = $5,
             error_message = $6,
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2 AND status = $7
         RETURNING ${JOB_COLUMNS}`,
        [
          id,
          userId,
          nextStatus,
          claimToken,
          errorCode,
          errorMessage,
          current.status,
        ],
      );
      const row = result.rows[0];
      if (!row) {
        throw new TranscriptionJobRepositoryError(
          'STATUS_CONFLICT',
          'Transcription job status changed; reload the job and retry.',
          409,
        );
      }
      return toJob(row);
    });
  }

  async claimNextQueuedJob(): Promise<TranscriptionJobClaim | null> {
    return this.db.withTransaction(async (tx) => {
      const selected = await tx.query<TranscriptionJobRow>(
        `SELECT ${JOB_COLUMNS}
         FROM transcription_jobs
         WHERE status = 'queued' AND claim_token IS NULL
         ORDER BY created_at ASC, id ASC
         LIMIT 1 FOR UPDATE SKIP LOCKED`,
      );
      const row = selected.rows[0];
      if (!row) return null;

      const claimToken = crypto.randomUUID();
      const updated = await tx.query<TranscriptionJobRow>(
        `UPDATE transcription_jobs
         SET status = 'processing',
             claim_token = $2,
             claimed_at = NOW(),
             started_at = NOW(),
             completed_at = NULL,
             error_code = NULL,
             error_message = NULL,
             updated_at = NOW()
         WHERE id = $1 AND status = 'queued' AND claim_token IS NULL
         RETURNING ${JOB_COLUMNS}`,
        [row.id, claimToken],
      );
      const claimed = updated.rows[0];
      if (!claimed || !claimed.claim_token) {
        throw new TranscriptionJobRepositoryError(
          'CLAIM_CONFLICT',
          'The transcription job could not be claimed; retry the queue operation.',
          409,
        );
      }
      return { job: toJob(claimed), claimToken: claimed.claim_token };
    });
  }
}
