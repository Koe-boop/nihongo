-- =============================================================================
-- Nihongo Studio — Bidirectional Cloud Sync Engine Schema (Migration 003)
-- Adds unified monotonic sync change log (`sync_entities`) across all 12
-- IndexedDB object stores and content-addressed R2 binary media tracking
-- (`sync_media_objects`) without altering existing Backup/Restore or Prompt 4-5 tables.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.sync_entities (
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  store_name TEXT NOT NULL CHECK (
    store_name IN (
      'userSettings',
      'learningMaterials',
      'audioFiles',
      'transcripts',
      'transcriptSentences',
      'vocabulary',
      'practiceSessions',
      'shadowingSessions',
      'speakingRecordings',
      'learningProgress',
      'conversationHistory',
      'subtitleProjects'
    )
  ),
  record_id TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  payload_hash TEXT NOT NULL,
  server_version BIGINT NOT NULL DEFAULT 1 CHECK (server_version >= 1),
  server_seq BIGINT NOT NULL CHECK (server_seq >= 1),
  origin_device_id TEXT,
  client_updated_at TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, store_name, record_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_entities_user_seq
  ON public.sync_entities (user_id, server_seq);

CREATE INDEX IF NOT EXISTS idx_sync_entities_user_store_updated
  ON public.sync_entities (user_id, store_name, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.sync_media_objects (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  sha256_checksum TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('audio-files', 'speaking-recordings')),
  file_name TEXT NOT NULL DEFAULT 'media.bin',
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
  storage_provider TEXT NOT NULL CHECK (storage_provider IN ('cloudflare-r2', 'local-preview')),
  r2_bucket TEXT,
  r2_object_key TEXT NOT NULL,
  etag TEXT,
  upload_status TEXT NOT NULL DEFAULT 'uploaded' CHECK (upload_status IN ('uploaded', 'deleted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_media_objects_user_sha_cat
  ON public.sync_media_objects (user_id, sha256_checksum, category)
  WHERE upload_status = 'uploaded';

CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_media_objects_object_key
  ON public.sync_media_objects (r2_object_key);
