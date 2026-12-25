-- =============================================================================
-- NIHONGO STUDIO — Phase 1 & Phase 2: Role Bootstrap & Membership (PostgreSQL 17)
-- =============================================================================
-- MANUAL REVIEW ONLY. DO NOT EXECUTE WITHOUT CONFIRMING:
--   1. Target project/environment (staging first, never unverified production).
--   2. Exact caller authority (see pre-flight note below). On Supabase, the
--      `postgres` role is NOT a full superuser; CREATEROLE alone does NOT
--      guarantee authority for CONNECT, public schema GRANT/REVOKE, or
--      membership grants.
--   3. This script sets NO passwords. Configure passwords interactively later
--      via psql `\password <role>` and store them in the secret manager.
--
-- Phase 1 LOGIN evaluation:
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
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Pre-flight guard (BEST-EFFORT ONLY — passing this block does NOT guarantee
-- that all subsequent GRANT/REVOKE statements will succeed):
--   - Fails fast if schema `public` is missing.
--   - Fails fast if any nihongo_* role is missing and current_user lacks both
--     rolsuper and rolcreaterole.
--   - Emits NOTICEs if current_user is not the direct owner (and has no direct
--     grantable ACL entry) for database CONNECT or schema public USAGE/CREATE,
--     since inherited role grants are NOT resolved here.
DO $$
DECLARE
  missing_roles INTEGER;
  caller_super BOOLEAN := FALSE;
  caller_createrole BOOLEAN := FALSE;
  has_direct_db_grant BOOLEAN := FALSE;
  has_direct_schema_grant BOOLEAN := FALSE;
BEGIN
  IF to_regnamespace('public') IS NULL THEN
    RAISE EXCEPTION 'Required schema "public" does not exist in database %. Aborting.', current_database();
  END IF;

  SELECT r.rolsuper, r.rolcreaterole
  INTO caller_super, caller_createrole
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = current_user;

  SELECT COUNT(*) INTO missing_roles
  FROM (VALUES ('nihongo_migrator'), ('nihongo_runtime'), ('nihongo_limiter')) AS v(role_name)
  WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = v.role_name);

  IF missing_roles > 0 AND NOT (COALESCE(caller_super, FALSE) OR COALESCE(caller_createrole, FALSE)) THEN
    RAISE EXCEPTION
      'Current role % lacks CREATEROLE (or SUPERUSER) required to create % missing role(s). Aborting.',
      current_user,
      missing_roles;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_database d
    WHERE d.datname = current_database()
      AND (
        COALESCE(caller_super, FALSE)
        OR pg_catalog.pg_get_userbyid(d.datdba) = current_user
        OR EXISTS (
          SELECT 1
          FROM pg_catalog.aclexplode(COALESCE(d.datacl, pg_catalog.acldefault('d', d.datdba))) a
          WHERE a.privilege_type = 'CONNECT'
            AND a.is_grantable
            AND (a.grantee = 0 OR pg_catalog.pg_get_userbyid(a.grantee) = current_user)
        )
      )
  ) INTO has_direct_db_grant;

  IF NOT has_direct_db_grant THEN
    RAISE NOTICE
      'Pre-flight warning: % is not direct owner and has no direct GRANT OPTION on CONNECT for database %. Subsequent GRANT CONNECT may fail unless granted via inherited membership.',
      current_user,
      current_database();
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_namespace n
    WHERE n.nspname = 'public'
      AND (
        COALESCE(caller_super, FALSE)
        OR pg_catalog.pg_get_userbyid(n.nspowner) = current_user
        OR EXISTS (
          SELECT 1
          FROM pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) a
          WHERE a.privilege_type IN ('USAGE', 'CREATE')
            AND a.is_grantable
            AND (a.grantee = 0 OR pg_catalog.pg_get_userbyid(a.grantee) = current_user)
        )
      )
  ) INTO has_direct_schema_grant;

  IF NOT has_direct_schema_grant THEN
    RAISE NOTICE
      'Pre-flight warning: % is not direct owner and has no direct GRANT OPTION on schema public. Subsequent schema GRANT/REVOKE statements may fail unless granted via inherited membership.',
      current_user;
  END IF;
END
$$;

-- Phase 1: Create missing roles with least-privilege attributes, or validate
-- existing roles and fail fast on any attribute mismatch.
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
-- Note: nihongo_limiter (NOLOGIN) intentionally receives no database CONNECT grant.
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

-- Pin search_path explicitly so pg_temp cannot shadow objects in public.
-- Note: `current_schema()` remains 'public', satisfying migrationSafety.ts.
ALTER ROLE nihongo_migrator SET search_path = public, pg_temp;
ALTER ROLE nihongo_runtime  SET search_path = public, pg_temp;
ALTER ROLE nihongo_limiter  SET search_path = public, pg_temp;

-- Phase 2: Explicit PostgreSQL 17 role membership for controlled SET ROLE.
-- IMPORTANT (PostgreSQL 16/17 + Supabase CREATEROLE rules):
--   - CREATEROLE alone does NOT guarantee authority to grant membership.
--     Granting membership requires ADMIN OPTION on nihongo_migrator (granted
--     automatically by PG 17 to the non-superuser CREATEROLE creator unless
--     restricted by Supabase).
--   - PG 17 creator default: the creator receives admin_option=true,
--     inherit_option=false, set_option=false (unless createrole_self_grant
--     adds INHERIT/SET).
--   - `WITH ADMIN FALSE, INHERIT FALSE, SET TRUE` grants explicit SET ROLE
--     without implicit inheritance or re-grant rights. It does NOT remove an
--     already-existing admin_option=true row; inspect pg_auth_members after.
--   - Do NOT invent role names. If migrations are run by connecting directly as
--     nihongo_migrator (via MIGRATION_DATABASE_URL), no SET ROLE membership is
--     needed at all. Only execute the statement below (replacing the caller
--     with your verified operator role, e.g. `postgres`) when an operator must
--     run `SET ROLE nihongo_migrator`.
--   - Do NOT grant membership in nihongo_runtime or nihongo_limiter unless a
--     specific operator procedure explicitly requires it.
--
-- GRANT nihongo_migrator TO <verified_operator_role> WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;

COMMIT;

-- Post-bootstrap interactive password step (operator only, never commit values):
--   \password nihongo_migrator
--   \password nihongo_runtime
--   -- Leave nihongo_limiter NOLOGIN with no password until shared limiter is active.
