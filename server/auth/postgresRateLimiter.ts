import crypto from "node:crypto";
import type { QueryExecutor } from "../db/migrations.ts";
import type { RateLimitDecision } from "./rateLimiter.ts";

const CONSUME_SQL = `
  INSERT INTO public.rate_limit_buckets
    (bucket_key_hash, window_started_at, hit_count, expires_at, last_allowed)
  VALUES ($1, to_timestamp($2::double precision / 1000.0), 1,
          to_timestamp(($2::double precision + $3::double precision) / 1000.0), TRUE)
  ON CONFLICT (bucket_key_hash) DO UPDATE SET
    window_started_at = CASE
      WHEN rate_limit_buckets.window_started_at <= to_timestamp(($2::double precision - $3::double precision) / 1000.0)
      THEN to_timestamp($2::double precision / 1000.0)
      ELSE rate_limit_buckets.window_started_at END,
    hit_count = CASE
      WHEN rate_limit_buckets.window_started_at <= to_timestamp(($2::double precision - $3::double precision) / 1000.0)
      THEN 1
      WHEN rate_limit_buckets.hit_count < $4
      THEN rate_limit_buckets.hit_count + 1
      ELSE rate_limit_buckets.hit_count END,
    expires_at = CASE
      WHEN rate_limit_buckets.window_started_at <= to_timestamp(($2::double precision - $3::double precision) / 1000.0)
      THEN to_timestamp(($2::double precision + $3::double precision) / 1000.0)
      ELSE rate_limit_buckets.expires_at END,
    last_allowed = rate_limit_buckets.window_started_at <= to_timestamp(($2::double precision - $3::double precision) / 1000.0)
      OR rate_limit_buckets.hit_count < $4
  RETURNING hit_count, last_allowed,
    EXTRACT(EPOCH FROM (window_started_at + ($3::double precision * INTERVAL '1 millisecond'))) * 1000 AS reset_at_ms
`;

export class PostgresSharedRateLimiter {
  private readonly executor: QueryExecutor;
  private readonly hmacKey: string;

  constructor(executor: QueryExecutor, hmacKey: string) {
    if (Buffer.byteLength(hmacKey, "utf8") < 32) {
      throw new Error("RATE_LIMIT_HMAC_SECRET must contain at least 32 bytes.");
    }
    this.executor = executor;
    this.hmacKey = hmacKey;
  }

  async consume(
    key: string,
    options: { windowMs: number; maxAttempts: number },
    nowMs = Date.now(),
  ): Promise<RateLimitDecision> {
    if (!key || options.windowMs < 1 || options.maxAttempts < 1) {
      throw new Error("Invalid shared rate-limit parameters.");
    }
    const keyHash = crypto.createHmac("sha256", this.hmacKey).update(key, "utf8").digest("hex");
    const result = await this.executor.query<{
      hit_count: number | string;
      last_allowed: boolean;
      reset_at_ms: number | string;
    }>(CONSUME_SQL, [keyHash, nowMs, options.windowMs, options.maxAttempts]);
    const row = result.rows[0];
    if (!row) throw new Error("Shared rate-limit storage returned no decision.");
    const count = Number(row.hit_count);
    const resetAt = Number(row.reset_at_ms);
    return {
      allowed: row.last_allowed,
      remaining: row.last_allowed ? Math.max(0, options.maxAttempts - count) : 0,
      retryAfterSeconds: row.last_allowed
        ? 0
        : Math.max(1, Math.ceil((resetAt - nowMs) / 1000)),
    };
  }

  async cleanupExpired(now = new Date()): Promise<number> {
    const result = await this.executor.query(
      "DELETE FROM public.rate_limit_buckets WHERE expires_at <= $1",
      [now],
    );
    return result.rowCount ?? 0;
  }
}
