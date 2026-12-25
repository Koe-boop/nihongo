# Temporary production PostgreSQL schema diagnostic

- Route: `POST /api/admin/diagnostics/postgres-schema`
- Availability: production server only.
- Authorization: existing session authentication plus the `ADMIN_EMAILS` allowlist.
- Behavior: read-only inspection with a 10-second timeout; responses contain sanitized metadata only.

## Removal procedure

1. In `server.ts`, remove the production-only `app.use("/api/admin", createPostgresSchemaDiagnosticRouter(...))` block.
2. Remove the `createPostgresSchemaDiagnosticRouter` import from `server.ts`.
3. Delete `server/db/schemaDiagnosticRoutes.ts`.
4. Keep `server/db/schemaDiagnostic.ts` and the `withClient` method while the `db:schema:diagnose` CLI still uses them. Remove those only if the CLI is also retired.
5. Rebuild and redeploy through the normal release process after the diagnostic is no longer needed.
