-- =============================================================================
-- NIHONGO STUDIO — Phase 4: Explicit Allowlist Privilege Grants (Reference)
-- =============================================================================
-- MANUAL REVIEW ONLY. Run in staging first AFTER verifying:
--   - Role bootstrap completed (docs/security/supabase-role-bootstrap.sql).
--   - Existing ACLs inspected (docs/security/supabase-security-validation.sql).
--   - Executing role owns or has GRANT OPTION on the target objects.
--
-- Design principles:
--   - Explicit allowlist for all 21 application tables (NO pg_tables loops).
--   - Separate handling for schema_migrations, rate_limit_buckets, and
--     record_revisions_id_seq.
--   - Conditional (to_regclass) checks so missing pre-migration objects do not fail.
--   - Ensures nihongo_runtime and nihongo_limiter do NOT have CREATE on public.
--   - Preserves Supabase-managed roles (anon/authenticated/service_role) unless
--     explicitly documented in a reviewed migration (e.g. migration 005 revokes
--     rate_limit_buckets from anon, authenticated, and service_role).
--   - Does NOT automatically grant runtime access to future tables/sequences.
--   - Remember: GRANT does NOT revoke existing privileges. Always inspect ACLs
--     via supabase-security-validation.sql to verify read-only/isolation state.
-- =============================================================================

BEGIN;

-- 0. Ensure runtime and limiter roles cannot create objects in schema public.
REVOKE CREATE ON SCHEMA public FROM nihongo_runtime, nihongo_limiter;
GRANT USAGE ON SCHEMA public TO nihongo_runtime, nihongo_limiter;

-- 1. Explicit allowlist: 21 application tables -> nihongo_runtime DML.
DO $$
DECLARE
  tbl TEXT;
  app_tables CONSTANT TEXT[] := ARRAY[
    'user_profiles',
    'devices',
    'auth_sessions',
    'user_settings',
    'learning_materials',
    'audio_files',
    'transcripts',
    'transcript_sentences',
    'vocabulary',
    'practice_sessions',
    'shadowing_sessions',
    'speaking_recordings',
    'learning_progress',
    'conversation_history',
    'subtitle_projects',
    'sync_metadata',
    'record_revisions',
    'sync_entities',
    'sync_media_objects',
    'media_reconciliation',
    'transcription_jobs'
  ];
BEGIN
  FOREACH tbl IN ARRAY app_tables LOOP
    IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
      EXECUTE format(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO nihongo_runtime',
        tbl
      );
    END IF;
  END LOOP;
END
$$;

-- 2. Migration ledger: read-only SELECT for nihongo_runtime.
--    Revoke all mutating/DDL-adjacent privileges explicitly (including
--    REFERENCES and TRIGGER), since GRANT SELECT alone does not remove
--    previously granted privileges.
DO $$
BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL THEN
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.schema_migrations FROM nihongo_runtime';
    EXECUTE 'GRANT SELECT ON TABLE public.schema_migrations TO nihongo_runtime';
  END IF;
END
$$;

-- 3. Rate-limit storage: isolated to nihongo_limiter (migration 005).
--    Revoke from nihongo_runtime and PUBLIC here.
--    Note on Supabase-managed roles: migration 005 (already reviewed) revokes
--    rate_limit_buckets from anon, authenticated, and service_role. This
--    reference script does NOT re-revoke Supabase-managed roles unconditionally;
--    inspect existing ACLs first via supabase-security-validation.sql Query 10.
DO $$
BEGIN
  IF to_regclass('public.rate_limit_buckets') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL PRIVILEGES ON TABLE public.rate_limit_buckets FROM nihongo_runtime, PUBLIC';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.rate_limit_buckets TO nihongo_limiter';
  END IF;
END
$$;

-- 4. Explicitly reviewed sequence privilege: record_revisions.id (BIGSERIAL).
--    No blanket GRANT ON ALL SEQUENCES.
DO $$
BEGIN
  IF to_regclass('public.record_revisions_id_seq') IS NOT NULL THEN
    EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE public.record_revisions_id_seq TO nihongo_runtime';
  END IF;
END
$$;

-- 5. Default privileges note (intentionally NOT mutated here):
--    - Do NOT grant runtime DML automatically on future tables/sequences.
--    - Global vs schema-specific default privileges in PostgreSQL are tracked
--      separately in pg_default_acl (defaclnamespace = 0 vs public OID).
--    - For functions, PostgreSQL grants EXECUTE to PUBLIC by default at creation
--      time; revoking only from specific roles does NOT remove PUBLIC EXECUTE.
--    - Review pg_default_acl via docs/security/supabase-security-validation.sql
--      before changing any default privileges or existing function ACLs.

COMMIT;
