# Production hosting preparation

This is a deployment plan and Render Blueprint template. Nothing in this document means that a service, database, bucket, migration, or deployment has been created or approved.

## Recommended initial hosting shape

Run the existing Express server as one Render Web Service. Its production path already serves the Vite `dist/` build, `/api`, and WebSockets from one origin. Keep `VITE_API_BASE_URL` empty. Same-origin hosting avoids adding cross-origin session-cookie behavior and lets the existing IndexedDB-backed application continue local learning while cloud services are unavailable.

Use a dedicated Supabase PostgreSQL Pro project for persistent account/sync data, and a private Cloudflare R2 bucket for media. Keep PostgreSQL and R2 credentials only in the Render service environment. A separate Cloudflare Pages frontend is possible, but is not the recommended first deployment: it requires the API URL and exact allowed origin to be configured and verified, and browser cookie behavior becomes more sensitive to domain choice.

The root `render.yaml` declares only the Node web service. It does not create a database, bucket, domain, or secret. Automatic deploys are off. Render's `sync: false` values are entered through its dashboard; never put credential values into this file.

## Cost and free-tier assessment

As checked on December 15, 2026, Render's Starter web service is listed at $7/month. Supabase Pro starts at $25/month and includes one Micro compute project, 8 GB database disk, and daily backups retained for 7 days. A reasonable low-traffic baseline is therefore about $32/month before tax, a custom domain, and usage beyond included limits. Supabase PITR is separately priced; daily backups are not a substitute for testing a restore.

Cloudflare R2 Standard currently includes 10 GB-month storage, 1 million Class A operations, and 10 million Class B operations each month, with no egress charge. Cloudflare lists a Standard storage rate change for new pay-as-you-go subscriptions on or after January 1, 2027; recheck the pricing page before enabling billing. R2 use beyond included limits is billable.

Free tiers are useful for disposable staging, not the recommended production database/API: Render Free web services sleep after 15 idle minutes and take about a minute to wake; their filesystem is ephemeral. Render Free PostgreSQL expires after 30 days and has no backups. Supabase Free projects can pause after 7 days of low activity. These behaviors conflict with reliable multi-device sync and durable account/media availability.

