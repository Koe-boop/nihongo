import express from 'express';
import { createRequireAuthMiddleware } from '../auth/authMiddleware.ts';
import type { AuthenticatedRequest } from '../auth/authMiddleware.ts';
import type { AuthRepository } from '../auth/authStore.ts';
import {
  TranscriptionJobRepositoryError,
} from '../db/transcriptionJobs.ts';
import type { TranscriptionJobRepository } from '../db/transcriptionJobs.ts';
import type { ProductionRuntimeConfig } from '../productionConfig.ts';
import { assertSafeObjectKey } from '../storage/r2Storage.ts';
import type { StoredMediaMetadata } from '../sync/syncStore.ts';

export interface TranscriptionMediaOwnershipRepository {
  findMediaByKeyOrSha256(
    userId: string,
    params: { objectKey?: string; sha256Checksum?: string },
  ): Promise<StoredMediaMetadata | null>;
}

export interface TranscriptionJobRouterOptions {
  getAuthRepository: () => AuthRepository | null;
  getJobRepository: () => TranscriptionJobRepository | null;
  getMediaRepository: () => TranscriptionMediaOwnershipRepository | null;
  runtimeConfig: Pick<
    ProductionRuntimeConfig,
    'isProduction' | 'appUrl' | 'allowedOrigins'
  >;
}

class TranscriptionJobRouteError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'TranscriptionJobRouteError';
    this.status = status;
    this.code = code;
  }
}

function sendRouteError(
  res: express.Response,
  err: unknown,
  fallbackMessage: string,
): void {
  if (err instanceof TranscriptionJobRouteError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }
  if (err instanceof TranscriptionJobRepositoryError) {
    res.status(err.status).json({
      error: err.publicMessage,
      code: err.code,
    });
    return;
  }
  // Unexpected database, storage, and parser errors must not leak internals.
  res.status(500).json({ error: fallbackMessage, code: 'INTERNAL_ERROR' });
}

function requireJobRepository(
  options: TranscriptionJobRouterOptions,
): TranscriptionJobRepository {
  const repository = options.getJobRepository();
  if (!repository) {
    throw new TranscriptionJobRouteError(
      503,
      'JOB_STORAGE_UNAVAILABLE',
      'Transcription job storage is not configured.',
    );
  }
  return repository;
}

function requireMediaRepository(
  options: TranscriptionJobRouterOptions,
): TranscriptionMediaOwnershipRepository {
  const repository = options.getMediaRepository();
  if (!repository) {
    throw new TranscriptionJobRouteError(
      503,
      'MEDIA_STORAGE_UNAVAILABLE',
      'R2 media metadata is not configured.',
    );
  }
  return repository;
}

function parseMediaKey(body: unknown): string {
  const value = body && typeof body === 'object'
    ? body as Record<string, unknown>
    : {};
  const r2ObjectKey = value.r2ObjectKey;
  const mediaKey = value.mediaKey;
  if (
    (r2ObjectKey !== undefined && typeof r2ObjectKey !== 'string') ||
    (mediaKey !== undefined && typeof mediaKey !== 'string')
  ) {
    throw new TranscriptionJobRouteError(
      400,
      'INVALID_MEDIA_KEY',
      'R2 media key must be a string.',
    );
  }
  if (
    typeof r2ObjectKey === 'string' &&
    typeof mediaKey === 'string' &&
    r2ObjectKey !== mediaKey
  ) {
    throw new TranscriptionJobRouteError(
      400,
      'INVALID_MEDIA_KEY',
      'Conflicting R2 media keys were provided.',
    );
  }
  const raw = r2ObjectKey ?? mediaKey;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new TranscriptionJobRouteError(
      400,
      'INVALID_MEDIA_KEY',
      'An R2 media key is required.',
    );
  }
  const key = raw.trim();
  try {
    assertSafeObjectKey(key);
  } catch {
    throw new TranscriptionJobRouteError(
      400,
      'INVALID_MEDIA_KEY',
      'Invalid R2 media key.',
    );
  }
  return key;
}

