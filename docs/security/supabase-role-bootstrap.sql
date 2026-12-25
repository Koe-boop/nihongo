-- =============================================================================
-- NIHONGO STUDIO — Phase 1 & Phase 2: Role Bootstrap & Membership (PostgreSQL 17)
-- =============================================================================
-- MANUAL REVIEW ONLY. DO NOT EXECUTE WITHOUT CONFIRMING:
--   1. Target project/environment (staging first, never unverified production).
--   2. Executing role privileges: on Supabase, the `postgres` role is NOT a full
--      superuser. Confirm whether the executing role has CREATEROLE and whether
--      it is permitted to grant membership in newly created roles.
--   3. This script sets NO passwords. Configure passwords interactively later
--      via psql `\password <role>` and store them in the secret manager.
-- =============================================================================

-- Phase 1: Role bootstrap with least-privilege attributes.
-- LOGIN evaluation:
--   - nihongo_migrator: LOGIN (used by operator-only MIGRATION_DATABASE_URL).
--   - nihongo_runtime:  LOGIN (used by Express runtime DATABASE_URL).
--   - nihongo_limiter:  NOLOGIN recommended while PostgresSharedRateLimiter is
--     NOT wired into server.ts. When RATE_LIMIT_DATABASE_URL is enabled in a
--     future multi-instance rollout, run:
--       ALTER ROLE nihongo_limiter LOGIN;
--       \password nihongo_limiter
--     (NOTE: legacy docs/security/supabase-role-hardening.sql and
--     tests/migrationSafety.test.ts currently assert CREATE ROLE nihongo_limiter
--     LOGIN. See docs/security/supabase-hardening-runbook.md.)

BEGIN;

DO $$
DECLARE
  r RECORD;
  spec RECORD;
BEGIN
  FOR spec IN
    SELECT * FROM (
      VALUES
        ('nihongo_migrator', TRUE),
        ('nihongo_runtime',  TRUE),
        ('nihongo_limiter',  FALSE)
    ) AS t(role_name, expect_login)
  LOOP
    SELECT
      rolname,
      rolcanlogin,
      rolsuper,
      rolcreatedb,
      rolcreaterole,
      rolreplication,
      rolbypassrls,
      rolinherit
    INTO r
    FROM pg_catalog.pg_roles
    WHERE rolname = spec.role_name;

    IF NOT FOUND THEN
      EXECUTE format(
        'CREATE ROLE %I %s NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT',
        spec.role_name,
        CASE WHEN spec.expect_login THEN 'LOGIN' ELSE 'NOLOGIN' END
      );
    ELSE
      -- Fail fast if an existing role deviates from required security attributes.
      IF r.rolsuper
         OR r.rolcreatedb
         OR r.rolcreaterole
         OR r.rolreplication
         OR r.rolbypassrls
         OR r.rolinherit
         OR r.rolcanlogin <> spec.expect_login
      THEN
        RAISE EXCEPTION
          'Role % has unexpected attributes (login=%, super=%, createdb=%, createrole=%, replication=%, bypassrls=%, inherit=%). Expected login=%, all other flags false. Aborting.',
          r.rolname,
          r.rolcanlogin,
          r.rolsuper,
          r.rolcreatedb,
          r.rolcreaterole,
          r.rolreplication,
          r.rolbypassrls,
          r.rolinherit,
          spec.expect_login;
      END IF;
    END IF;
  END LOOP;
END
$$;

-- Phase 1: Minimum database and schema access (uses current_database(), no hardcoded DB name).
DO $$
DECLARE
  db_name TEXT := current_database();
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO nihongo_migrator, nihongo_runtime', db_name);
END
$$;

GRANT USAGE, CREATE ON SCHEMA public TO nihongo_migrator;
GRANT USAGE ON SCHEMA public TO nihongo_runtime, nihongo_limiter;
REVOKE CREATE ON SCHEMA public FROM nihongo_runtime, nihongo_limiter;

-- Phase 2: Explicit PostgreSQL 17 role membership for controlled SET ROLE.
-- IMPORTANT:
--   - Do NOT assume the current connection can run this statement. It requires
--     ADMIN OPTION on nihongo_migrator (normally the creator role or an
--     authorized superuser/bootstrap administrator).
--   - `ADMIN FALSE, INHERIT FALSE, SET TRUE` permits `SET ROLE nihongo_migrator`
--     ONLY explicitly, without granting implicit privilege inheritance or the
--     ability to re-grant membership to others.
--   - Do NOT grant membership in nihongo_runtime or nihongo_limiter unless a
--     specific operator procedure explicitly requires it.
--   - Replace <bootstrap_caller_role> only after confirming authorized authority:
--
-- GRANT nihongo_migrator TO <bootstrap_caller_role> WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;

COMMIT;

-- Post-bootstrap interactive password step (operator only, never commit values):
--   \password nihongo_migrator
--   \password nihongo_runtime
--   -- Leave nihongo_limiter NOLOGIN with no password until shared limiter is active.
