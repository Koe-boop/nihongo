# PostgreSQL migration safety and environment separation

## Startup policy

The normal server process never applies migrations. With PostgreSQL configured, startup only reports that explicit migration commands are required. The public `/api/health` endpoint reports process liveness only; it does not expose database schema readiness. Use the authorized migration `status` command and operator-approved checks to inspect schema readiness. A database with missing schema will cause cloud database operations to fail until an operator applies the reviewed migrations.

The migration command requires all three environment identities to agree: `--target`, `DEPLOYMENT_ENV`, and `DATABASE_TARGET`. Staging and production also require `NODE_ENV=production` and pin `DATABASE_EXPECTED_HOST` to the expected database hostname. Production runtime similarly checks `R2_TARGET` and `R2_EXPECTED_BUCKET_NAME` against the configured bucket. For remote migration targets, PostgreSQL certificate and hostname verification (`PG_SSL_MODE=verify-full`) is required. The CLI displays only non-credential connection metadata, never connection strings or passwords.

## Inspect before applying

Run these commands from the project root with the matching environment file or secret-manager values loaded. The CLI loads `.env.<target>` if present; already injected environment variables take precedence. It never falls back to a generic `.env` file.

```powershell
npm run db:migrations:status -- --target development
npm run db:migrations:status -- --target staging
npm run db:migrations:status -- --target production
```

Status requires the dedicated `MIGRATION_STATUS_DATABASE_URL` read-only connection; it never falls back to `DATABASE_URL`. The command uses a `BEGIN READ ONLY` transaction and only `SELECT` statements, then verifies the connected database, server address/port, and `public` search path before inspecting `public.schema_migrations`. If the ledger does not exist, it reports every local migration as pending without creating it. It also reports checksum differences and database migration versions absent from the local source. Review the migration SQL files under `server/db/migrations/` and resolve any mismatch/unknown-version report before applying. Keep `MIGRATION_STATUS_DATABASE_URL` and `MIGRATION_DATABASE_URL` in short-lived authorized operator processes, never in the Render Web Service.

## Back up and apply reviewed migrations

Before applying against any persistent target:

1. Verify the three target labels and confirm the database host/name are the intended target.
2. Take an on-demand provider backup or a protected logical backup; verify its integrity and record its identifier, timestamp, retention, and access owner.
3. Review every pending SQL file and confirm the backup restore procedure is available.
4. Apply only after explicit operator approval:

```powershell
npm run db:migrations:apply -- --target development
npm run db:migrations:apply -- --target staging
npm run db:migrations:apply -- --target production
```

The production command requires an interactive terminal and an exact confirmation phrase containing the production host and database. It refuses non-interactive production execution. The runner takes a PostgreSQL transaction-scoped advisory lock before changing the migration ledger or applying SQL, so concurrent runners against the same database serialize. Applied checksums are immutable; unknown or modified history stops execution. For compatibility with previously applied migrations, checksum calculation treats the explicit `public.` DDL qualifiers as equivalent to the legacy unqualified form; all other SQL changes still change the checksum.

The current runner wraps pending migrations in a database transaction. A failed transaction is rolled back by PostgreSQL and the command exits nonzero with secrets scrubbed. There are no automatic “down” migrations or compensating destructive actions. If an operation is non-transactional or the connection fails during commit, stop, inspect the database and ledger, retain the backup, and have a database operator decide recovery. Never automatically restore over a live database.

## Separate local, staging, and production

| Target | Runtime labels | Database and bucket | Data policy |
|---|---|---|---|
| Local development | `DEPLOYMENT_ENV=development`, `DATABASE_TARGET=development`, `R2_TARGET=development` | Local or dedicated development DB and bucket | Synthetic/local-only |
| Staging | `NODE_ENV=production`, deployment/database/R2 labels `staging` | Pinned staging DB hostname and private staging bucket name | Synthetic data only; never copy production data |
| Production | `NODE_ENV=production`, deployment/database/R2 labels `production` | Pinned production DB hostname and private production bucket name | Real data only after release approval |

