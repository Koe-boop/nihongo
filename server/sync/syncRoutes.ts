import crypto from "crypto";
import express from "express";
import zlib from "zlib";
import { createRequireAuthMiddleware } from "../auth/authMiddleware.ts";
import type { AuthenticatedRequest } from "../auth/authMiddleware.ts";
import type { AuthRepository } from "../auth/authStore.ts";
import { SlidingWindowRateLimiter } from "../auth/rateLimiter.ts";
import { buildSafePublicError } from "../productionConfig.ts";
import type { ProductionRuntimeConfig } from "../productionConfig.ts";
import {
  isSyncPayloadHashValid,
  isValidSyncStoreName,
  SyncMediaBlobManager,
} from "./syncStore.ts";
import type { StoredMediaMetadata, SyncPushOperation, SyncRepository } from "./syncStore.ts";

export interface SyncRouterOptions {
  getAuthRepository: () => AuthRepository | null;
  getSyncRepository: () => SyncRepository | null;
  mediaManager: SyncMediaBlobManager;
  runtimeConfig: Pick<
    ProductionRuntimeConfig,
    "isProduction" | "appUrl" | "allowedOrigins"
  >;
}

const MAX_SYNC_PUSH_OPERATIONS_PER_BATCH = 100;
const MAX_MEDIA_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB per sync binary upload request

function isValidSha256Hex(val: unknown): val is string {
  return typeof val === "string" && /^[a-f0-9]{64}$/i.test(val.trim());
}

function sendPossiblyCompressedJson(
  req: express.Request,
  res: express.Response,
  payload: unknown,
): void {
  const jsonText = JSON.stringify(payload);
  const acceptEnc = String(req.headers["accept-encoding"] || "");
  if (jsonText.length > 2048 && /\bgzip\b/i.test(acceptEnc)) {
    const gz = zlib.gzipSync(Buffer.from(jsonText, "utf8"));
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Vary", "Accept-Encoding, Origin");
    res.send(gz);
    return;
  }
  res.json(payload);
}

