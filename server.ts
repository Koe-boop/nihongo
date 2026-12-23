import "dotenv/config";
import { GoogleGenAI, Modality, ThinkingLevel, Type } from "@google/genai";
import type { LiveServerMessage } from "@google/genai";
import crypto from "crypto";
import express from "express";
import fs from "fs";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import {
  buildSafePublicError,
  formatRequestLogLine,
  isOriginAllowed,
  loadProductionConfig,
  sanitizeUrlForLogging,
} from "./server/productionConfig.ts";
import { createAuthRouters } from "./server/auth/authRoutes.ts";
import { createRequireAuthMiddleware } from "./server/auth/authMiddleware.ts";
import { hashSessionToken } from "./server/auth/crypto.ts";
import { buildContentSecurityPolicyReportOnly } from "./server/securityHeaders.ts";
import { publicLivenessHandler } from "./server/health.ts";
import { createYoutubeCookieDiagnosticRouter } from "./server/youtubeCookieDiagnostic.ts";
import { createPostgresSchemaDiagnosticRouter } from "./server/db/schemaDiagnosticRoutes.ts";
import {
  extractSessionCredentials,
  resolveOptionalWebSocketSession,
} from "./server/auth/authMiddleware.ts";
import {
  InMemoryAuthRepository,
  PostgresAuthRepository,
} from "./server/auth/authStore.ts";
import type { AuthRepository } from "./server/auth/authStore.ts";
import { SlidingWindowRateLimiter } from "./server/auth/rateLimiter.ts";
import {
  closeSharedPostgresDatabase,
  getSharedPostgresDatabase,
  scrubDatabaseSecrets,
} from "./server/db/postgres.ts";
import {
  getPostgresHost,
  validateProductionResourceTargets,
} from "./server/db/migrationSafety.ts";
import {
  closeSharedR2Storage,
  getSharedR2Storage,
} from "./server/storage/r2Storage.ts";
import { createSyncRouter } from "./server/sync/syncRoutes.ts";
import { createTranscriptionJobRouter } from "./server/jobs/transcriptionJobRoutes.ts";
import { PostgresTranscriptionJobRepository } from "./server/db/transcriptionJobs.ts";
import {
  InMemorySyncRepository,
  PostgresSyncRepository,
  SyncMediaBlobManager,
} from "./server/sync/syncStore.ts";
import type { SyncRepository } from "./server/sync/syncStore.ts";
import {
  createPublicApiProtection,
  createWebSocketMessageRateGuard,
} from "./server/publicApiProtection.ts";
import {
  handleJobChunk,
  handleJobMerge,
  handleJobPrepare,
  handleMediaDelete,
  handleMediaHead,
  handleMediaStreamGet,
  handleMediaUploadChunk,
  handleMediaUploadComplete,
  handleMediaUploadInit,
  handleMediaUploadStream,
  handleVideoTranscribeJob,
  startTempStorageCleanupScheduler,
} from "./server/videoPipeline.ts";
import {
  YoutubeSubtitleError,
  YoutubeSubtitleService,
} from "./server/youtubeSubtitleService.ts";
import { SubtitleTranslationService } from "./server/subtitleTranslationService.ts";
import { createSubtitleTranslationRouter } from "./server/subtitleTranslationRoutes.ts";
import {
  fetchSafeYouTubeOEmbedTitle,
  YouTubeMetadataError,
} from "./server/youtubeMetadataService.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const runtimeConfig = loadProductionConfig();
const PORT = runtimeConfig.port;
const isProduction = runtimeConfig.isProduction;

// Shared module-scope Gemini clients
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

// Live API and speech transcription/v1beta features require apiVersion: "v1beta"
const v1betaAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: "v1beta",
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

const ALLOWED_MEDIA_MIME_PREFIXES = [
  "audio/",
  "video/mp4",
  "video/webm",
  "video/quicktime",
];
const MAX_TRANSCRIBE_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_CLOUD_WHISPER_BYTES = 25 * 1024 * 1024;
const CLOUD_WHISPER_FORMATS: Record<string, string[]> = {
  "audio/mpeg": ["mp3"],
  "audio/mp3": ["mp3"],
  "audio/mp4": ["m4a", "mp4"],
  "audio/x-m4a": ["m4a"],
  "audio/wav": ["wav"],
  "audio/x-wav": ["wav"],
  "audio/ogg": ["ogg", "oga"],
  "audio/flac": ["flac"],
  "audio/webm": ["webm"],
};

function getFriendlyGeminiError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (!process.env.GEMINI_API_KEY) {
    return "Gemini API key is not configured. Please add GEMINI_API_KEY in Settings > Secrets.";
  }
  if (
    msg.includes("API_KEY_INVALID") ||
    msg.includes("PERMISSION_DENIED") ||
    msg.includes("403")
  ) {
    return "Gemini API rejected the key. Please verify GEMINI_API_KEY in Settings > Secrets.";
  }
  if (msg.includes("RESOURCE_EXHAUSTED") || msg.includes("429")) {
    return "Gemini API rate limit or quota reached. Please wait a moment and retry.";
  }
  if (
    msg.includes("UNAVAILABLE") ||
    msg.includes("503") ||
    msg.includes("high demand")
  ) {
    return "Gemini AI service is temporarily busy (503). Completed chunks are saved—click Retry Failed Chunks to resume.";
  }
  if (msg.includes("NOT_FOUND") || msg.includes("404")) {
    return "Requested Gemini model endpoint was not found. Please retry or check service status.";
  }
  return buildSafePublicError(
    err,
    "An unexpected AI processing error occurred.",
    isProduction,
  );
}

async function withGeminiRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 3,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isRateLimit =
        msg.includes("RESOURCE_EXHAUSTED") || msg.includes("429");
      const isTransientServer =
        msg.includes("UNAVAILABLE") ||
        msg.includes("503") ||
        msg.includes("500") ||
        msg.includes("INTERNAL") ||
        msg.includes("high demand");
      const isDailyQuota =
        msg.includes("PerDay") || msg.includes("GenerateRequestsPerDay");
      if (
        (!isRateLimit && !isTransientServer) ||
        isDailyQuota ||
        attempt === maxAttempts
      ) {
        throw err;
      }
      const delayMatch =
        msg.match(/retryDelay["']?\s*[:=]\s*["']?(\d+)s/i) ||
        msg.match(/retry in (\d+(?:\.\d+)?)s/i);
      const hintedMs = delayMatch
        ? Math.ceil(Number(delayMatch[1]) * 1000) + 500
        : 2000 * attempt;
      const waitMs = Math.min(22_000, Math.max(1500, hintedMs));
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

function normalizeMimeType(rawMime: string, fileName: string): string {
  const clean = (rawMime || "").split(";")[0].trim().toLowerCase();
  if (clean && clean !== "application/octet-stream") {
    if (clean === "audio/m4a" || clean === "audio/x-m4a") return "audio/mp4";
    return clean;
  }
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".m4a")) return "audio/mp4";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".ogg")) return "audio/ogg";
  if (lower.endsWith(".flac")) return "audio/flac";
  if (lower.endsWith(".webm")) return "audio/webm";
  if (lower.endsWith(".mp4")) return "video/mp4";
  return "audio/mpeg";
}

function parseCanonicalYouTubeUrl(
  rawUrl: string,
): { videoId: string; canonicalUrl: string } | null {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed || trimmed.length > 2_048) return null;
  try {
    const withProtocol = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
    const parsed = new URL(withProtocol);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.port
    ) {
      return null;
    }
    const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
    let videoId: string | null = null;
    if (host === "youtube.com" || host === "m.youtube.com") {
      if (parsed.pathname === "/watch" || parsed.pathname === "/watch/") {
        const ids = parsed.searchParams.getAll("v");
        if (ids.length === 1) videoId = ids[0];
      } else {
        const match = parsed.pathname.match(/^\/(?:shorts|embed)\/([a-zA-Z0-9_-]+)\/?$/);
        videoId = match?.[1] ?? null;
      }
    } else if (host === "youtu.be") {
      const match = parsed.pathname.match(/^\/([a-zA-Z0-9_-]+)\/?$/);
      videoId = match?.[1] ?? null;
    }
    if (!videoId || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
      return null;
    }
    return {
      videoId,
      canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    };
  } catch {
    return null;
  }
}

function buildKaiwaSystemInstruction(mode: string, level: string): string {
  const levelGuide: Record<string, string> = {
    Beginner:
      "Use simple JLPT N5-N4 vocabulary, short sentences, polite です/ます form, and speak slightly slower and clearly.",
    Intermediate:
      "Use natural JLPT N4-N3 Japanese at a comfortable conversational pace, mixing polite and casual expressions appropriately.",
    Advanced:
      "Speak at natural native speed with rich JLPT N3-N2 vocabulary and idiomatic expressions.",
    "JLPT N2":
      "Speak naturally at native pace using JLPT N2 grammar, keigo where appropriate, and realistic nuanced phrasing.",
    "JLPT N1":
      "Speak at full native fluency using sophisticated JLPT N1 vocabulary, subtle nuance, and business/formal registers when fitting.",
  };

  return [
    "You are Sensei, a warm, encouraging, native-level Japanese conversation partner and tutor in Nihongo Studio.",
    `Roleplay scenario: ${mode}.`,
    `Learner level: ${level}. ${levelGuide[level] || levelGuide.Intermediate}`,
    "Core rules:",
    "1. Speak naturally in Japanese by default.",
    "2. Keep each spoken reply concise (1 to 3 natural sentences) so the learner has plenty of turns to speak.",
    "3. Understand learner Japanese speech even if hesitant or slightly accented.",
    "4. When the learner makes a clear grammar or word-choice mistake, gently model or suggest a more natural Japanese expression.",
    "5. Only explain difficult mistakes briefly in Burmese when truly helpful; avoid switching to Burmese unnecessarily.",
    "6. End most turns with a natural follow-up question in Japanese to encourage the learner to continue speaking.",
  ].join("\n");
}