Use `.env.example`, `.env.staging.example`, and `.env.production.example` only as safe templates. Copy each to its matching ignored local file (`.env.development`, `.env.staging`, `.env.production`) and replace placeholders with credentials for that environment only. Hosting secret stores are preferred for staging and production. The Render staging blueprint is `render.staging.yaml`; the production blueprint is `render.yaml`. Their services have different names and explicit target labels. Never point staging at the production database or bucket, and never reuse production credentials in staging.

For Render Free with Supabase Free, configure `DATABASE_URL` with the IPv4 shared pooler host from Supabase's Connect panel; the direct Supabase endpoint is IPv6-only on Free and Render does not support outbound IPv6. Use the shared session pooler on port 5432 for this long-running `pg` pool. Set `DATABASE_EXPECTED_HOST` to that exact pooler hostname. Supabase `verify-full` requires its database root CA certificate, supplied to the server as `DATABASE_CA_CERT`; the application passes it to Node's PostgreSQL TLS client while retaining certificate and hostname verification. Do not put this value in any `VITE_*` variable. For `pg_dump` and other native backup operations, use a separate direct or session-mode operator connection as described below.

The application can verify R2 bucket reachability and object access, but the S3-compatible `HeadBucket` check cannot verify the bucket's public-access policy. Treat `privateBucketOnly` as unverified until the Cloudflare dashboard confirms public access is disabled; never infer privacy from `/api/health` alone.

The `.env*` ignore rule excludes real environment files. Only the three `*.example` templates are committed. Never prefix server credentials with `VITE_` or pass them to frontend build variables.

## Safe backup and isolated restore procedure

This procedure is for a **synthetic-data staging database** and a separate empty staging restore database. Do not restore production data into staging. For production disaster recovery, use a separately approved restricted recovery environment, not a staging project.

1. Prefer the provider's encrypted on-demand backup/export for its managed PostgreSQL service. For a logical dump, configure protected libpq service entries and a `PGPASSFILE` through the approved secret store; do not put a raw connection URI/password in shell history or command arguments. Point `PGSERVICEFILE` and `PGPASSFILE` at those protected files, and use service entries with `sslmode=verify-full`. Then run:

   ```powershell
   $env:PGSERVICEFILE = "<protected-service-file>"
   $env:PGPASSFILE = "<protected-password-file>"
   pg_dump --dbname="service=nihongo_staging_backup" --format=custom --no-owner --no-acl --file="<secure-backup-path>"
   pg_restore --list "<secure-backup-path>"
   Get-FileHash -Algorithm SHA256 "<secure-backup-path>"
   ```

2. Create a fresh, isolated, empty staging restore database using the provider dashboard. Confirm its host, database name, credentials, and `DATABASE_TARGET=staging` before restoring. Do not use a production URI.
3. Restore without destructive clean/drop flags:

   ```powershell
   pg_restore --dbname="service=nihongo_staging_restore" --exit-on-error --no-owner --no-acl "<secure-backup-path>"
   ```

4. Inspect schema and migration history, compare expected table counts and synthetic account ownership, and run approved read-only application checks. `/api/health` verifies process liveness only and does not report dependency readiness. If the source dump represents a pre-migration schema, review and explicitly apply pending migrations to the isolated restore target only.
5. Use only the staging R2 bucket. For any synthetic media records, verify referenced object keys exist there and compare object size and SHA-256. Never point a restore at the production bucket, overwrite a live key, or remove media during verification.
6. On restore failure, preserve the original backup and failed target for review. Do not promote it. Use a new empty isolated restore database after an operator has approved any cleanup; record the error and recovery point.

The application JSON backup covers browser records and media exported by the browser workflow; it is not a PostgreSQL or R2 backup. Database and R2 recovery points are coupled because database rows reference private object keys.