export function createSyncRouter(options: SyncRouterOptions): {
  syncRouter: express.Router;
  stopSyncRateLimiters: () => void;
} {
  const syncRouter = express.Router();

  const requireAuth = createRequireAuthMiddleware({
    getRepository: options.getAuthRepository,
    runtimeConfig: options.runtimeConfig,
  });

  const syncApiLimiter = new SlidingWindowRateLimiter({
    windowMs: 60 * 1000,
    maxAttempts: 120,
  });
  const mediaUploadLimiter = new SlidingWindowRateLimiter({
    windowMs: 5 * 60 * 1000,
    maxAttempts: 60,
  });

  const ensureSyncReady = (res: express.Response): SyncRepository | null => {
    const repo = options.getSyncRepository();
    if (!repo) {
      res.status(503).json({
        error:
          "Cloud Sync requires a configured PostgreSQL database in production.",
        code: "SYNC_STORAGE_UNAVAILABLE",
      });
      return null;
    }
    return repo;
  };

  // Apply authentication to every sync route
  syncRouter.use(requireAuth);

  // Sync status summary for authenticated user
  syncRouter.get("/status", async (req, res) => {
    const repo = ensureSyncReady(res);
    if (!repo) return;

    const auth = (req as AuthenticatedRequest).auth!;
    try {
      const summary = await repo.getStatusSummary(
        auth.userId,
        auth.session.deviceId,
      );
      res.json(summary);
    } catch (err) {
      res.status(500).json({
        error: buildSafePublicError(
          err,
          "Unable to load Cloud Sync status.",
          options.runtimeConfig.isProduction,
        ),
      });
    }
  });

  // Read-only cloud data integrity verification (never modifies or deletes records)
  syncRouter.get("/integrity", async (req, res) => {
    const repo = ensureSyncReady(res);
    if (!repo) return;

    const auth = (req as AuthenticatedRequest).auth!;
    const rate = syncApiLimiter.consume(`sync-integrity:${auth.userId}`);
    if (!rate.allowed) {
      res.setHeader("Retry-After", String(rate.retryAfterSeconds));
      res.status(429).json({
        error: `Integrity check rate limit reached. Please retry in ${rate.retryAfterSeconds} seconds.`,
      });
      return;
    }

    try {
      const integrity = await repo.checkSyncIntegrity(
        auth.userId,
        options.mediaManager,
      );
      res.json(integrity);
    } catch (err) {
      res.status(500).json({
        error: buildSafePublicError(
          err,
          "Unable to run Cloud Sync integrity check.",
          options.runtimeConfig.isProduction,
        ),
      });
    }
  });

  // Read-only cloud digest inspection for pre-migration assessment & post-migration verification
  syncRouter.get("/migration/inspect", async (req, res) => {
    const repo = ensureSyncReady(res);
    if (!repo) return;

    const auth = (req as AuthenticatedRequest).auth!;
    const rate = syncApiLimiter.consume(
      `sync-migration-inspect:${auth.userId}`,
    );
    if (!rate.allowed) {
      res.setHeader("Retry-After", String(rate.retryAfterSeconds));
      res.status(429).json({
        error: `Migration inspect rate limit reached. Please retry in ${rate.retryAfterSeconds} seconds.`,
      });
      return;
    }

    try {
      const digest = await repo.inspectMigrationState(
        auth.userId,
        options.mediaManager,
      );
      sendPossiblyCompressedJson(req, res, digest);
    } catch (err) {
      res.status(500).json({
        error: buildSafePublicError(
          err,
          "Unable to inspect cloud data for migration.",
          options.runtimeConfig.isProduction,
        ),
      });
    }
  });

  // Paginated incremental download sync
  syncRouter.get("/pull", async (req, res) => {
    const repo = ensureSyncReady(res);
    if (!repo) return;

    const auth = (req as AuthenticatedRequest).auth!;
    const rate = syncApiLimiter.consume(`sync:${auth.userId}`);
    if (!rate.allowed) {
      res.setHeader("Retry-After", String(rate.retryAfterSeconds));
      res.status(429).json({
        error: `Sync rate limit reached. Please retry in ${rate.retryAfterSeconds} seconds.`,
      });
      return;
    }

    const rawSince = Number(req.query.sinceSeq ?? 0);
    const rawLimit = Number(req.query.limit ?? 100);
    const sinceSeq =
      Number.isFinite(rawSince) && rawSince >= 0 ? Math.floor(rawSince) : 0;
    const limit =
      Number.isFinite(rawLimit) && rawLimit >= 1
        ? Math.min(200, Math.floor(rawLimit))
        : 100;

    try {
      const result = await repo.pullChanges(auth.userId, sinceSeq, limit);
      sendPossiblyCompressedJson(req, res, result);
    } catch (err) {
      res.status(500).json({
        error: buildSafePublicError(
          err,
          "Failed to download incremental sync changes.",
          options.runtimeConfig.isProduction,
        ),
      });
    }
  });

  // Batched incremental upload sync with optimistic concurrency & conflict detection
  syncRouter.post("/push", express.json({ limit: "5mb" }), async (req, res) => {
    const repo = ensureSyncReady(res);
    if (!repo) return;

    const auth = (req as AuthenticatedRequest).auth!;
    const rate = syncApiLimiter.consume(`sync:${auth.userId}`);
    if (!rate.allowed) {
      res.setHeader("Retry-After", String(rate.retryAfterSeconds));
      res.status(429).json({
        error: `Sync rate limit reached. Please retry in ${rate.retryAfterSeconds} seconds.`,
      });
      return;
    }

    const rawOps = req.body?.operations;
    if (!Array.isArray(rawOps)) {
      res
        .status(400)
        .json({ error: "Sync push requires an operations array." });
      return;
    }
    if (rawOps.length > MAX_SYNC_PUSH_OPERATIONS_PER_BATCH) {
      res.status(400).json({
        error: `Maximum ${MAX_SYNC_PUSH_OPERATIONS_PER_BATCH} sync operations allowed per batch.`,
      });
      return;
    }

    const validatedOps: SyncPushOperation[] = [];
    for (let i = 0; i < rawOps.length; i++) {
      const item = rawOps[i] as Record<string, unknown> | null;
      if (!item || typeof item !== "object") {
        res
          .status(400)
          .json({ error: `Invalid operation entry at index ${i}.` });
        return;
      }
      if (!isValidSyncStoreName(item.storeName)) {
        res
          .status(400)
          .json({ error: `Unsupported IndexedDB store name at index ${i}.` });
        return;
      }
      const recordId =
        typeof item.recordId === "string" ? item.recordId.trim() : "";
      if (!recordId || recordId.length > 160) {
        res.status(400).json({ error: `Invalid recordId at index ${i}.` });
        return;
      }
      const operation = item.operation;
      if (operation !== "upsert" && operation !== "delete") {
        res
          .status(400)
          .json({
            error: `Invalid sync operation "${String(operation)}" at index ${i}.`,
          });
        return;
      }
      const expectedBaseVersion =
        item.expectedBaseVersion === null ||
        item.expectedBaseVersion === undefined
          ? null
          : Number(item.expectedBaseVersion);
      if (
        expectedBaseVersion !== null &&
        (!Number.isInteger(expectedBaseVersion) || expectedBaseVersion < 0)
      ) {
        res
          .status(400)
          .json({ error: `Invalid expectedBaseVersion at index ${i}.` });
        return;
      }

      if (operation === "upsert") {
        if (
          !item.payload ||
          typeof item.payload !== "object" ||
          Array.isArray(item.payload)
        ) {
          res
            .status(400)
            .json({
              error: `Upsert payload object is required at index ${i}.`,
            });
          return;
        }
      }

      const payloadHash =
        typeof item.payloadHash === "string" ? item.payloadHash.trim() : "";
      if (operation === "upsert" && !isValidSha256Hex(payloadHash)) {
        res
          .status(400)
          .json({
            error: `Valid SHA-256 payloadHash is required at index ${i}.`,
          });
        return;
      }

      if (
        operation === "upsert" &&
        !isSyncPayloadHashValid(
          item.storeName,
          item.payload as Record<string, unknown>,
          payloadHash,
        )
      ) {
        res.status(400).json({
          error: `Payload SHA-256 verification failed at index ${i}.`,
          code: "SYNC_HASH_MISMATCH",
        });
        return;
      }

      validatedOps.push({
        storeName: item.storeName,
        recordId,
        operation,
        expectedBaseVersion,
        payload:
          operation === "upsert"
            ? (item.payload as Record<string, unknown>)
            : null,
        payloadHash: payloadHash.toLowerCase() || "deleted",
        clientUpdatedAt:
          typeof item.clientUpdatedAt === "string"
            ? item.clientUpdatedAt
            : null,
      });
    }

    try {
      const result = await repo.pushBatch(
        auth.userId,
        auth.session.deviceId,
        validatedOps,
      );
      res.json(result);
    } catch (err) {
      res.status(500).json({
        error: buildSafePublicError(
          err,
          "Failed to persist sync batch.",
          options.runtimeConfig.isProduction,
        ),
      });
    }
  });

  // Check whether a binary audio/recording blob is already uploaded for this user (dedup)
  syncRouter.post(
    "/media/check",
    express.json({ limit: "16kb" }),
    async (req, res) => {
      const repo = ensureSyncReady(res);
      if (!repo) return;

      const auth = (req as AuthenticatedRequest).auth!;
      const sha256Checksum = String(req.body?.sha256Checksum || "")
        .trim()
        .toLowerCase();
      const category = req.body?.category;
      if (
        !isValidSha256Hex(sha256Checksum) ||
        (category !== "audio-files" && category !== "speaking-recordings")
      ) {
        res
          .status(400)
          .json({ error: "Valid sha256Checksum and category are required." });
        return;
      }

      try {
        const existing = await repo.findMediaBySha256(
          auth.userId,
          sha256Checksum,
          category,
        );
        if (!existing) {
          res.json({ exists: false, media: null });
          return;
        }
        res.json({ exists: true, media: existing });
      } catch (err) {
        res.status(500).json({
          error: buildSafePublicError(
            err,
            "Unable to check cloud media status.",
            options.runtimeConfig.isProduction,
          ),
        });
      }
    },
  );

  // Authenticated binary upload (Cloudflare R2 when configured; fail-closed in prod without R2)
  syncRouter.post(
    "/media/upload",
    express.raw({ type: "*/*", limit: "52mb" }),
    async (req, res) => {
      const repo = ensureSyncReady(res);
      if (!repo) return;

      const auth = (req as AuthenticatedRequest).auth!;
      const rate = mediaUploadLimiter.consume(`media-up:${auth.userId}`);
      if (!rate.allowed) {
        res.setHeader("Retry-After", String(rate.retryAfterSeconds));
        res.status(429).json({
          error: `Media upload rate limit reached. Try again in ${rate.retryAfterSeconds} seconds.`,
        });
        return;
      }

      if (!options.mediaManager.isAvailable()) {
        res.status(503).json({
          error:
            "Cloudflare R2 storage is required for binary media sync in production.",
          code: "MEDIA_STORAGE_UNAVAILABLE",
        });
        return;
      }

      const categoryHeader = String(
        req.headers["x-media-category"] || "",
      ).trim();
      if (
        categoryHeader !== "audio-files" &&
        categoryHeader !== "speaking-recordings"
      ) {
        res.status(400).json({
          error:
            'Header x-media-category must be "audio-files" or "speaking-recordings".',
        });
        return;
      }

      const recordId = String(req.headers["x-record-id"] || "").trim();
      if (!recordId || recordId.length > 160) {
        res.status(400).json({ error: "Header x-record-id is required." });
        return;
      }

      let fileName = "media.bin";
      if (
        typeof req.headers["x-file-name"] === "string" &&
        req.headers["x-file-name"].trim()
      ) {
        try {
          fileName =
            decodeURIComponent(req.headers["x-file-name"])
              .trim()
              .slice(0, 180) || "media.bin";
        } catch {
          fileName =
            req.headers["x-file-name"].trim().slice(0, 180) || "media.bin";
        }
      }

      const mimeType = String(req.headers["x-mime-type"] || "audio/webm")
        .split(";")[0]
        .trim()
        .toLowerCase();
      const rawBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (rawBuffer.byteLength === 0) {
        res.status(400).json({ error: "Empty binary media payload." });
        return;
      }
      if (rawBuffer.byteLength > MAX_MEDIA_UPLOAD_BYTES) {
        res
          .status(413)
          .json({ error: "Media payload exceeds 50 MB sync upload limit." });
        return;
      }

      const actualSha256 = crypto
        .createHash("sha256")
        .update(rawBuffer)
        .digest("hex");
      const expectedSha256 = String(req.headers["x-content-sha256"] || "")
        .trim()
        .toLowerCase();
      if (
        expectedSha256 &&
        (!isValidSha256Hex(expectedSha256) || expectedSha256 !== actualSha256)
      ) {
        res.status(400).json({
          error: "Uploaded media failed SHA-256 integrity verification.",
          code: "CHECKSUM_MISMATCH",
        });
        return;
      }

      try {
        // Deduplicate by (userId, sha256Checksum, category) before writing duplicate bytes
        const existing = await repo.findMediaBySha256(
          auth.userId,
          actualSha256,
          categoryHeader,
        );
        if (existing) {
          res.json({ deduplicated: true, media: existing });
          return;
        }

        const stored = await options.mediaManager.uploadMediaBuffer({
          userId: auth.userId,
          category: categoryHeader,
          recordId,
          fileName,
          mimeType,
          buffer: rawBuffer,
        });

        const saveMediaReconciliation = async (reason: string): Promise<void> => {
          try {
            await repo.recordMediaReconciliation({
              userId: auth.userId,
              objectKey: stored.r2ObjectKey,
              sha256Checksum: stored.sha256Checksum,
              category: categoryHeader,
              storageProvider: stored.storageProvider,
              reason,
            });
          } catch {
            const recoveryError = new Error(
              'Media recovery could not be recorded durably; operator intervention is required before retrying this upload.',
            ) as Error & {
              code?: string;
              recovery?: { objectKey: string; sha256Checksum: string; category: string };
            };
            recoveryError.code = 'MEDIA_RECOVERY_PERSISTENCE_FAILED';
            recoveryError.recovery = {
              objectKey: stored.r2ObjectKey,
              sha256Checksum: stored.sha256Checksum,
              category: categoryHeader,
            };
            throw recoveryError;
          }
        };

        let registered: StoredMediaMetadata;
        try {
          registered = await repo.registerMediaObject({
            userId: auth.userId,
            sha256Checksum: stored.sha256Checksum,
            category: categoryHeader,
            fileName,
            mimeType: stored.mimeType,
            sizeBytes: stored.sizeBytes,
            storageProvider: stored.storageProvider,
            r2Bucket: stored.r2Bucket,
            r2ObjectKey: stored.r2ObjectKey,
            etag: stored.etag,
          });
        } catch (registrationError) {
          // A database timeout may happen after COMMIT. First check whether the
          // exact object already has metadata; never delete an object that may
          // have become a valid record.
          let metadataConfirmedAbsent = false;
          try {
            const byKey = await repo.findMediaByKeyOrSha256(auth.userId, { objectKey: stored.r2ObjectKey });
            if (byKey) {
              res.status(201).json({ deduplicated: false, media: byKey });
              return;
            }
            metadataConfirmedAbsent = true;
          } catch {
            metadataConfirmedAbsent = false;
          }

          if (metadataConfirmedAbsent) {
            try {
              await options.mediaManager.deleteUploadedMediaObject(stored.storageProvider, stored.r2ObjectKey);
            } catch {
              // The precise object key and hash are queued for later inspection.
              await saveMediaReconciliation('Metadata registration failed and exact-object cleanup did not complete.');
              const recoveryError = new Error('Media metadata registration failed; exact-object cleanup is pending reconciliation.') as Error & {
                code?: string;
                recovery?: { objectKey: string; sha256Checksum: string; category: string };
              };
              recoveryError.code = 'MEDIA_RECONCILIATION_PENDING';
              recoveryError.recovery = { objectKey: stored.r2ObjectKey, sha256Checksum: stored.sha256Checksum, category: categoryHeader };
              throw recoveryError;
            }
          } else {
            await saveMediaReconciliation('Metadata registration outcome is ambiguous; object was preserved for reconciliation.');
            const recoveryError = new Error('Media metadata outcome is being reconciled; object was preserved.') as Error & {
              code?: string;
              recovery?: { objectKey: string; sha256Checksum: string; category: string };
            };
            recoveryError.code = 'MEDIA_RECONCILIATION_PENDING';
            recoveryError.recovery = { objectKey: stored.r2ObjectKey, sha256Checksum: stored.sha256Checksum, category: categoryHeader };
            throw recoveryError;
          }
          throw registrationError;
        }

        const duplicateUpload = registered.r2ObjectKey !== stored.r2ObjectKey;
        if (duplicateUpload) {
          // A concurrent request registered the same user/hash/category first.
          // Keep the canonical object and remove only this request's exact,
          // unreferenced object; queue it durably if cleanup fails.
          try {
            await options.mediaManager.deleteUploadedMediaObject(
              stored.storageProvider,
              stored.r2ObjectKey,
            );
          } catch {
            await saveMediaReconciliation(
              'Concurrent duplicate media upload cleanup did not complete.',
            );
          }
        }

        res.status(duplicateUpload ? 200 : 201).json({
          deduplicated: duplicateUpload,
          media: registered,
        });
      } catch (err) {
        const recovery = (err as { recovery?: { objectKey: string; sha256Checksum: string; category: string } })?.recovery;
        res.status(500).json({
          error: buildSafePublicError(
            err,
            "Failed to upload binary media for sync.",
            options.runtimeConfig.isProduction,
          ),
          ...((err as { code?: string })?.code ? { code: (err as { code: string }).code } : {}),
          ...(recovery ? { recovery } : {}),
        });
      }
    },
  );

  // Authenticated binary media download (verifies user ownership + SHA-256 integrity)
  syncRouter.get("/media/download", async (req, res) => {
    const repo = ensureSyncReady(res);
    if (!repo) return;

    const auth = (req as AuthenticatedRequest).auth!;
    const objectKey =
      typeof req.query.objectKey === "string" ? req.query.objectKey.trim() : "";
    const sha256Checksum =
      typeof req.query.sha256 === "string"
        ? req.query.sha256.trim().toLowerCase()
        : "";

    if (!objectKey && !isValidSha256Hex(sha256Checksum)) {
      res
        .status(400)
        .json({ error: "Provide objectKey or valid sha256 query parameter." });
      return;
    }

    try {
      // Strictly enforces user_id = auth.userId ownership
      const meta = await repo.findMediaByKeyOrSha256(auth.userId, {
        objectKey: objectKey || undefined,
        sha256Checksum: sha256Checksum || undefined,
      });

      if (!meta || meta.userId !== auth.userId) {
        res
          .status(404)
          .json({ error: "Synced media object not found for this account." });
        return;
      }

      const downloaded = await options.mediaManager.downloadMediaBuffer(meta);
      res.setHeader("Content-Type", downloaded.mimeType || meta.mimeType);
      res.setHeader("Content-Length", String(downloaded.buffer.byteLength));
      res.setHeader("X-Content-Sha256", downloaded.sha256Checksum);
      res.setHeader("Cache-Control", "private, no-store");
      res.send(downloaded.buffer);
    } catch (err) {
      res.status(500).json({
        error: buildSafePublicError(
          err,
          "Failed to download synced binary media.",
          options.runtimeConfig.isProduction,
        ),
      });
    }
  });

  return {
    syncRouter,
    stopSyncRateLimiters: () => {
      syncApiLimiter.stop();
      mediaUploadLimiter.stop();
    },
  };
}