async function startServer() {
  const postgresDb = getSharedPostgresDatabase();
  const r2Storage = getSharedR2Storage();

  validateProductionResourceTargets({
    isProductionRuntime: isProduction,
    deploymentEnv: process.env.DEPLOYMENT_ENV,
    databaseConfigured: postgresDb.isConfigured(),
    databaseTarget: process.env.DATABASE_TARGET,
    databaseSslMode: postgresDb.getConfigSummary().sslMode,
    databaseHost: getPostgresHost(process.env.DATABASE_URL),
    databaseExpectedHost: process.env.DATABASE_EXPECTED_HOST,
    r2Configured: r2Storage.isConfigured(),
    r2Target: process.env.R2_TARGET,
    r2BucketName: r2Storage.getConfigSummary().bucketName,
    r2ExpectedBucketName: process.env.R2_EXPECTED_BUCKET_NAME,
  });

  if (postgresDb.isConfigured()) {
    console.log(
      "[postgres] Configured. Startup migrations are disabled; inspect and apply them with the explicit migration commands.",
    );
  } else if (postgresDb.getConfigSummary().configError) {
    console.warn(
      `[postgres] Configuration warning: ${postgresDb.getConfigSummary().configError}`,
    );
  }

  const r2Cfg = r2Storage.getConfigSummary();
  if (r2Cfg.configError) {
    console.warn(`[r2] Configuration warning: ${r2Cfg.configError}`);
  } else if (r2Cfg.configured) {
    console.log(
      `[r2] Private object storage configured (region=${r2Cfg.region}).`,
    );
  }

  const authRepo: AuthRepository | null = postgresDb.isConfigured()
    ? new PostgresAuthRepository(postgresDb)
    : !isProduction
      ? new InMemoryAuthRepository()
      : null;

  if (authRepo?.backendName === "memory-preview") {
    console.log(
      "[auth] Using ephemeral in-memory preview auth store (set DATABASE_URL for persistent PostgreSQL accounts).",
    );
  } else if (!authRepo) {
    console.warn(
      "[auth] Production authentication disabled until DATABASE_URL is configured.",
    );
  }

  const { authRouter, cloudRouter, stopRateLimiters } = createAuthRouters({
    getRepository: () => authRepo,
    runtimeConfig,
  });

  const mediaManager = new SyncMediaBlobManager({
    r2Storage,
    isProduction,
    mediaTempDir: runtimeConfig.mediaTempDir,
  });

  const syncRepo: SyncRepository | null = postgresDb.isConfigured()
    ? new PostgresSyncRepository(postgresDb, () =>
        mediaManager.getBackendStatus(),
      )
    : !isProduction
      ? new InMemorySyncRepository(() => mediaManager.getBackendStatus())
      : null;

  const { syncRouter, stopSyncRateLimiters } = createSyncRouter({
    getAuthRepository: () => authRepo,
    getSyncRepository: () => syncRepo,
    mediaManager,
    runtimeConfig,
  });

  const transcriptionJobRepository = postgresDb.isConfigured()
    ? new PostgresTranscriptionJobRepository(postgresDb)
    : null;
  const transcriptionJobRouter = createTranscriptionJobRouter({
    getAuthRepository: () => authRepo,
    getJobRepository: () => transcriptionJobRepository,
    getMediaRepository: () => syncRepo,
    runtimeConfig,
  });

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", runtimeConfig.trustProxyHops);

  const server = http.createServer(app);
  server.requestTimeout = 0; // Allow large streaming uploads & multi-chunk NDJSON transcription jobs
  server.headersTimeout = 60_000;

  // Baseline production security headers (X-Frame-Options omitted for iframe preview compatibility)
  app.use((req, res, next) => {
    const reqId = crypto.randomUUID().slice(0, 8);
    (req as express.Request & { requestId?: string }).requestId = reqId;
    res.setHeader("X-Request-Id", reqId);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    if (isProduction) {
      res.setHeader(
        "Content-Security-Policy-Report-Only",
        buildContentSecurityPolicyReportOnly(),
      );
    }
    res.setHeader(
      "Permissions-Policy",
      "camera=(), geolocation=(), payment=(), microphone=(self)",
    );
    if (isProduction && req.secure) {
      res.setHeader(
        "Strict-Transport-Security",
        "max-age=31536000; includeSubDomains",
      );
    }

    const startHr = process.hrtime.bigint();
    res.on("finish", () => {
      const shouldLog =
        req.path.startsWith("/api") ||
        req.path.startsWith("/ws") ||
        res.statusCode >= 400;
      if (shouldLog) {
        const durationMs =
          Number(process.hrtime.bigint() - startHr) / 1_000_000;
        console.log(
          formatRequestLogLine({
            method: req.method,
            url: req.originalUrl || req.url,
            statusCode: res.statusCode,
            durationMs,
            requestId: reqId,
          }),
        );
      }
    });
    next();
  });

  // Strict origin-aware CORS policy for API endpoints
  app.use("/api", (req, res, next) => {
    const originHeader =
      typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    res.setHeader("Vary", "Origin");

    if (originHeader) {
      const allowed = isOriginAllowed(
        originHeader,
        req.get("host"),
        runtimeConfig,
        req.protocol,
      );
      if (!allowed) {
        res.status(403).json({ error: "Origin not allowed by CORS policy." });
        return;
      }
      res.setHeader("Access-Control-Allow-Origin", originHeader);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader(
        "Access-Control-Allow-Methods",
        "GET,HEAD,POST,PATCH,DELETE,OPTIONS",
      );
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type,Authorization,X-Requested-With,Range,x-upload-id,x-chunk-index,x-file-name,x-mime-type,x-duration-seconds,x-target-japanese,x-recognized-text,x-level,x-media-category,x-record-id,x-content-sha256",
      );
      res.setHeader(
        "Access-Control-Expose-Headers",
        "Content-Range,Accept-Ranges,Content-Length,X-Request-Id,X-Content-Sha256",
      );
      res.setHeader("Access-Control-Max-Age", "600");
    }

    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }

    next();
  });

  const publicApiProtection = createPublicApiProtection();
  app.use("/api", publicApiProtection.middleware);

  app.use("/api/auth", authRouter);
  app.use("/api/cloud", cloudRouter);
  app.use(
    "/api/admin",
    createYoutubeCookieDiagnosticRouter({
      getAuthRepository: () => authRepo,
      runtimeConfig,
    }),
  );
  if (isProduction) {
    // Temporary incident diagnostic; remove this block and its router module after use.
    app.use(
      "/api/admin",
      createPostgresSchemaDiagnosticRouter({
        getAuthRepository: () => authRepo,
        runtimeConfig,
        getDatabase: () => postgresDb,
      }),
    );
  }
  app.use("/api/sync", syncRouter);
  app.use("/api/transcription-jobs", transcriptionJobRouter);

  // Public, dependency-independent liveness endpoint used by Render.
  app.get("/api/health", publicLivenessHandler);

  // Large Media Streaming Upload (zero RAM buffering, writes directly to disk + FFprobe)
  app.post("/api/media/upload", (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    void handleMediaUploadStream(req, res);
  });

  // Chunked 8 MB Media Upload Protocol (Cloud Run HTTP/1 32 MiB proxy safe)
  app.post(
    "/api/media/upload-init",
    express.json({ limit: "32kb" }),
    (req, res) => {
      void handleMediaUploadInit(req, res);
    },
  );
  app.post(
    "/api/media/upload-chunk",
    express.raw({ type: "*/*", limit: "10mb" }),
    (req, res) => {
      void handleMediaUploadChunk(req, res);
    },
  );
  app.post(
    "/api/media/upload-complete",
    express.json({ limit: "32kb" }),
    (req, res) => {
      req.setTimeout(0);
      res.setTimeout(0);
      void handleMediaUploadComplete(req, res);
    },
  );

  // Range-supported Media Playback, Existence Check & Deletion
  app.head("/api/media/:mediaKey", (req, res) => {
    void handleMediaHead(req, res);
  });
  app.get("/api/media/:mediaKey", (req, res) => {
    void handleMediaStreamGet(req, res);
  });
  app.delete("/api/media/:mediaKey", (req, res) => {
    void handleMediaDelete(req, res);
  });

  // Granular Per-Step & Per-Chunk Transcription Job Endpoints (Cancel & Resume Safe)
  app.post("/api/jobs/prepare", express.json({ limit: "64kb" }), (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    void handleJobPrepare(req, res, { getFriendlyGeminiError });
  });
  app.post(
    "/api/jobs/:jobId/chunk/:chunkIndex",
    express.json({ limit: "32kb" }),
    (req, res) => {
      req.setTimeout(0);
      res.setTimeout(0);
      void handleJobChunk(req, res, {
        ai,
        v1betaAi,
        withGeminiRetry,
        getFriendlyGeminiError,
      });
    },
  );
  app.post(
    "/api/jobs/:jobId/merge",
    express.json({ limit: "32kb" }),
    (req, res) => {
      void handleJobMerge(req, res, { getFriendlyGeminiError });
    },
  );

  // FFmpeg Audio Extraction + Overlapping Chunking + Per-Chunk Transcription & Merge
  app.post(
    "/api/jobs/video-transcribe",
    express.json({ limit: "64kb" }),
    (req, res) => {
      req.setTimeout(0);
      res.setTimeout(0);
      void handleVideoTranscribeJob(req, res, {
        ai,
        v1betaAi,
        withGeminiRetry,
        getFriendlyGeminiError,
      });
    },
  );

  // Authenticated server-side proxy for the Cloudflare Workers AI Whisper Worker.
  const requireCloudWhisperAuth = createRequireAuthMiddleware({
    getRepository: () => authRepo,
    runtimeConfig,
  });
  const parseCloudWhisperBody = express.raw({
    type: "*/*",
    limit: MAX_CLOUD_WHISPER_BYTES,
  });
  app.post(
    "/api/cloud-whisper/transcribe",
    requireCloudWhisperAuth,
    (req, res, next) => {
      if (!req.is("application/octet-stream")) {
        res.status(415).json({
          error: "Send audio bytes as application/octet-stream.",
          code: "UNSUPPORTED_CONTENT_TYPE",
        });
        return;
      }
      parseCloudWhisperBody(req, res, (error) => {
        if (error && (error as { type?: string }).type === "entity.too.large") {
          res.status(413).json({
            error: "Audio exceeds the 25 MiB Cloud Whisper upload limit.",
            code: "AUDIO_TOO_LARGE",
          });
          return;
        }
        if (error) {
          res.status(400).json({
            error: "Could not read the audio request.",
            code: "INVALID_AUDIO_REQUEST",
          });
          return;
        }
        next();
      });
    },
    async (req, res) => {
      const workerBaseUrl = process.env.CLOUDFLARE_WHISPER_WORKER_URL?.trim();
      const workerSecret = process.env.CLOUDFLARE_WHISPER_API_SECRET;
      if (!workerBaseUrl || !workerSecret) {
        res.status(503).json({
          error: "Cloud Whisper is not configured on the server.",
          code: "CLOUD_WHISPER_NOT_CONFIGURED",
        });
        return;
      }

      let workerEndpoint: URL;
      try {
        const base = new URL(workerBaseUrl);
        if (
          (base.protocol !== "https:" && !(base.protocol === "http:" && !isProduction)) ||
          base.username || base.password || base.search || base.hash || base.pathname !== "/"
        ) {
          throw new Error("Invalid Worker URL");
        }
        workerEndpoint = new URL("/api/transcribe", base);
      } catch {
        res.status(503).json({
          error: "Cloud Whisper Worker URL is invalid. Configure its HTTPS origin on the server.",
          code: "CLOUD_WHISPER_INVALID_URL",
        });
        return;
      }

      const mimeType = String(req.get("x-mime-type") || "")
        .split(";", 1)[0]
        .trim()
        .toLowerCase();
      const fileName = String(req.get("x-file-name") || "").split(/[\\/]/).pop() || "";
      const extension = fileName.split(".").pop()?.toLowerCase() || "";
      if (!CLOUD_WHISPER_FORMATS[mimeType]?.includes(extension)) {
        res.status(415).json({
          error: "Supported formats are MP3, M4A, WAV, OGG, FLAC, and WEBM.",
          code: "UNSUPPORTED_FORMAT",
        });
        return;
      }

      const audio = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!audio.length) {
        res.status(400).json({ error: "No audio payload received.", code: "EMPTY_AUDIO" });
        return;
      }
      if (audio.length > MAX_CLOUD_WHISPER_BYTES) {
        res.status(413).json({ error: "Audio exceeds the 25 MiB Cloud Whisper upload limit.", code: "AUDIO_TOO_LARGE" });
        return;
      }

      try {
        const upstream = await fetch(workerEndpoint, {
          method: "POST",
          headers: {
            authorization: `Bearer ${workerSecret}`,
            "content-type": "application/octet-stream",
            "x-file-name": fileName,
            "x-mime-type": mimeType,
          },
          body: new Uint8Array(audio),
          signal: AbortSignal.timeout(120_000),
        });
        const result = await upstream.json().catch(() => null) as
          | Record<string, unknown>
          | null;
        if (!result) {
          res.status(502).json({
            error: "Cloud Whisper returned an invalid response.",
            code: "CLOUD_WHISPER_INVALID_RESPONSE",
          });
          return;
        }
        if (!upstream.ok) {
          const errorPayload = result.error && typeof result.error === "object"
            ? result.error as Record<string, unknown>
            : {};
          const code = typeof errorPayload.code === "string"
            ? errorPayload.code
            : upstream.status === 429
              ? "AI_DAILY_QUOTA_EXHAUSTED"
              : "CLOUD_WHISPER_FAILED";
          res.status(upstream.status).json({
            error: typeof errorPayload.message === "string"
              ? errorPayload.message
              : "Cloud Whisper transcription failed.",
            code,
          });
          return;
        }
        res.setHeader("Cache-Control", "no-store");
        res.status(200).json(result);
      } catch (error) {
        const timedOut = error instanceof Error && error.name === "TimeoutError";
        res.status(timedOut ? 504 : 502).json({
          error: timedOut
            ? "Cloud Whisper timed out. Please retry later."
            : "Could not connect to the Cloud Whisper Worker.",
          code: timedOut ? "CLOUD_WHISPER_TIMEOUT" : "CLOUD_WHISPER_UNAVAILABLE",
        });
      }
    },
  );

  // Transcription + Burmese Translation + Timestamp Alignment Pipeline (NDJSON streaming)
  app.post(
    "/api/transcribe",
    express.raw({ type: "*/*", limit: "55mb" }),
    async (req, res) => {
      res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache");

      const emit = (payload: Record<string, unknown>) => {
        if (!res.writableEnded) {
          res.write(`${JSON.stringify(payload)}\n`);
        }
      };

      let tempFilePath: string | null = null;
      let uploadedFileName: string | null = null;

      try {
        if (!process.env.GEMINI_API_KEY) {
          emit({
            stage: "failed",
            error: "GEMINI_API_KEY is not configured in Settings > Secrets.",
          });
          res.end();
          return;
        }

        const rawBuffer = Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.alloc(0);
        if (rawBuffer.length === 0) {
          emit({
            stage: "failed",
            error: "No audio payload received for transcription.",
          });
          res.end();
          return;
        }
        if (rawBuffer.length > MAX_TRANSCRIBE_BYTES) {
          emit({
            stage: "failed",
            error: "Audio exceeds the 50 MB server transcription limit.",
          });
          res.end();
          return;
        }

        const headerMime = String(req.headers["x-mime-type"] || "");
        const fileName = decodeURIComponent(
          String(req.headers["x-file-name"] || "audio.mp3"),
        );
        const durationHint = Number(req.headers["x-duration-seconds"] || 0);
        const mimeType = normalizeMimeType(headerMime, fileName);

        const allowed = ALLOWED_MEDIA_MIME_PREFIXES.some((prefix) =>
          mimeType.startsWith(prefix),
        );
        if (!allowed) {
          emit({
            stage: "failed",
            error: `Unsupported media type (${mimeType}). Upload MP3, M4A, WAV, OGG, FLAC, WEBM, or MP4.`,
          });
          res.end();
          return;
        }

        emit({
          stage: "extracting",
          message: mimeType.startsWith("video/")
            ? "Preparing video audio track for speech recognition..."
            : "Preparing audio stream for speech recognition...",
        });

        let mediaPart:
          | { inlineData: { mimeType: string; data: string } }
          | { fileData: { fileUri: string; mimeType: string } };

        if (
          rawBuffer.length > 10 * 1024 * 1024 ||
          mimeType.startsWith("video/")
        ) {
          const ext =
            path.extname(fileName).replace(/[^a-zA-Z0-9.]/g, "") || ".bin";
          await fs.promises.mkdir(runtimeConfig.mediaTempDir, {
            recursive: true,
          });
          tempFilePath = path.join(
            runtimeConfig.mediaTempDir,
            `nihongo_${crypto.randomUUID()}${ext}`,
          );
          await fs.promises.writeFile(tempFilePath, rawBuffer);

          const uploaded = await ai.files.upload({
            file: tempFilePath,
            config: { mimeType },
          });
          uploadedFileName = uploaded.name ?? null;

          let currentFile = uploaded;
          let attempts = 0;
          while (currentFile.state === "PROCESSING" && attempts < 25) {
            await new Promise((r) => setTimeout(r, 1200));
            currentFile = await ai.files.get({ name: currentFile.name! });
            attempts += 1;
          }
          if (currentFile.state === "FAILED" || !currentFile.uri) {
            throw new Error(
              "Media processing failed on the Gemini Files service.",
            );
          }
          mediaPart = {
            fileData: {
              fileUri: currentFile.uri,
              mimeType: currentFile.mimeType || mimeType,
            },
          };
        } else {
          mediaPart = {
            inlineData: {
              mimeType,
              data: rawBuffer.toString("base64"),
            },
          };
        }

        emit({
          stage: "transcribing",
          message: "Transcribing spoken Japanese with real timing offsets...",
        });

        // Step 1: Dedicated speech transcription model (with transient fallback to Pass 2)
        let rawTranscriptText = "";
        try {
          const transcribeResp = await withGeminiRetry(() =>
            v1betaAi.models.generateContent({
              model: "gemini-3.5-transcribe",
              contents: {
                parts: [
                  mediaPart,
                  {
                    text: "Transcribe all spoken Japanese in this audio accurately. Break into natural spoken sentences and include start and end timestamps in seconds for each sentence in the format [start_sec - end_sec] Japanese sentence.",
                  },
                ],
              },
            }),
          );
          rawTranscriptText = (transcribeResp.text || "").trim();
        } catch (pass1Err) {
          const msg =
            pass1Err instanceof Error ? pass1Err.message : String(pass1Err);
          const canFallback =
            msg.includes("429") ||
            msg.includes("RESOURCE_EXHAUSTED") ||
            msg.includes("503") ||
            msg.includes("UNAVAILABLE") ||
            msg.includes("500") ||
            msg.includes("INTERNAL");
          if (!canFallback) {
            throw pass1Err;
          }
        }

        emit({
          stage: "translating",
          message: "Generating Hiragana, Romaji, and Burmese translations...",
        });

        // Step 2: Multimodal timestamped sentence segmentation + Hiragana/Romaji/Burmese alignment
        const durationInstruction =
          durationHint > 0
            ? `The total media duration is approximately ${durationHint.toFixed(1)} seconds. Keep all timestamps accurately within 0.0 to ${durationHint.toFixed(1)} seconds.`
            : "Keep all timestamps accurately matched to the spoken audio.";

        const buildTranscribePass2 = (modelName: string) => ({
          model: modelName,
          contents: {
            parts: [
              mediaPart,
              {
                text: [
                  "Listen directly to the audio and verify against this verbatim Japanese transcript:",
                  rawTranscriptText ||
                    "(No text returned from first pass; transcribe directly from audio.)",
                  "",
                  durationInstruction,
                  "Segment the Japanese speech into natural spoken sentences with exact startTime and endTime in seconds.",
                  "Do NOT divide total duration equally—use the real spoken start and end times from the audio.",
                  "For every sentence provide:",
                  "- sentenceId (s001, s002, ...)",
                  "- japanese (natural Japanese with Kanji/Kana)",
                  "- hiragana (full Hiragana reading of the sentence)",
                  "- romaji (clean Hepburn Romaji)",
                  "- burmese (natural, accurate Burmese translation)",
                  "- startTime (number in seconds)",
                  "- endTime (number in seconds, strictly greater than startTime)",
                  "- confidence (number between 0 and 1)",
                ].join("\n"),
              },
            ],
          },
          config: {
            ...(modelName.startsWith("gemini-4")
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : {}),
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  sentenceId: { type: Type.STRING },
                  japanese: { type: Type.STRING },
                  hiragana: { type: Type.STRING },
                  romaji: { type: Type.STRING },
                  burmese: { type: Type.STRING },
                  startTime: { type: Type.NUMBER },
                  endTime: { type: Type.NUMBER },
                  confidence: { type: Type.NUMBER },
                },
                required: [
                  "sentenceId",
                  "japanese",
                  "hiragana",
                  "romaji",
                  "burmese",
                  "startTime",
                  "endTime",
                ],
              },
            },
          },
        });

        let structuredResp;
        try {
          structuredResp = await withGeminiRetry(() =>
            ai.models.generateContent(
              buildTranscribePass2("gemini-4-hydrogen"),
            ),
          );
        } catch (pass2Err) {
          const msg =
            pass2Err instanceof Error ? pass2Err.message : String(pass2Err);
          const canFallback =
            msg.includes("429") ||
            msg.includes("RESOURCE_EXHAUSTED") ||
            msg.includes("503") ||
            msg.includes("UNAVAILABLE") ||
            msg.includes("500") ||
            msg.includes("INTERNAL");
          if (!canFallback) {
            throw pass2Err;
          }
          structuredResp = await withGeminiRetry(() =>
            ai.models.generateContent(
              buildTranscribePass2("gemini-3.5-flash-lite"),
            ),
          );
        }

        emit({
          stage: "synchronizing",
          message: "Synchronizing sentence timeline with audio player...",
        });

        const parsed = JSON.parse(
          (structuredResp.text || "[]").trim(),
        ) as Array<{
          sentenceId?: string;
          japanese?: string;
          hiragana?: string;
          romaji?: string;
          burmese?: string;
          startTime?: number;
          endTime?: number;
          confidence?: number;
        }>;

        if (!Array.isArray(parsed) || parsed.length === 0) {
          emit({
            stage: "failed",
            error:
              "No recognizable Japanese speech segments were detected in this file. Try clearer speech audio.",
          });
          res.end();
          return;
        }

        let prevEnd = 0;
        const sanitized = parsed
          .filter(
            (item) =>
              item && typeof item.japanese === "string" && item.japanese.trim(),
          )
          .map((item, idx) => {
            const rawStart = Number(item.startTime);
            const rawEnd = Number(item.endTime);
            const startTime = Number.isFinite(rawStart)
              ? Math.max(prevEnd, Math.max(0, rawStart))
              : prevEnd;
            const endTime =
              Number.isFinite(rawEnd) && rawEnd > startTime
                ? rawEnd
                : startTime + 1.5;
            prevEnd = endTime;

            return {
              sentenceId:
                item.sentenceId || `s${String(idx + 1).padStart(3, "0")}`,
              japanese: item.japanese!.trim(),
              hiragana: (item.hiragana || item.japanese || "").trim(),
              romaji: (item.romaji || "").trim(),
              burmese: (item.burmese || "").trim(),
              startTime: Number(startTime.toFixed(2)),
              endTime: Number(endTime.toFixed(2)),
              confidence:
                typeof item.confidence === "number" &&
                Number.isFinite(item.confidence)
                  ? Math.max(0, Math.min(1, Number(item.confidence.toFixed(2))))
                  : undefined,
            };
          });

        emit({
          stage: "completed",
          sentences: sanitized,
        });
        res.end();
      } catch (err) {
        emit({
          stage: "failed",
          error: getFriendlyGeminiError(err),
        });
        res.end();
      } finally {
        if (tempFilePath) {
          fs.promises.unlink(tempFilePath).catch(() => {});
        }
        if (uploadedFileName) {
          ai.files.delete({ name: uploadedFileName }).catch(() => {});
        }
      }
    },
  );

  // Multimodal Speaking Audio Pronunciation & Grammar Evaluation
  app.post(
    "/api/speaking/evaluate",
    express.raw({ type: "*/*", limit: "15mb" }),
    async (req, res) => {
      try {
        if (!process.env.GEMINI_API_KEY) {
          res.status(503).json({
            error: "GEMINI_API_KEY is not configured in Settings > Secrets.",
          });
          return;
        }

        const audioBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        if (audioBuf.length === 0) {
          res
            .status(400)
            .json({ error: "No recorded audio payload received." });
          return;
        }
        if (audioBuf.length > 15 * 1024 * 1024) {
          res
            .status(413)
            .json({ error: "Recorded audio exceeds 15 MB limit." });
          return;
        }

        const safeDecode = (val: unknown) => {
          if (typeof val !== "string" || !val) return "";
          try {
            return decodeURIComponent(val).trim();
          } catch {
            return val.trim();
          }
        };

        const targetJapanese = safeDecode(req.headers["x-target-japanese"]);
        const recognizedText = safeDecode(req.headers["x-recognized-text"]);
        const learnerLevel =
          safeDecode(req.headers["x-level"]) || "Intermediate";
        const rawMime = String(req.headers["x-mime-type"] || "audio/webm");
        const mimeType = normalizeMimeType(rawMime, "recording.webm");

        if (!targetJapanese) {
          res.status(400).json({ error: "Missing target Japanese sentence." });
          return;
        }
        if (targetJapanese.length > 2000 || recognizedText.length > 2000) {
          res.status(400).json({
            error: "Target sentence text exceeds maximum allowed length.",
          });
          return;
        }

        const audioPart = {
          inlineData: {
            mimeType,
            data: audioBuf.toString("base64"),
          },
        };

        const buildEvalRequest = (modelName: string) => ({
          model: modelName,
          contents: {
            parts: [
              audioPart,
              {
                text: [
                  "You are a supportive native Japanese pronunciation and speaking coach for a Burmese-speaking learner.",
                  `Learner level: ${learnerLevel}.`,
                  `Target Japanese sentence: "${targetJapanese}"`,
                  recognizedText
                    ? `Browser speech-recognition hint (may be imprecise): "${recognizedText}"`
                    : "",
                  "",
                  "Listen carefully to the learner audio recording directly.",
                  "Evaluate honestly without inventing numerical percentages or fake scores.",
                  "Return structured feedback:",
                  "- heardJapanese: What the learner actually said in Japanese characters (Kanji/Kana). If no speech or unintelligible, state honestly.",
                  "- heardHiragana: Full Hiragana reading of what was heard.",
                  '- matchLevel: One of "accurate", "close", or "needs_practice".',
                  "- pronunciationFeedback: Specific phonetic advice on clarity, long vowels (ー), double consonants (っ), pitch/cadence, or mora timing.",
                  "- grammarFeedback: Notes on particle usage, conjugation, or polite vs casual register compared to the target.",
                  "- naturalSuggestion: A helpful natural phrasing alternative in Japanese (or the cleanest native reading of the target phrase).",
                  "- burmeseExplanation: Concise, encouraging coaching tips in natural Burmese explaining what sounded good and what to adjust next.",
                ]
                  .filter(Boolean)
                  .join("\n"),
              },
            ],
          },
          config: {
            ...(modelName.startsWith("gemini-4")
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : {}),
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                heardJapanese: { type: Type.STRING },
                heardHiragana: { type: Type.STRING },
                matchLevel: { type: Type.STRING },
                pronunciationFeedback: { type: Type.STRING },
                grammarFeedback: { type: Type.STRING },
                naturalSuggestion: { type: Type.STRING },
                burmeseExplanation: { type: Type.STRING },
              },
              required: [
                "heardJapanese",
                "heardHiragana",
                "matchLevel",
                "pronunciationFeedback",
                "grammarFeedback",
                "naturalSuggestion",
                "burmeseExplanation",
              ],
            },
          },
        });

        let evalResp;
        try {
          evalResp = await withGeminiRetry(() =>
            ai.models.generateContent(buildEvalRequest("gemini-4-hydrogen")),
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const canFallback =
            msg.includes("429") ||
            msg.includes("RESOURCE_EXHAUSTED") ||
            msg.includes("503") ||
            msg.includes("UNAVAILABLE");
          if (!canFallback) throw err;
          evalResp = await withGeminiRetry(() =>
            ai.models.generateContent(
              buildEvalRequest("gemini-3.5-flash-lite"),
            ),
          );
        }

        const parsed = JSON.parse((evalResp.text || "{}").trim()) as {
          heardJapanese?: string;
          heardHiragana?: string;
          matchLevel?: string;
          pronunciationFeedback?: string;
          grammarFeedback?: string;
          naturalSuggestion?: string;
          burmeseExplanation?: string;
        };

        const rawMatch = (parsed.matchLevel || "").toLowerCase();
        const matchLevel =
          rawMatch === "accurate" ||
          rawMatch === "close" ||
          rawMatch === "needs_practice"
            ? rawMatch
            : "close";

        res.json({
          heardJapanese: (parsed.heardJapanese || "").trim(),
          heardHiragana: (parsed.heardHiragana || "").trim(),
          matchLevel,
          pronunciationFeedback: (parsed.pronunciationFeedback || "").trim(),
          grammarFeedback: (parsed.grammarFeedback || "").trim(),
          naturalSuggestion: (parsed.naturalSuggestion || "").trim(),
          burmeseExplanation: (parsed.burmeseExplanation || "").trim(),
        });
      } catch (err) {
        res.status(500).json({ error: getFriendlyGeminiError(err) });
      }
    },
  );

  // Text / Offline-Mic AI Kaiwa Turn + Grammar Coaching
  app.post(
    "/api/kaiwa/chat",
    express.json({ limit: "128kb" }),
    async (req, res) => {
      try {
        if (!process.env.GEMINI_API_KEY) {
          res.status(503).json({
            error: "GEMINI_API_KEY is not configured in Settings > Secrets.",
          });
          return;
        }

        const mode =
          typeof req.body?.mode === "string"
            ? req.body.mode
            : "Free Conversation";
        const level =
          typeof req.body?.level === "string" ? req.body.level : "Intermediate";
        const message =
          typeof req.body?.message === "string" ? req.body.message.trim() : "";
        const rawHistory: unknown[] = Array.isArray(req.body?.history)
          ? req.body.history
          : [];

        if (!message) {
          res.status(400).json({ error: "Message text is required." });
          return;
        }
        if (message.length > 4000 || mode.length > 100 || level.length > 60) {
          res.status(400).json({
            error: "Chat payload exceeds maximum allowed field length.",
          });
          return;
        }

        const recentHistory = rawHistory
          .slice(-10)
          .filter(
            (item: unknown): item is { role: string; japanese: string } =>
              Boolean(item) &&
              typeof (item as { role?: unknown }).role === "string" &&
              typeof (item as { japanese?: unknown }).japanese === "string",
          )
          .map(
            (h: { role: string; japanese: string }) =>
              `${h.role === "user" ? "Learner" : "Sensei"}: ${h.japanese}`,
          )
          .join("\n");

        const buildChatRequest = (modelName: string) => ({
          model: modelName,
          contents: [
            buildKaiwaSystemInstruction(mode, level),
            "",
            recentHistory ? `Recent conversation:\n${recentHistory}\n` : "",
            `Learner's latest message: ${message}`,
            "",
            "Respond in-character as Sensei and also provide learning aids as JSON:",
            "- japanese: Sensei reply in natural Japanese (1-3 sentences, ending with a natural follow-up question when appropriate).",
            "- hiragana: Full Hiragana reading of Sensei reply.",
            "- romaji: Clean Hepburn Romaji of Sensei reply.",
            "- burmese: Natural Burmese translation of Sensei reply.",
            '- grammarNote: If the learner message had a grammar/particle/register mistake or awkwardness, explain gently in Burmese/Japanese; otherwise empty string "".',
            '- naturalSuggestion: If the learner message could be phrased more naturally in Japanese, provide that Japanese phrasing; otherwise empty string "".',
            "- userHiragana: Hiragana reading of the learner message.",
            "- userRomaji: Hepburn Romaji of the learner message.",
            "- userBurmese: Natural Burmese meaning of the learner message.",
          ]
            .filter(Boolean)
            .join("\n"),
          config: {
            ...(modelName.startsWith("gemini-4")
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : {}),
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                japanese: { type: Type.STRING },
                hiragana: { type: Type.STRING },
                romaji: { type: Type.STRING },
                burmese: { type: Type.STRING },
                grammarNote: { type: Type.STRING },
                naturalSuggestion: { type: Type.STRING },
                userHiragana: { type: Type.STRING },
                userRomaji: { type: Type.STRING },
                userBurmese: { type: Type.STRING },
              },
              required: ["japanese", "hiragana", "romaji", "burmese"],
            },
          },
        });

        let chatResp;
        try {
          chatResp = await withGeminiRetry(() =>
            ai.models.generateContent(buildChatRequest("gemini-4-hydrogen")),
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const canFallback =
            msg.includes("429") ||
            msg.includes("RESOURCE_EXHAUSTED") ||
            msg.includes("503") ||
            msg.includes("UNAVAILABLE");
          if (!canFallback) throw err;
          chatResp = await withGeminiRetry(() =>
            ai.models.generateContent(
              buildChatRequest("gemini-3.5-flash-lite"),
            ),
          );
        }

        const parsed = JSON.parse((chatResp.text || "{}").trim()) as Record<
          string,
          unknown
        >;
        res.json({
          japanese:
            typeof parsed.japanese === "string" ? parsed.japanese.trim() : "",
          hiragana:
            typeof parsed.hiragana === "string" ? parsed.hiragana.trim() : "",
          romaji: typeof parsed.romaji === "string" ? parsed.romaji.trim() : "",
          burmese:
            typeof parsed.burmese === "string" ? parsed.burmese.trim() : "",
          grammarNote:
            typeof parsed.grammarNote === "string"
              ? parsed.grammarNote.trim()
              : "",
          naturalSuggestion:
            typeof parsed.naturalSuggestion === "string"
              ? parsed.naturalSuggestion.trim()
              : "",
          userHiragana:
            typeof parsed.userHiragana === "string"
              ? parsed.userHiragana.trim()
              : "",
          userRomaji:
            typeof parsed.userRomaji === "string"
              ? parsed.userRomaji.trim()
              : "",
          userBurmese:
            typeof parsed.userBurmese === "string"
              ? parsed.userBurmese.trim()
              : "",
        });
      } catch (err) {
        res.status(500).json({ error: getFriendlyGeminiError(err) });
      }
    },
  );

  // Extract Key Japanese Vocabulary Items from a Transcript Sentence
  app.post(
    "/api/vocab/extract",
    express.json({ limit: "32kb" }),
    async (req, res) => {
      try {
        if (!process.env.GEMINI_API_KEY) {
          res.status(503).json({
            error: "GEMINI_API_KEY is not configured in Settings > Secrets.",
          });
          return;
        }

        const language = req.body?.language === "en" ? "en" : "ja";
        const japanese =
          typeof req.body?.japanese === "string"
            ? req.body.japanese.trim()
            : "";
        const burmese =
          typeof req.body?.burmese === "string" ? req.body.burmese.trim() : "";
        if (!japanese) {
          res.status(400).json({ error: "Missing Japanese sentence." });
          return;
        }
        if (japanese.length > 4000 || burmese.length > 4000) {
          res
            .status(400)
            .json({ error: "Sentence text exceeds maximum allowed length." });
          return;
        }

        const buildExtractRequest = (modelName: string) => ({
          model: modelName,
          contents: [
            language === "en"
              ? "Extract up to 6 useful English vocabulary words or expressions from this English sentence for a Burmese-speaking learner."
              : "Extract up to 6 useful vocabulary words or expressions from this Japanese sentence for a Burmese-speaking Japanese learner.",
            `Sentence: ${japanese}`,
            burmese ? `Context translation: ${burmese}` : "",
            language === "en"
              ? "Return base form, leave Hiragana and Romaji empty, provide concise Burmese and English meanings, and use an appropriate learner level mapped to N5-N1."
              : "Return dictionary/base form where appropriate along with Hiragana reading, Hepburn Romaji, concise Burmese meaning, concise English meaning, and JLPT level (N5, N4, N3, N2, or N1).",
          ]
            .filter(Boolean)
            .join("\n"),
          config: {
            ...(modelName.startsWith("gemini-4")
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : {}),
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  word: { type: Type.STRING },
                  hiragana: { type: Type.STRING },
                  romaji: { type: Type.STRING },
                  burmeseMeaning: { type: Type.STRING },
                  englishMeaning: { type: Type.STRING },
                  jlptLevel: { type: Type.STRING },
                },
                required: [
                  "word",
                  "hiragana",
                  "romaji",
                  "burmeseMeaning",
                  "jlptLevel",
                ],
              },
            },
          },
        });

        let extractResp;
        try {
          extractResp = await withGeminiRetry(() =>
            ai.models.generateContent(buildExtractRequest("gemini-4-hydrogen")),
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const canFallback =
            msg.includes("429") ||
            msg.includes("RESOURCE_EXHAUSTED") ||
            msg.includes("503") ||
            msg.includes("UNAVAILABLE");
          if (!canFallback) throw err;
          extractResp = await withGeminiRetry(() =>
            ai.models.generateContent(
              buildExtractRequest("gemini-3.5-flash-lite"),
            ),
          );
        }

        const parsed = JSON.parse((extractResp.text || "[]").trim()) as Array<{
          word?: string;
          hiragana?: string;
          romaji?: string;
          burmeseMeaning?: string;
          englishMeaning?: string;
          jlptLevel?: string;
        }>;

        const validLevels = new Set(["N5", "N4", "N3", "N2", "N1"]);
        const items = (Array.isArray(parsed) ? parsed : [])
          .filter((it) => it && typeof it.word === "string" && it.word.trim())
          .slice(0, 6)
          .map((it) => ({
            word: it.word!.trim(),
            hiragana: (it.hiragana || "").trim(),
            romaji: (it.romaji || "").trim(),
            burmeseMeaning: (it.burmeseMeaning || "").trim(),
            englishMeaning: (it.englishMeaning || "").trim(),
            jlptLevel: validLevels.has(String(it.jlptLevel || "").toUpperCase())
              ? (String(it.jlptLevel).toUpperCase() as
                  | "N5"
                  | "N4"
                  | "N3"
                  | "N2"
                  | "N1")
              : ("N4" as const),
          }));

        res.json({ items });
      } catch (err) {
        res.status(500).json({ error: getFriendlyGeminiError(err) });
      }
    },
  );

  // Enrich live Kaiwa Japanese turn with Hiragana, Romaji, Burmese translation & optional coaching notes
  app.post(
    "/api/kaiwa/enrich",
    express.json({ limit: "64kb" }),
    async (req, res) => {
      try {
        if (!process.env.GEMINI_API_KEY) {
          res.status(503).json({
            error: "GEMINI_API_KEY is not configured in Settings > Secrets.",
          });
          return;
        }

        const japanese =
          typeof req.body?.japanese === "string"
            ? req.body.japanese.trim()
            : "";
        const speaker = req.body?.speaker === "user" ? "user" : "assistant";
        const level =
          typeof req.body?.level === "string" ? req.body.level : "Intermediate";
        if (!japanese) {
          res.status(400).json({ error: "Missing Japanese text." });
          return;
        }
        if (japanese.length > 4000 || level.length > 60) {
          res
            .status(400)
            .json({ error: "Utterance text exceeds maximum allowed length." });
          return;
        }

        const response = await withGeminiRetry(() =>
          ai.models.generateContent({
            model: "gemini-4-hydrogen",
            contents: [
              `Analyze this Japanese conversational line (${speaker}, level: ${level}) and return Hiragana reading, Hepburn Romaji, and natural Burmese translation.`,
              speaker === "user"
                ? 'Also include grammarNote (brief coaching tip in Burmese if there is a particle/grammar/naturalness slip, otherwise "") and naturalSuggestion (more natural Japanese phrasing if helpful, otherwise "").'
                : 'Set grammarNote and naturalSuggestion to "" unless highlighting a key useful phrase.',
              `Text: ${japanese}`,
            ].join("\n"),
            config: {
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  hiragana: { type: Type.STRING },
                  romaji: { type: Type.STRING },
                  burmese: { type: Type.STRING },
                  grammarNote: { type: Type.STRING },
                  naturalSuggestion: { type: Type.STRING },
                },
                required: ["hiragana", "romaji", "burmese"],
              },
            },
          }),
        );

        const parsed = JSON.parse((response.text || "{}").trim());
        res.json({
          hiragana: parsed.hiragana || "",
          romaji: parsed.romaji || "",
          burmese: parsed.burmese || "",
          grammarNote: parsed.grammarNote || "",
          naturalSuggestion: parsed.naturalSuggestion || "",
        });
      } catch (err) {
        res.status(500).json({ error: getFriendlyGeminiError(err) });
      }
    },
  );

  // Safe YouTube title lookup via official YouTube oEmbed
  app.get("/api/youtube/metadata", async (req, res) => {
    const rawUrl = typeof req.query.url === "string" ? req.query.url : "";
    const yt = parseCanonicalYouTubeUrl(rawUrl);
    if (!yt) {
      res.status(400).json({ error: "Invalid YouTube URL." });
      return;
    }
    try {
      const title = await fetchSafeYouTubeOEmbedTitle(yt.canonicalUrl);
      res.json({
        videoId: yt.videoId,
        canonicalUrl: yt.canonicalUrl,
        title,
      });
    } catch (error) {
      if (error instanceof YouTubeMetadataError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      res.status(502).json({
        error: "Unable to retrieve YouTube metadata.",
        code: "YOUTUBE_METADATA_ERROR",
      });
    }
  });

  const youtubeSubtitleService = new YoutubeSubtitleService({
    executablePath: process.env.YT_DLP_PATH,
    timeoutMs: process.env.YT_DLP_TIMEOUT,
    maxConcurrent: process.env.YT_DLP_MAX_CONCURRENT,
    tempDir: process.env.YT_DLP_TEMP_DIR,
    forbiddenTempDirs: [
      path.join(runtimeConfig.mediaTempDir, "nihongo_studio_media"),
      path.join(runtimeConfig.mediaTempDir, "nihongo_studio_jobs"),
    ],
  });
  app.post(
    "/api/listening-studio/youtube/subtitles",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      const onResponseClose = () => {
        if (!res.writableEnded) abort();
      };
      req.once("aborted", abort);
      res.once("close", onResponseClose);
      try {
        const result = await youtubeSubtitleService.extract(
          {
            url: req.body?.url,
            captionType: req.body?.captionType,
            language: req.body?.language,
            languages: req.body?.languages,
          },
          controller.signal,
        );
        if (!res.writableEnded) res.json(result);
      } catch (error) {
        if (controller.signal.aborted) {
          if (!res.writableEnded) res.end();
          return;
        }
        if (error instanceof YoutubeSubtitleError) {
          if (error.retryAfterSeconds) {
            res.setHeader("Retry-After", String(error.retryAfterSeconds));
          }
          res.status(error.status).json({
            error: error.message,
            code: error.code,
            ...(error.details ? { details: error.details } : {}),
          });
          return;
        }
        res.status(500).json({ error: "Unable to extract subtitles.", code: "INTERNAL_ERROR" });
      } finally {
        req.off("aborted", abort);
        res.off("close", onResponseClose);
      }
    },
  );

  const subtitleTranslationModel = process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite";
  const subtitleTranslationApiVersion = "sdk-default";
  let subtitleTranslationSdkVersion: string | undefined;
  try {
    const sdkPackage = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, "node_modules", "@google", "genai", "package.json"),
        "utf8",
      ),
    ) as { version?: unknown };
    if (typeof sdkPackage.version === "string" && /^[\d.]+$/.test(sdkPackage.version)) {
      subtitleTranslationSdkVersion = sdkPackage.version;
    }
  } catch {
    // SDK metadata is optional in bundled deployments.
  }
  console.error(`[subtitle-translation-config] ${JSON.stringify({
    model: subtitleTranslationModel.replace(/[^A-Za-z0-9_.:/-]/g, "_").slice(0, 128),
    apiVersion: subtitleTranslationApiVersion,
    sdkVersion: subtitleTranslationSdkVersion,
  })}`);

  const subtitleTranslationService = new SubtitleTranslationService({
    ai,
    model: subtitleTranslationModel,
    hasApiKey: () => Boolean(process.env.GEMINI_API_KEY?.trim()),
    onDiagnostic: (event) => {
      const {
        stage,
        code,
        elapsedMs,
        overallElapsedMs,
        attempt,
        attemptElapsedMs,
        remainingMs,
        providerStatus,
        providerErrorName,
        providerErrorCode,
        category,
        causeCategory,
      } = event;
      console.error(`[subtitle-translation] ${JSON.stringify({
        stage,
        code,
        elapsedMs,
        overallElapsedMs,
        attempt,
        attemptElapsedMs,
        remainingMs,
        providerStatus,
        providerErrorName,
        providerErrorCode,
        category,
        causeCategory,
      })}`);
    },
  });
  app.use(
    createSubtitleTranslationRouter({
      service: subtitleTranslationService,
    }),
  );

  // Enrich uploaded SRT/VTT/TXT Japanese sentences with Hiragana, Romaji, and Burmese
  app.post(
    "/api/translate-sentences",
    express.json({ limit: "512kb" }),
    async (req, res) => {
      try {
        if (!process.env.GEMINI_API_KEY) {
          res.status(503).json({
            error: "GEMINI_API_KEY is not configured in Settings > Secrets.",
          });
          return;
        }

        const language = req.body?.language === "en" ? "en" : "ja";
        const inputList = Array.isArray(req.body?.sentences)
          ? req.body.sentences
          : [];
        const sanitized: Array<{ id: string; japanese: string }> = inputList
          .filter(
            (item: unknown): item is { id: string; japanese: string } =>
              Boolean(item) &&
              typeof (item as { id?: unknown }).id === "string" &&
              typeof (item as { japanese?: unknown }).japanese === "string" &&
              (item as { japanese: string }).japanese.trim().length > 0,
          )
          .slice(0, 250);

        if (sanitized.length === 0) {
          res
            .status(400)
            .json({ error: "No valid Japanese subtitle sentences provided." });
          return;
        }

        const resultsById = new Map<
          string,
          {
            id: string;
            hiragana: string;
            romaji: string;
            burmese: string;
          }
        >();
        const CHUNK_SIZE = 35;
        const MAX_CONCURRENT_BATCHES = 2;
        const chunks = Array.from(
          { length: Math.ceil(sanitized.length / CHUNK_SIZE) },
          (_, index) =>
            sanitized.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
        );

        // Run only two batches at once to reduce sequential wait time without
        // creating an aggressive burst against Gemini quotas.
        for (let i = 0; i < chunks.length; i += MAX_CONCURRENT_BATCHES) {
          const batchResults = await Promise.all(
            chunks.slice(i, i + MAX_CONCURRENT_BATCHES).map(async (chunk) => {
              const expectedIds = new Set(chunk.map((sentence) => sentence.id));
              const resp = await withGeminiRetry(() =>
                ai.models.generateContent({
                  model: "gemini-3.5-flash-lite",
                  contents: [
                    language === "en"
                      ? "For every English sentence below, provide a natural Burmese translation. Return empty strings for hiragana and romaji."
                      : "For every Japanese sentence below, provide full Hiragana reading, clean Hepburn Romaji, and natural Burmese translation.",
                    "Preserve each item id exactly.",
                    JSON.stringify(chunk),
                  ].join("\n\n"),
                  config: {
                    thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
                    responseMimeType: "application/json",
                    responseSchema: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          id: { type: Type.STRING },
                          hiragana: { type: Type.STRING },
                          romaji: { type: Type.STRING },
                          burmese: { type: Type.STRING },
                        },
                        required: ["id", "hiragana", "romaji", "burmese"],
                      },
                    },
                  },
                }),
              );

              const parsed = JSON.parse((resp.text || "[]").trim()) as Array<{
                id?: string;
                hiragana?: string;
                romaji?: string;
                burmese?: string;
              }>;
              const batchMap = new Map<
                string,
                {
                  id: string;
                  hiragana: string;
                  romaji: string;
                  burmese: string;
                }
              >();
              for (const item of parsed) {
                if (
                  item.id &&
                  expectedIds.has(item.id) &&
                  !batchMap.has(item.id)
                ) {
                  batchMap.set(item.id, {
                    id: item.id,
                    hiragana: (item.hiragana || "").trim(),
                    romaji: (item.romaji || "").trim(),
                    burmese: (item.burmese || "").trim(),
                  });
                }
              }
              if (batchMap.size !== chunk.length) {
                throw new Error(
                  "Gemini returned an incomplete subtitle translation batch.",
                );
              }
              return [...batchMap.values()];
            }),
          );
          for (const batch of batchResults) {
            for (const item of batch) resultsById.set(item.id, item);
          }
        }

        res.json({
          sentences: sanitized.map((sentence) => resultsById.get(sentence.id)!),
        });
      } catch (err) {
        res.status(500).json({ error: getFriendlyGeminiError(err) });
      }
    },
  );

  // WebSocket Server for Real-Time Gemini Live API Kaiwa
  const MAX_WS_FRAME_BYTES = 256 * 1024;
  const MAX_WS_AUDIO_DATA_BYTES = 128 * 1024;
  const MAX_WS_MESSAGES_PER_SECOND = 20;
  const MAX_WS_CONNECTION_DURATION_MS = 2 * 60 * 60 * 1000;
  const MAX_WS_SESSION_DURATION_MS = 60 * 60 * 1000;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_FRAME_BYTES,
  });
  const wsConnectionLimiter = new SlidingWindowRateLimiter({
    windowMs: 5 * 60 * 1000,
    maxAttempts: 12,
  });
  const wsStartIpLimiter = new SlidingWindowRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxAttempts: 20,
  });
  const wsStartUserLimiter = new SlidingWindowRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxAttempts: 30,
  });
  const wsContexts = new WeakMap<
    WebSocket,
    { clientIp: string; userId: string | null; sessionTokenHash: string | null }
  >();

  const getWebSocketClientIp = (request: http.IncomingMessage): string => {
    const remoteAddress = request.socket.remoteAddress || "unknown";
    const rawForwarded = request.headers["x-forwarded-for"];
    const forwarded =
      typeof rawForwarded === "string"
        ? rawForwarded
            .split(",")
            .map((part) => part.trim())
            .filter(Boolean)
        : [];
    const trustedHops = runtimeConfig.trustProxyHops;
    if (trustedHops < 1 || forwarded.length < trustedHops) {
      return remoteAddress;
    }
    return (
      forwarded[Math.max(0, forwarded.length - trustedHops)] || remoteAddress
    );
  };

  server.on("upgrade", (request, socket, head) => {
    void (async () => {
      const rejectUpgrade = (status: number, message: string) => {
        if (socket.destroyed) return;
        socket.write(
          `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`,
        );
        socket.destroy();
      };

      let reqUrl: URL;
      try {
        reqUrl = new URL(
          request.url || "/",
          `http://${request.headers.host || "localhost"}`,
        );
      } catch {
        rejectUpgrade(400, "Bad Request");
        return;
      }
      if (reqUrl.pathname !== "/ws/kaiwa-live") {
        rejectUpgrade(404, "Not Found");
        return;
      }

      const originHeader =
        typeof request.headers.origin === "string"
          ? request.headers.origin
          : undefined;
      const forwardedProtocol =
        runtimeConfig.trustProxyHops > 0
          ? String(request.headers["x-forwarded-proto"] || "")
              .split(",")[0]
              .trim()
              .toLowerCase()
          : "";
      const requestProtocol = forwardedProtocol
        ? `${forwardedProtocol}:`
        : (request.socket as unknown as { encrypted?: boolean }).encrypted
          ? "https:"
          : "http:";
      if (
        !isOriginAllowed(
          originHeader,
          request.headers.host,
          runtimeConfig,
          requestProtocol,
        )
      ) {
        rejectUpgrade(403, "Forbidden");
        return;
      }

      const clientIp = getWebSocketClientIp(request);
      const connectionRate = wsConnectionLimiter.consume(
        `ws-connect:${clientIp}`,
      );
      if (!connectionRate.allowed) {
        rejectUpgrade(429, "Too Many Requests");
        return;
      }

      const { rawToken } = extractSessionCredentials(
        request as unknown as express.Request,
      );
      const session = await resolveOptionalWebSocketSession(rawToken, authRepo);
      if (session.status === "invalid") {
        rejectUpgrade(401, "Unauthorized");
        return;
      }
      if (session.status === "unavailable") {
        rejectUpgrade(503, "Service Unavailable");
        return;
      }
      if (socket.destroyed) return;

      wss.handleUpgrade(request, socket, head, (ws) => {
        wsContexts.set(ws, {
          clientIp,
          userId: session.status === "authenticated" ? session.userId : null,
          sessionTokenHash:
            session.status === "authenticated" && rawToken
              ? hashSessionToken(rawToken)
              : null,
        });
        wss.emit("connection", ws, request);
      });
    })().catch(() => {
      if (!socket.destroyed) {
        socket.write(
          "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n",
        );
        socket.destroy();
      }
    });
  });

  wss.on("connection", (clientWs: WebSocket) => {
    const wsContext = wsContexts.get(clientWs) ?? {
      clientIp: "unknown",
      userId: null,
      sessionTokenHash: null,
    };
    let liveSession: Awaited<ReturnType<typeof v1betaAi.live.connect>> | null =
      null;
    let isClosing = false;
    let connectionDurationTimer: NodeJS.Timeout | null = null;
    let sessionDurationTimer: NodeJS.Timeout | null = null;
    let authSessionCheckTimer: NodeJS.Timeout | null = null;
    const allowIncomingMessage = createWebSocketMessageRateGuard(
      MAX_WS_MESSAGES_PER_SECOND,
      1000,
    );

    const sendJson = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === clientWs.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    const closeLiveSession = () => {
      if (sessionDurationTimer) {
        clearTimeout(sessionDurationTimer);
        sessionDurationTimer = null;
      }
      try {
        liveSession?.close();
      } catch {
        // Ignore close error
      }
      liveSession = null;
    };

    const cleanupSession = () => {
      if (isClosing) return;
      isClosing = true;
      if (connectionDurationTimer) {
        clearTimeout(connectionDurationTimer);
        connectionDurationTimer = null;
      }
      if (authSessionCheckTimer) {
        clearInterval(authSessionCheckTimer);
        authSessionCheckTimer = null;
      }
      closeLiveSession();
    };

    if (wsContext.sessionTokenHash && authRepo) {
      let checkingAuthSession = false;
      authSessionCheckTimer = setInterval(async () => {
        if (checkingAuthSession || isClosing) return;
        checkingAuthSession = true;
        try {
          const lookup = await authRepo!.findSessionByTokenHash(
            wsContext.sessionTokenHash!,
          );
          if (lookup.status !== "valid") {
            cleanupSession();
            if (clientWs.readyState === clientWs.OPEN) {
              clientWs.close(
                1008,
                "Authentication session is no longer valid.",
              );
            }
          }
        } catch {
          cleanupSession();
          if (clientWs.readyState === clientWs.OPEN) {
            clientWs.close(
              1011,
              "Unable to revalidate authentication session.",
            );
          }
        } finally {
          checkingAuthSession = false;
        }
      }, 60_000);
      authSessionCheckTimer.unref();
    }

    connectionDurationTimer = setTimeout(() => {
      cleanupSession();
      if (clientWs.readyState === clientWs.OPEN) {
        clientWs.close(1000, "Connection duration limit reached.");
      }
    }, MAX_WS_CONNECTION_DURATION_MS);
    connectionDurationTimer.unref();

    clientWs.on("message", async (rawData) => {
      try {
        if (!allowIncomingMessage()) {
          sendJson({ type: "error", error: "Message rate limit reached." });
          cleanupSession();
          clientWs.close(1008, "Message rate limit reached.");
          return;
        }

        const rawText = rawData.toString();
        if (Buffer.byteLength(rawText, "utf8") > MAX_WS_FRAME_BYTES) {
          sendJson({ type: "error", error: "WebSocket message is too large." });
          cleanupSession();
          clientWs.close(1009, "Message is too large.");
          return;
        }

        const msg = JSON.parse(rawText) as {
          type?: string;
          mode?: string;
          level?: string;
          voiceName?: string;
          audio?: string;
          text?: string;
        };

        if (
          msg.type === "audio" &&
          (typeof msg.audio !== "string" ||
            Buffer.byteLength(msg.audio, "utf8") > MAX_WS_AUDIO_DATA_BYTES)
        ) {
          sendJson({ type: "error", error: "Audio frame is too large." });
          cleanupSession();
          clientWs.close(1009, "Audio frame is too large.");
          return;
        }

        if (msg.type === "start") {
          const ipStartRate = wsStartIpLimiter.consume(
            `ws-start:${wsContext.clientIp}`,
          );
          const userStartRate = wsContext.userId
            ? wsStartUserLimiter.consume(`ws-user-start:${wsContext.userId}`)
            : { allowed: true, remaining: 0, retryAfterSeconds: 0 };
          if (!ipStartRate.allowed || !userStartRate.allowed) {
            sendJson({
              type: "error",
              error: "Live session rate limit reached.",
            });
            return;
          }

          if (!process.env.GEMINI_API_KEY) {
            sendJson({
              type: "error",
              error: "GEMINI_API_KEY is not configured in Settings > Secrets.",
            });
            return;
          }

          if (liveSession) {
            closeLiveSession();
          }

          const mode = msg.mode || "Free Conversation";
          const level = msg.level || "Intermediate";
          const voiceName = msg.voiceName || "Kore";

          sendJson({ type: "status", status: "connecting" });

          const connectedSession = await v1betaAi.live.connect({
            model: "gemini-4-live",
            config: {
              responseModalities: [Modality.AUDIO],
              inputAudioTranscription: {},
              outputAudioTranscription: {},
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName },
                },
              },
              systemInstruction: buildKaiwaSystemInstruction(mode, level),
            },
            callbacks: {
              onopen: () => {
                sendJson({ type: "status", status: "connected" });
              },
              onmessage: (message: LiveServerMessage) => {
                const content = message.serverContent;

                if (content?.inputTranscription?.text) {
                  sendJson({
                    type: "input_transcript",
                    text: content.inputTranscription.text,
                  });
                }

                if (content?.outputTranscription?.text) {
                  sendJson({
                    type: "output_transcript",
                    text: content.outputTranscription.text,
                  });
                }

                for (const part of content?.modelTurn?.parts ?? []) {
                  if (part.inlineData?.data) {
                    sendJson({
                      type: "audio",
                      audio: part.inlineData.data,
                    });
                  }
                }

                if (content?.interrupted) {
                  sendJson({ type: "interrupted" });
                }

                if (content?.turnComplete) {
                  sendJson({ type: "turn_complete" });
                }
              },
              onerror: (errEvent) => {
                sendJson({
                  type: "error",
                  error: getFriendlyGeminiError(errEvent),
                });
              },
              onclose: () => {
                if (!isClosing) {
                  sendJson({ type: "status", status: "disconnected" });
                }
              },
            },
          });

          if (isClosing || clientWs.readyState !== clientWs.OPEN) {
            try {
              connectedSession.close();
            } catch {
              // Ignore close error
            }
            return;
          }

          liveSession = connectedSession;
          sessionDurationTimer = setTimeout(() => {
            closeLiveSession();
            sendJson({ type: "status", status: "disconnected" });
          }, MAX_WS_SESSION_DURATION_MS);
          sessionDurationTimer.unref();

          // Kick off opening greeting naturally in Japanese
          liveSession.sendRealtimeInput({
            text: `Please greet the learner warmly in Japanese and start the "${mode}" roleplay at ${level} level.`,
          });
          return;
        }

        if (msg.type === "audio" && msg.audio && liveSession) {
          liveSession.sendRealtimeInput({
            audio: {
              data: msg.audio,
              mimeType: "audio/pcm;rate=16000",
            },
          });
          return;
        }

        if (msg.type === "text" && msg.text && liveSession) {
          liveSession.sendRealtimeInput({
            text: msg.text,
          });
          return;
        }

        if (msg.type === "stop") {
          closeLiveSession();
          sendJson({ type: "status", status: "disconnected" });
        }
      } catch (err) {
        sendJson({
          type: "error",
          error: getFriendlyGeminiError(err),
        });
      }
    });

    clientWs.on("close", cleanupSession);
    clientWs.on("error", cleanupSession);
  });

  // Serve Kuromoji IPAdic dictionary binaries as raw octet-stream (no Content-Encoding: gzip)
  // so browser XHR does not auto-gunzip before Kuromoji's BrowserDictionaryLoader runs.
  app.get("/kuromoji-dict/:filename", (req, res) => {
    const safeFile = path.basename(req.params.filename || "");
    if (!/^[a-z0-9_]+\.dat\.gz$/i.test(safeFile)) {
      res.status(404).end();
      return;
    }
    const devPath = path.resolve(__dirname, "public/kuromoji-dict", safeFile);
    const prodPath = path.resolve(__dirname, "dist/kuromoji-dict", safeFile);
    const targetPath = fs.existsSync(devPath) ? devPath : prodPath;
    if (!fs.existsSync(targetPath)) {
      res.status(404).end();
      return;
    }
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.sendFile(targetPath);
  });

  // Return JSON 404 for unknown API routes before SPA fallback
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "API endpoint not found." });
  });

  // Frontend Serving: lazy Vite dev middleware in dev, static dist/ in production
  if (!isProduction) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    const indexHtmlPath = path.join(distDir, "index.html");
    app.use(
      express.static(distDir, {
        index: false,
        maxAge: "7d",
        setHeaders: (res, filePath) => {
          if (filePath.endsWith(".html")) {
            res.setHeader("Cache-Control", "no-cache");
          }
        },
      }),
    );
    app.get("*", (_req, res) => {
      if (!fs.existsSync(indexHtmlPath)) {
        res.status(503).json({
          error:
            'Frontend production build is missing. Run "npm run build" before starting in production mode.',
        });
        return;
      }
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(indexHtmlPath);
    });
  }

  // Global safe JSON error handler (prevents leaking stack traces or filesystem paths)
  app.use(
    (
      err: unknown,
      req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      const errObj = err as {
        status?: number;
        type?: string;
        message?: string;
      };
      if (errObj?.type === "entity.too.large") {
        res
          .status(413)
          .json({ error: "Request payload exceeds allowed size limit." });
        return;
      }
      if (
        errObj?.type === "entity.parse.failed" ||
        err instanceof SyntaxError
      ) {
        res.status(400).json({ error: "Malformed JSON request payload." });
        return;
      }
      const statusCode =
        typeof errObj?.status === "number" &&
        errObj.status >= 400 &&
        errObj.status < 600
          ? errObj.status
          : 500;
      console.error(
        `[server-error] ${req.method} ${sanitizeUrlForLogging(req.originalUrl || req.url)}: ${scrubDatabaseSecrets(err instanceof Error ? `${err.name}: ${err.message}` : "Unknown error")}`,
      );
      res.status(statusCode).json({
        error: buildSafePublicError(
          err,
          statusCode >= 500 ? "Internal server error." : "Invalid request.",
          isProduction,
        ),
      });
    },
  );

  const stopTempCleanup = startTempStorageCleanupScheduler(
    runtimeConfig.mediaTempTtlHours,
  );

  let isShuttingDown = false;
  const shutdownGracefully = (signal: NodeJS.Signals) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[server] Received ${signal}, shutting down gracefully...`);
    stopTempCleanup();
    publicApiProtection.stop();
    stopRateLimiters();
    stopSyncRateLimiters();
    wsConnectionLimiter.stop();
    wsStartIpLimiter.stop();
    wsStartUserLimiter.stop();

    for (const client of wss.clients) {
      try {
        client.close(1001, "Server shutting down");
      } catch {
        // Ignore socket close error
      }
    }
    wss.close();

    const forceTimer = setTimeout(() => {
      console.error("[server] Forced shutdown after timeout.");
      process.exit(1);
    }, 10_000);
    forceTimer.unref();

    server.close((closeErr) => {
      void Promise.allSettled([
        closeSharedPostgresDatabase(),
        Promise.resolve(closeSharedR2Storage()),
      ]).finally(() => {
        clearTimeout(forceTimer);
        if (closeErr) {
          console.error(
            `[server] Error during HTTP server close: ${scrubDatabaseSecrets(closeErr.message || "Unknown error")}`,
          );
          process.exit(1);
        }
        console.log("[server] Shutdown complete.");
        process.exit(0);
      });
    });
  };

  process.once("SIGTERM", () => shutdownGracefully("SIGTERM"));
  process.once("SIGINT", () => shutdownGracefully("SIGINT"));

  const serverHost =
    runtimeConfig.isProduction ? "0.0.0.0" : "127.0.0.1";

  server.listen(PORT, serverHost, () => {
    console.log(
      `Nihongo Studio server listening on http://${serverHost}:${PORT} (env=${runtimeConfig.nodeEnv}, storage=${runtimeConfig.storageMode})`,
    );
  });
}

startServer().catch((err) => {
  console.error(
    `Failed to start Nihongo Studio server: ${scrubDatabaseSecrets(err instanceof Error ? `${err.name}: ${err.message}` : "Unknown error")}`,
  );
  process.exit(1);
});
