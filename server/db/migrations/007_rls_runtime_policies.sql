-- =============================================================================
-- Nihongo Studio — Migration 007: Row Level Security runtime policies
-- =============================================================================
-- Purpose:
-- Migrations 001-006 create tables without explicit policies. This migration
-- explicitly enables RLS and grants row access only to the intended server
-- roles. Apply it as nihongo_migrator so policy ownership matches the schema
-- owner; no Supabase event trigger is modified.
-- This migration keeps RLS enabled and grants row access ONLY to the trusted
-- server roles through explicit, deterministic policies:
--   - Application tables: nihongo_runtime full DML, matching the table-level
--     privileges provided by the hardening default privileges.
--   - schema_migrations: nihongo_runtime SELECT only. The ledger stays
--     read-only for the application: no INSERT/UPDATE/DELETE policy and no
--     table-level write grant.
--   - rate_limit_buckets: nihongo_limiter full DML only (migration 005
--     isolation). nihongo_runtime has no policy and no table-level grant.
-- Security model:
--   These are ROLE-LEVEL policies (USING true / WITH CHECK true). They do NOT
--   provide per-user isolation and must not be treated as doing so. Per-user
--   isolation remains enforced by application-level authorization:
--   session-validation middleware plus parameterized user_id-scoped repository
--   queries. No database user-context GUCs are used, so connection pooling
--   cannot leak user context between requests.
--   Do not grant BYPASSRLS, do not disable RLS, and do not modify Supabase-
--   managed event triggers. No policies are created for PUBLIC, anon,
--   authenticated, or service_role.
-- =============================================================================

-- Application tables: runtime full DML through RLS. Table-level SQL privileges
-- must already come from the hardening default privileges; policies only filter
-- rows and do not replace table-level SQL grants.
ALTER TABLE public.user_profiles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.user_profiles;
CREATE POLICY nihongo_runtime_app_access ON public.user_profiles
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.devices ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.devices;
CREATE POLICY nihongo_runtime_app_access ON public.devices
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.user_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.user_settings;
CREATE POLICY nihongo_runtime_app_access ON public.user_settings
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.learning_materials ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.learning_materials;
CREATE POLICY nihongo_runtime_app_access ON public.learning_materials
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.audio_files ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.audio_files;
CREATE POLICY nihongo_runtime_app_access ON public.audio_files
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.transcripts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.transcripts;
CREATE POLICY nihongo_runtime_app_access ON public.transcripts
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.transcript_sentences ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.transcript_sentences;
CREATE POLICY nihongo_runtime_app_access ON public.transcript_sentences
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.vocabulary ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.vocabulary;
CREATE POLICY nihongo_runtime_app_access ON public.vocabulary
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.practice_sessions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.practice_sessions;
CREATE POLICY nihongo_runtime_app_access ON public.practice_sessions
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.shadowing_sessions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.shadowing_sessions;
CREATE POLICY nihongo_runtime_app_access ON public.shadowing_sessions
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.speaking_recordings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.speaking_recordings;
CREATE POLICY nihongo_runtime_app_access ON public.speaking_recordings
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.learning_progress ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.learning_progress;
CREATE POLICY nihongo_runtime_app_access ON public.learning_progress
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.conversation_history ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.conversation_history;
CREATE POLICY nihongo_runtime_app_access ON public.conversation_history
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.subtitle_projects ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.subtitle_projects;
CREATE POLICY nihongo_runtime_app_access ON public.subtitle_projects
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.sync_metadata ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.sync_metadata;
CREATE POLICY nihongo_runtime_app_access ON public.sync_metadata
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.record_revisions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.record_revisions;
CREATE POLICY nihongo_runtime_app_access ON public.record_revisions
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.auth_sessions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.auth_sessions;
CREATE POLICY nihongo_runtime_app_access ON public.auth_sessions
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.sync_entities ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.sync_entities;
CREATE POLICY nihongo_runtime_app_access ON public.sync_entities
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.sync_media_objects ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.sync_media_objects;
CREATE POLICY nihongo_runtime_app_access ON public.sync_media_objects
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.media_reconciliation ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.media_reconciliation;
CREATE POLICY nihongo_runtime_app_access ON public.media_reconciliation
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

ALTER TABLE public.transcription_jobs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_app_access ON public.transcription_jobs;
CREATE POLICY nihongo_runtime_app_access ON public.transcription_jobs
  FOR ALL TO nihongo_runtime USING (true) WITH CHECK (true);

-- Migration ledger: runtime SELECT only. Table-level write privileges are
-- revoked by the runner and the hardening script; this policy allows only
-- SELECT so ledger health reads are not denied by RLS.
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_runtime_ledger_select ON public.schema_migrations;
CREATE POLICY nihongo_runtime_ledger_select ON public.schema_migrations
  FOR SELECT TO nihongo_runtime USING (true);

-- Rate limits: limiter full DML only (migration 005 isolation). There is
-- deliberately NO policy for nihongo_runtime on this table.
ALTER TABLE public.rate_limit_buckets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS nihongo_limiter_rate_limit_access ON public.rate_limit_buckets;
CREATE POLICY nihongo_limiter_rate_limit_access ON public.rate_limit_buckets
  FOR ALL TO nihongo_limiter USING (true) WITH CHECK (true);
