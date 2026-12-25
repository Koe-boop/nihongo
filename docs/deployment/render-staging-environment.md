# Render staging environment

Configure these values on a separate Render staging web service. Keep credentials in Render's environment dashboard; do not add them to this repository or to `render.yaml`.

| Variable | Required staging value |
| --- | --- |
| `NODE_ENV` | `production` (the hosted service runs the production runtime) |
| `DEPLOYMENT_ENV` | `staging` |
| `DATABASE_TARGET` | `staging` |
| `DATABASE_URL` | The staging Supabase **Session Pooler** URI, using port `5432` and the staging project's actual pooler host and credentials. Use the provider's URI form and URL-encode any reserved characters in credentials. |
| `DATABASE_EXPECTED_HOST` | Exactly the hostname in the staging `DATABASE_URL` (hostname only, no scheme or port). |
| `DATABASE_CA_CERT` | The exact PEM contents of the Supabase database root certificate for that project, supplied as a secret environment value. |
| `PG_SSL_MODE` | `verify-full` |
| `MIGRATION_STATUS_DATABASE_URL` | Keep out of the web service. Supply a dedicated staging-only read-only URI to the authorized status operator process; the CLI never falls back to `DATABASE_URL`. |
| `MIGRATION_DATABASE_URL` | Keep out of the web service. Supply a staging-only migration-role URI only to an authorized one-off migration job; the CLI requires it for `apply` and rejects reuse of the runtime database username. |
| `RATE_LIMIT_HMAC_SECRET` | Required in the secret store before enabling the prepared shared PostgreSQL rate limiter; use the same independently generated value on every staging instance. |
| `RATE_LIMIT_DATABASE_URL` | Staging-only connection using the dedicated `nihongo_limiter` role; required before enabling the shared limiter and never reused as the app runtime or migration URL. |

Keep staging on its own Supabase project and credentials, separate from development and production. If staging uses R2, also set `R2_TARGET=staging` and use a staging-only private bucket and credentials; do not reuse production R2 settings. Do not put any of these secret values in this document. No Render or Supabase settings were changed as part of preparing this checklist.
