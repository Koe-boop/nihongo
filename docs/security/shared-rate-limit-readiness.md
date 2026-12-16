# Shared rate-limit readiness

PostgreSQL can provide multi-instance atomic rate accounting with the conditional
`INSERT ... ON CONFLICT DO UPDATE ... RETURNING` in
`server/auth/postgresRateLimiter.ts`. A conflicting row is locked and updated
atomically; the count is not split into a separate check and increment. The
`rate_limit_buckets` table and expiry index are prepared in migration 005.

The adapter accepts a dedicated limiter-role executor. Migration 005 revokes
all table privileges from `nihongo_runtime` and Supabase Data API roles, then
grants access only to `nihongo_limiter`. Configure `RATE_LIMIT_DATABASE_URL`
for that role; ordinary app SQL must not share this connection. The adapter is
intentionally not wired into request handling until the least-privilege roles
are prepared and migration 005 is applied by an authorized operator. Until
then, request handling remains process-local. Each in-memory
limiter now caps key count, prunes expired entries, and rejects new keys when
at capacity rather than evicting active limits.

Before activating the shared adapter:

1. Apply the reviewed role setup, then apply migrations using
   `MIGRATION_DATABASE_URL`; keep that URI out of the application service.
2. Configure `RATE_LIMIT_DATABASE_URL` with the `nihongo_limiter` role and a
   random `RATE_LIMIT_HMAC_SECRET` with at least 32 bytes of entropy. Share
   both across instances; the key is needed to avoid storing raw IP, email,
   or session identifiers in the bucket table.
3. Wire the adapter into login, guest/public API, and WebSocket start limiters.
   Keep the current per-IP checks as an additional dimension.
4. Schedule `cleanupExpired()` or invoke it at a bounded interval; it deletes
   only expired throttle state. Monitor table size and fail closed if storage
   is unavailable in production.
5. Add an integration test against an isolated PostgreSQL instance proving
   concurrent calls across separate clients obey the same quota.

No PostgreSQL connection or migration was run while preparing this design.