Sources: [Render pricing](https://render.com/pricing), [Render free service and database limits](https://render.com/docs/free), [Supabase pricing](https://supabase.com/pricing), [Supabase free-project pausing](https://supabase.com/docs/guides/platform/free-project-pausing), [Cloudflare R2 pricing](https://developers.cloudflare.com/r2/pricing/).

## Configuration and secret handling

The Blueprint pins Node and Bun, uses the committed `bun.lock` with `bun install --frozen-lockfile`, sets `NODE_ENV=production`, PostgreSQL certificate verification (`PG_SSL_MODE=verify-full`), a small connection pool, and existing session/temp-storage defaults. Render injects `PORT`; do not hardcode it. `APP_URL` is optional on a single-origin service because same-host HTTPS requests are allowed by the existing origin check. If adding a separate frontend origin, set `APP_URL` and `ALLOWED_ORIGINS` to exact HTTPS origins and set `VITE_API_BASE_URL` at frontend build time; do not use wildcard origins with credentialed requests.

Set these values in the host's secret manager/dashboard only:

- `DATABASE_URL`: dedicated production PostgreSQL URI, never a local or staging database. Use the provider's TLS-enabled connection string and keep `PG_SSL_MODE=verify-full`.
- `DEPLOYMENT_ENV`, `DATABASE_TARGET`, and `R2_TARGET`: all `production` for this service. Use `staging` on a separate staging service with its own database and R2 bucket.
- `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`: a private bucket and a dedicated bucket-scoped token. Grant only the object operations the app needs. Do not enable public bucket access or place R2 credentials in `VITE_*` variables.
- `GEMINI_API_KEY`: optional server-side AI features; use a restricted key and set provider-side spend limits where available.

Do not commit `.env` files. `.env.example` is a local template with placeholders, not a production secret store. Rotate credentials through the provider dashboard and service secret settings, not source control.

## Required operator gates before the first production start

1. **Migrations are operator-run with a separate role.** Normal server startup does not apply migrations. The CLI `status` command requires a dedicated read-only `MIGRATION_STATUS_DATABASE_URL` and never falls back to `DATABASE_URL`; `apply` requires both `DATABASE_URL` and `MIGRATION_DATABASE_URL`, uses the latter for the migration connection, and requires a different PostgreSQL username. It also compares normalized host, port, and database name, and refuses the apply when those database identities differ. Operators must still verify that both URLs identify the same intended environment, confirm the target labels and host, and independently review the migration role's grants: the CLI does not verify role existence, authorization, or least privilege. Keep `MIGRATION_DATABASE_URL` in a short-lived, authorized operator process or one-off migration job, not in the Render web service or source control. Supply the matching target labels, expected host, `PG_SSL_MODE=verify-full`, and CA configuration to that process. These settings configure TLS validation; they do not prove that a live TLS handshake or certificate validation has succeeded. The migration CLI loads `.env.<target>` from its current working directory, and additionally loads the root `.env` only for the development target; run it from the project root and provide production/staging configuration separately. Review status with `npm run db:migrations:status -- --target production`, inspect the SQL, take and verify a recoverable backup, then explicitly approve `npm run db:migrations:apply -- --target production`. The production command requires an interactive confirmation phrase. This task did not connect to PostgreSQL or run migrations.
2. Create a dedicated PostgreSQL project and private R2 bucket in the selected region/account. Keep the DB, API host, and object store reasonably close to reduce sync latency. Enable provider backups and document restore ownership; test restore before onboarding users.
3. Configure the Render secrets, custom domain, and TLS. Confirm that the service sees trusted HTTPS through one proxy hop. Do not add Cloudflare proxying or another reverse proxy until the Express trusted-proxy hop count and client-IP rate limiting are configured for that path.
4. `/api/health` is a public liveness endpoint only. Verify PostgreSQL schema, R2 reachability, and cloud features through a separately authorized operator procedure; an HTTP 200 response does not establish dependency readiness. The authenticated admin diagnostic at `/api/admin/diagnostics/youtube-cookies` requires an `ADMIN_EMAILS` allowlist entry and returns only boolean cookie-configuration states; it never reads or returns cookie contents.
5. Sign up two synthetic accounts and verify login, cookies, sync ownership, media reads/writes, logs, backup and recovery against the newly created production environment before any real users or data are introduced.

## Current implementation limits to resolve or accept explicitly

- Account verification and password-recovery delivery are not implemented by a real email provider. Registration is available without verifying mailbox ownership, and users can change a password only while authenticated. Do not promise email verification or self-service password recovery.
- Login and public API rate-limit counters are in process memory. They reset on restart and are not shared across instances. Keep one API instance until a shared atomic limiter or trusted edge control is designed and verified; do not horizontally scale based on local tests alone.
- The deployment build uses Bun's frozen lockfile, but Bun is not installed in this local workspace. The exact pinned Render install/build workflow therefore still needs a clean remote-preview or equivalent Bun 1.4.5 build before production approval.
- The local server bundle build has also been blocked because esbuild received an OS access-denied error while resolving the entry point and attempting to read `../..` outside the permitted workspace. Do not relax workspace permissions to work around it; validate the server build in an authorized CI/build environment with the required project files available.
- The API serves the static frontend and uses temporary local storage for active/transient media jobs. The Render filesystem is not durable. Persistent user media must use the configured R2 integration; do not store durable user files in the service filesystem.
- Existing offline learning and pending IndexedDB sync state are client-side. Local learning remains available without the server, while account login, cloud sync, and cross-device media access require the API, PostgreSQL, and R2 to be available. No IndexedDB reset or schema change is part of deployment preparation.

## Deployment sequence after separate approval

1. Select a repository branch and review the diff and lockfile decision.
2. Create the dedicated PostgreSQL project and private R2 bucket; store provider credentials in the hosting dashboard.
3. Review and explicitly approve pending migrations and the backup plan. Run the explicit migration command against the selected target before the service requires that schema.
4. Create/sync the appropriate Render Blueprint, verify its environment labels and isolated credentials, and manually trigger deployment only after migration approval.
5. Verify the health fields, HTTPS/cookies, authentication, sync, R2 binary integrity, account isolation, logs, backup restore, and offline/reconnect behavior.
6. Add real users only after those checks pass. Keep auto-deploy disabled until a reviewed CI and release process is established.
