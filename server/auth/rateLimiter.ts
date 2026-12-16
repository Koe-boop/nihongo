import type { NextFunction, Request, RequestHandler, Response } from "express";

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

interface BucketEntry {
  timestamps: number[];
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, BucketEntry>();
  private readonly windowMs: number;
  private readonly maxAttempts: number;
  private readonly maxKeys: number;
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(options: { windowMs: number; maxAttempts: number; maxKeys?: number }) {
    this.windowMs = options.windowMs;
    this.maxAttempts = options.maxAttempts;
    this.maxKeys = options.maxKeys ?? 50_000;
    this.cleanupTimer = setInterval(
      () => this.pruneExpired(),
      Math.max(60_000, this.windowMs),
    );
    this.cleanupTimer.unref();
  }

  check(key: string, nowMs = Date.now()): RateLimitDecision {
    const cutoff = nowMs - this.windowMs;
    const existing = this.buckets.get(key);
    const active = existing
      ? existing.timestamps.filter((ts) => ts > cutoff)
      : [];

    if (active.length >= this.maxAttempts) {
      const oldest = active[0] ?? nowMs;
      const retryAfterMs = Math.max(1000, oldest + this.windowMs - nowMs);
      this.buckets.set(key, { timestamps: active });
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, this.maxAttempts - active.length),
      retryAfterSeconds: 0,
    };
  }

  consume(key: string, nowMs = Date.now()): RateLimitDecision {
    if (!this.buckets.has(key) && this.buckets.size >= this.maxKeys) {
      this.pruneExpired(nowMs);
      if (this.buckets.size >= this.maxKeys) {
        return {
          allowed: false,
          remaining: 0,
          retryAfterSeconds: Math.max(1, Math.ceil(this.windowMs / 1000)),
        };
      }
    }
    const decision = this.check(key, nowMs);
    if (!decision.allowed) {
      return decision;
    }
    const cutoff = nowMs - this.windowMs;
    const existing = this.buckets.get(key);
    const active = existing
      ? existing.timestamps.filter((ts) => ts > cutoff)
      : [];
    active.push(nowMs);
    this.buckets.set(key, { timestamps: active });
    return {
      allowed: true,
      remaining: Math.max(0, this.maxAttempts - active.length),
      retryAfterSeconds: 0,
    };
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  pruneExpired(nowMs = Date.now()): void {
    const cutoff = nowMs - this.windowMs;
    for (const [key, entry] of this.buckets.entries()) {
      const active = entry.timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.buckets.delete(key);
      } else {
        entry.timestamps = active;
      }
    }
  }

  stop(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }
}

export function getTrustedClientIp(
  req: Pick<Request, "ip" | "socket">,
): string {
  return req.ip?.trim() || req.socket?.remoteAddress || "unknown";
}

export function createIpRateLimitMiddleware(
  limiter: SlidingWindowRateLimiter,
  namespace: string,
  errorMessage = "Request rate limit reached. Please retry later.",
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const decision = limiter.consume(`${namespace}:${getTrustedClientIp(req)}`);
    if (!decision.allowed) {
      res.setHeader("Retry-After", String(decision.retryAfterSeconds));
      res.status(429).json({ error: errorMessage, code: "RATE_LIMITED" });
      return;
    }
    next();
  };
}
