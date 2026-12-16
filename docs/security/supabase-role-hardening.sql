-- NIHONGO STUDIO Supabase role and public API privilege hardening.
-- MANUAL REVIEW ONLY: never run before confirming the selected project and
-- verifying no external Supabase Data API consumer depends on these grants.
-- Run before application migrations, as the project database administrator.
-- This script does not set passwords; use psql's interactive \password command
-- separately for each login role and store the values in the appropriate secret store.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nihongo_migrator') THEN
    EXECUTE 'CREATE ROLE nihongo_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nihongo_runtime') THEN
    EXECUTE 'CREATE ROLE nihongo_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nihongo_limiter') THEN
    EXECUTE 'CREATE ROLE nihongo_limiter LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS';
  END IF;
END
$$;

GRANT CONNECT ON DATABASE postgres TO nihongo_migrator, nihongo_runtime, nihongo_limiter;
GRANT USAGE, CREATE ON SCHEMA public TO nihongo_migrator;
GRANT USAGE ON SCHEMA public TO nihongo_runtime, nihongo_limiter;

-- The service uses custom application sessions and server-only PostgreSQL
-- access; it does not depend on Supabase Auth's auth.uid() identity.
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public
  FROM anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public
  FROM anon, authenticated, service_role;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public
  FROM anon, authenticated, service_role;

-- Ensure migration-created objects are server-only by default, then grant the
-- runtime role only app-table DML and sequence use. The migration ledger stays
-- read-only to the application process.
GRANT nihongo_migrator TO CURRENT_USER;
SET ROLE nihongo_migrator;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES
  FROM anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES
  FROM anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS
  FROM anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLES TO nihongo_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT
  ON SEQUENCES TO nihongo_runtime;
SET ROLE NONE;
REVOKE nihongo_migrator FROM CURRENT_USER;

-- Grant runtime DML on existing application tables, excluding the migration ledger.
DO $$
DECLARE item RECORD;
BEGIN
  FOR item IN
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> 'schema_migrations'
  LOOP
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO nihongo_runtime',
      item.tablename
    );
  END LOOP;
END
$$;

DO $$
BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL THEN
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE ON TABLE public.schema_migrations FROM nihongo_runtime';
    EXECUTE 'GRANT SELECT ON TABLE public.schema_migrations TO nihongo_runtime';
  END IF;
END
$$;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO nihongo_runtime;

COMMIT;

-- After migration application, configure each role password interactively:
--   psql ...
--   \password nihongo_migrator
--   \password nihongo_runtime
--   \password nihongo_limiter
-- Migration CLI uses MIGRATION_DATABASE_URL for apply; the app uses DATABASE_URL.