function assertJobId(value: string): void {
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(value)) {
    throw new TranscriptionJobRouteError(
      400,
      'INVALID_JOB_ID',
      'Invalid transcription job ID.',
    );
  }
}

function metadataFromMedia(media: StoredMediaMetadata): Record<string, unknown> {
  return {
    category: media.category,
    fileName: media.fileName,
    mimeType: media.mimeType,
    sizeBytes: media.sizeBytes,
    sha256Checksum: media.sha256Checksum,
    storageProvider: media.storageProvider,
  };
}

export function createTranscriptionJobRouter(
  options: TranscriptionJobRouterOptions,
): express.Router {
  const router = express.Router();
  const requireAuth = createRequireAuthMiddleware({
    getRepository: options.getAuthRepository,
    runtimeConfig: options.runtimeConfig,
  });

  // Every endpoint in this router requires a valid user session.
  router.use(requireAuth);

  router.post(
    '/',
    express.json({ limit: '32kb' }),
    async (req, res) => {
      const userId = (req as AuthenticatedRequest).auth!.userId;
      try {
        const jobRepository = requireJobRepository(options);
        const mediaKey = parseMediaKey(req.body);
        const mediaRepository = requireMediaRepository(options);
        const media = await mediaRepository.findMediaByKeyOrSha256(userId, {
          objectKey: mediaKey,
        });

        // The lookup is user-scoped; repeat the checks before trusting metadata.
        if (
          !media ||
          media.userId !== userId ||
          media.r2ObjectKey !== mediaKey ||
          media.uploadStatus !== 'uploaded'
        ) {
          throw new TranscriptionJobRouteError(
            404,
            'MEDIA_NOT_FOUND',
            'R2 media was not found for this owner.',
          );
        }
        if (media.storageProvider !== 'cloudflare-r2') {
          throw new TranscriptionJobRouteError(
            400,
            'R2_MEDIA_REQUIRED',
            'Only R2-backed media can be used for transcription jobs.',
          );
        }

        const job = await jobRepository.createJob({
          userId,
          mediaKey,
          r2Bucket: media.r2Bucket,
          metadata: metadataFromMedia(media),
        });
        res.status(201).json({ job });
      } catch (err) {
        sendRouteError(res, err, 'Unable to create transcription job.');
      }
    },
  );

  router.get('/', async (req, res) => {
    const userId = (req as AuthenticatedRequest).auth!.userId;
    try {
      const jobRepository = requireJobRepository(options);
      const rawLimit = req.query.limit;
      let limit = 50;
      if (rawLimit !== undefined) {
        const parsed = Number(rawLimit);
        if (!Number.isFinite(parsed) || parsed < 1) {
          throw new TranscriptionJobRouteError(
            400,
            'INVALID_LIMIT',
            'Job list limit must be a positive number.',
          );
        }
        limit = Math.min(100, Math.floor(parsed));
      }
      const jobs = await jobRepository.listJobsByOwner(userId, limit);
      res.json({ jobs });
    } catch (err) {
      sendRouteError(res, err, 'Unable to list transcription jobs.');
    }
  });

  router.get('/:id', async (req, res) => {
    const userId = (req as AuthenticatedRequest).auth!.userId;
    try {
      const jobRepository = requireJobRepository(options);
      assertJobId(req.params.id);
      const job = await jobRepository.getJobById(req.params.id, userId);
      if (!job) {
        throw new TranscriptionJobRouteError(
          404,
          'JOB_NOT_FOUND',
          'Transcription job not found.',
        );
      }
      res.json({ job });
    } catch (err) {
      sendRouteError(res, err, 'Unable to load transcription job.');
    }
  });

  // Keep malformed JSON and unexpected middleware failures generic as well.
  router.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      const candidate = err as { type?: string; status?: number } | null;
      if (candidate?.type === 'entity.parse.failed' || candidate?.status === 400) {
        res.status(400).json({
          error: 'Invalid JSON request body.',
          code: 'INVALID_JSON',
        });
        return;
      }
      res.status(500).json({
        error: 'Unable to process transcription job request.',
        code: 'INTERNAL_ERROR',
      });
    },
  );

  return router;
}
