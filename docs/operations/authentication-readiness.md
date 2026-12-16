# Authentication operations readiness

## Email verification and password recovery

`server/auth/accountEmailDelivery.ts` defines a provider boundary for verification and password recovery. Its default implementation reports unavailable and does not send or retain messages. `server/auth/accountActionTokens.ts` now provides a provider-independent token/store contract: random opaque tokens are returned only for delivery, only SHA-256 hashes are persisted, and the store contract requires atomic single-use consumption with expiry and purpose checks. There is no PostgreSQL store, migration, or account route wired to this contract yet. Neither flow is production-ready until those pieces, rate limits, generic responses, and a real provider are configured and reviewed. Registration currently creates an account immediately; the generic response reduces account enumeration but does not constitute email verification.

Do not put provider credentials in source, logs, browser code, or test fixtures. Configure a provider through the deployment's secret manager and validate its delivery and abuse controls before enabling either flow.

## Rate limiting

The current `SlidingWindowRateLimiter` stores counters in process memory. It protects one server process, but limits are not shared between processes or preserved through restarts. Multi-instance production must enforce limits at a trusted edge or use a shared, atomic rate-limit store. `X-Forwarded-For` must only be trusted behind explicitly configured trusted proxies. No distributed limiter is configured or verified by this project audit.

## Session and account switching

Logout revokes the current server session and clears client authentication state. Workspace and sync requests also revalidate the active account around network operations. Operators should continue to revoke sessions server-side on security events. Multi-instance session revocation depends on the shared PostgreSQL session repository being available and migrations being applied; no live database was available to exercise this path in this audit.

## Production readiness limits

Automated tests cover the local session behavior and account isolation paths. They do not establish production email delivery, distributed rate limiting, PostgreSQL availability, or deployment proxy configuration. Those remain infrastructure prerequisites.
