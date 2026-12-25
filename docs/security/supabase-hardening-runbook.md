# NIHONGO STUDIO — Phase 1–5 PostgreSQL Security Hardening Runbook

> **Manual review only.** Do not run any SQL against production until every step passes in an isolated staging project.

## Files in `docs/security/`

| File | Purpose |
|---|---|
| `supabase-role-bootstrap.sql` | Phase 1–2 PostgreSQL 17 role creation/validation (`current_database()`, fail-fast attribute check, `nihongo_limiter NOLOGIN`, `REVOKE CREATE` on `public`, optional manual `SET ROLE` membership) |
| `supabase-hardening-explicit-grants.sql` | Phase 4 explicit allowlist grants (21 app tables, `REFERENCES`/`TRIGGER` revoked on ledger, `PUBLIC` + runtime revoked on limiter, `record_revisions_id_seq` only, preserves `service_role`) |
| `supabase-security-validation.sql` | Phase 5 strictly read-only audit queries (14 empty-DB-safe checks using `pg_roles`, `pg_auth_members`, `pg_class` + `acldefault('r'/'S'/'f')`, explicit `PUBLIC` OID `0`, and `grant_source` labeling) |
| `supabase-role-hardening.sql` | Existing legacy script retained so `tests/migrationSafety.test.ts` and `tests/migration007.test.ts` stay green |

### Tension with legacy `supabase-role-hardening.sql`

The existing `docs/security/supabase-role-hardening.sql` has three intentional differences from the stricter Phase 1–4 reference scripts, all locked by existing unit tests:

1. Creates `nihongo_limiter` with `LOGIN` (`tests/migrationSafety.test.ts:107`).
2. Uses a `pg_tables` loop and `GRANT USAGE, SELECT ON ALL SEQUENCES` (`tests/migration007.test.ts:128`).
3. Revokes privileges from `service_role` in `public` (`tests/migration007.test.ts:227`).

Do **not** blindly run both scripts without deciding whether Supabase `service_role` needs access in your project.

---

## Phase 1–5 Staging Execution Plan

1. **Snapshot existing state (read-only):** Run `docs/security/supabase-security-validation.sql` on staging and save the output (roles, memberships, owners, ACLs, default privileges, RLS policies).
2. **Confirm bootstrap authority:** Verify whether the executing admin user has `CREATEROLE` and can grant `nihongo_migrator` membership. On Supabase, `postgres` is not a full superuser.
3. **Bootstrap roles (Phase 1–2):** Review and run `docs/security/supabase-role-bootstrap.sql`. Uncomment `GRANT nihongo_migrator TO postgres WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;` only if the executing role is authorized. Set passwords interactively via `\password nihongo_migrator` and `\password nihongo_runtime`; keep `nihongo_limiter` as `NOLOGIN`.
4. **Apply migrations (Phase 3):** Execute migrations `001`–`007` using `nihongo_migrator` via `MIGRATION_DATABASE_URL`:
   ```powershell
   npm run db:migrations:status -- --env staging
   npm run db:migrations:apply -- --env staging
   ```
   Confirm `007_rls_runtime_policies.sql` is registered once and no objects are unexpectedly owned by `postgres`.
5. **Apply explicit grants (Phase 4):** Run `docs/security/supabase-hardening-explicit-grants.sql` on staging. Do not add blanket `ALTER DEFAULT PRIVILEGES ... GRANT` for future tables/sequences.
6. **Validate (Phase 5):** Re-run `docs/security/supabase-security-validation.sql` and verify:
   - All 3 `nihongo_*` roles have `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOREPLICATION`, `NOBYPASSRLS`.
   - `pg_auth_members` shows only intended `SET ROLE` membership with `admin_option = false`, `inherit_option = false`, `set_option = true`.
   - `schema_migrations` has `SELECT` only for `nihongo_runtime`.
   - `rate_limit_buckets` has zero grants for `nihongo_runtime`.
   - `record_revisions_id_seq` has `USAGE, SELECT` for `nihongo_runtime`.
   - `service_role` ACLs match your Supabase usage.
   - Smoke-test auth, sync, and transcription jobs through the staging backend using `DATABASE_URL` (`nihongo_runtime`).

---

## Rollback Plan

1. **Application rollback:** Switch `DATABASE_URL` back to the prior verified runtime credential in Render/staging secrets (do not delete roles while active connections depend on them).
2. **Membership rollback:**
   ```sql
   REVOKE nihongo_migrator FROM postgres;
   ```
3. **Privilege rollback:** Re-apply only the specific prior grants captured in Step 1's read-only validation output. Never run blanket `GRANT ALL`.
4. **Migration rollback:** Migration `007` is additive/idempotent RLS policy DDL. If a policy blocks an unexpected role query in staging, inspect `pg_policies` and adjust only the failing policy via a new reviewed migration (never edit already-applied checksums or disable RLS globally).
5. **Role removal (only after zero owned objects and zero active connections):** Reassign any owned objects first, then `DROP ROLE` only in staging if aborting bootstrap.

---

## Important Security Clarification on Migration 007

Migration `007_rls_runtime_policies.sql` intentionally uses **role-level** RLS policies (`USING (true) WITH CHECK (true)`) because authentication uses custom hashed opaque session tokens (`auth_sessions.token_hash`), not Supabase Auth (`auth.uid()`).

**RLS alone does NOT provide per-user isolation.** Per-user isolation is enforced by backend authentication middleware plus parameterized `user_id`-scoped queries in `server/auth/authStore.ts`, `server/sync/syncStore.ts`, and `server/db/transcriptionJobs.ts`.
