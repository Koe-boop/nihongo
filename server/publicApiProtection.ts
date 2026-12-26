import type { NextFunction, Request, Response } from "express";
import {
  getTrustedClientIp,
  SlidingWindowRateLimiter,
} from "./auth/rateLimiter.ts";

type PublicApiBucket =
  | "ai"
  | "uploads"
  | "upload-chunks"
  | "media-access"
  | "jobs"
  | "youtube-gemini";

type PublicApiProtectionOptions = Partial<
  Record<PublicApiBucket, { windowMs: number; maxAttempts: number }>
>;

export function createWebSocketMessageRateGuard(
  maxMessages: number,
  windowMs: number,
): (nowMs?: number) => boolean {
  const timestamps: number[] = [];
  return (nowMs = Date.now()) => {
    const cutoff = nowMs - windowMs;
    while (timestamps.length > 0 && timestamps[0] <= cutoff) {
      timestamps.shift();
    }
    if (timestamps.length >= maxMessages) return false;
    timestamps.push(nowMs);
    return true;
  };
}

const DEFAULT_LIMITS: Record<
  PublicApiBucket,
  { windowMs: number; maxAttempts: number }
> = {
  ai: { windowMs: 60_000, maxAttempts: 30 },
  uploads: { windowMs: 15 * 60_000, maxAttempts: 8 },
  "upload-chunks": { windowMs: 60_000, maxAttempts: 180 },
  "media-access": { windowMs: 60_000, maxAttempts: 120 },
  jobs: { windowMs: 60_000, maxAttempts: 20 },
  // Guest-accessible Gemini endpoint: stricter per-IP budget than the shared
  // "ai" bucket because each request can trigger paid provider calls.
  "youtube-gemini": { windowMs: 60_000, maxAttempts: 10 },
};

function bucketForRequest(req: Request): PublicApiBucket | null {
  const path = req.path;
  const method = req.method.toUpperCase();

  if (
    method === "POST" &&
    ["/media/upload", "/media/upload-init", "/media/upload-complete"].includes(
      path,
    )
  ) {
    return "uploads";
  }
  if (method === "POST" && path === "/media/upload-chunk") {
    return "upload-chunks";
  }
  if (
    ["/GET", "/HEAD", "/DELETE"].includes(`/${method}`) &&
    path.startsWith("/media/")
  ) {
    return "media-access";
  }
  if (method === "POST" && path.startsWith("/jobs/")) {
    return "jobs";
  }
  if (
    method === "POST" &&
    [
      "/listening-studio/youtube/transcribe",
      "/listening-studio/youtube/transcribe-media",
    ].includes(path)
  ) {
    return "youtube-gemini";
  }
  if (
    (method === "POST" &&
      [
        "/transcribe",
        "/transcribe-text",
        "/speaking/evaluate",
        "/kaiwa/chat",
        "/kaiwa/enrich",
        "/vocab/extract",
        "/translate-sentences",
        "/listening-studio/subtitles/translate",
      ].includes(path)) ||
    (method === "GET" && path === "/youtube/metadata")
  ) {
    return "ai";
  }
  return null;
}

export function createPublicApiProtection(
  options: PublicApiProtectionOptions = {},
) {
  const limiters = new Map<PublicApiBucket, SlidingWindowRateLimiter>();
  for (const [bucket, defaults] of Object.entries(DEFAULT_LIMITS) as Array<
    [PublicApiBucket, (typeof DEFAULT_LIMITS)[PublicApiBucket]]
  >) {
    limiters.set(
      bucket,
      new SlidingWindowRateLimiter(options[bucket] ?? defaults),
    );
  }

  const middleware = (
    req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    const bucket = bucketForRequest(req);
    if (!bucket) {
      next();
      return;
    }

    const decision = limiters
      .get(bucket)!
      .consume(`${bucket}:${getTrustedClientIp(req)}`);
    if (!decision.allowed) {
      res.setHeader("Retry-After", String(decision.retryAfterSeconds));
      res.status(429).json({
        error: "Request rate limit reached. Please retry later.",
        code: "RATE_LIMITED",
      });
      return;
    }
    next();
  };

  return {
    middleware,
    stop: () => {
      for (const limiter of limiters.values()) limiter.stop();
    },
  };
}
