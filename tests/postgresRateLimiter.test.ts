import assert from "node:assert/strict";
import test from "node:test";
import type { QueryExecutor } from "../server/db/migrations.ts";
import { PostgresSharedRateLimiter } from "../server/auth/postgresRateLimiter.ts";

test("shared limiter uses a hashed key and an atomic PostgreSQL upsert contract", async () => {
  type Bucket = { started: number; count: number; expires: number; allowed: boolean };
  const buckets = new Map<string, Bucket>();
  const statements: string[] = [];
  const executor: QueryExecutor = {
    async query<R>(sql: string, params: unknown[] = []) {
      statements.push(sql);
      if (sql.includes("DELETE FROM public.rate_limit_buckets")) {
        let removed = 0;
        for (const [key, bucket] of buckets) {
          if (bucket.expires <= new Date(params[0] as Date).getTime()) {
            buckets.delete(key);
            removed++;
          }
        }
        return { rows: [] as R[], rowCount: removed };
      }
      const [key, nowMs, windowMs, maxAttempts] = params as [string, number, number, number];
      const now = Number(nowMs);
      let bucket = buckets.get(key);
      const expired = !bucket || bucket.started <= now - Number(windowMs);
      const allowed = expired || bucket!.count < Number(maxAttempts);
      if (!bucket || expired) bucket = { started: now, count: 0, expires: now + Number(windowMs), allowed: true };
      if (allowed) bucket.count++;
      bucket.allowed = allowed;
      buckets.set(key, bucket);
      return {
        rows: [{ hit_count: bucket.count, last_allowed: allowed, reset_at_ms: bucket.started + Number(windowMs) }] as R[],
        rowCount: 1,
      };
    },
  };

  const limiter = new PostgresSharedRateLimiter(executor, "test-secret-material-that-is-long-enough");
  const limit = { windowMs: 1_000, maxAttempts: 9 };
  const results = await Promise.all(
    Array.from({ length: 100 }, () => limiter.consume("ip:synthetic", limit, 10_000)),
  );
  assert.equal(results.filter((result) => result.allowed).length, 9);
  assert.ok(statements[0].includes("ON CONFLICT (bucket_key_hash) DO UPDATE"));
  assert.ok(!statements[0].includes("ip:synthetic"));

  const afterWindow = await limiter.consume("ip:synthetic", limit, 11_001);
  assert.equal(afterWindow.allowed, true);
  assert.equal(await limiter.cleanupExpired(new Date(12_002)), 1);
});

test("shared limiter rejects missing or weak HMAC keys", () => {
  const executor: QueryExecutor = { query: async () => ({ rows: [], rowCount: 0 }) };
  assert.throws(() => new PostgresSharedRateLimiter(executor, "too-short"), /at least 32 bytes/);
});
