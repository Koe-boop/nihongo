-- =============================================================================
-- Nihongo Studio — Initial PostgreSQL Cloud Sync Foundation Schema (Migration 001)
-- Maps 1:1 to IndexedDB nihongo_studio_db v3 (12 object stores) plus
-- user profiles, device registry, sync cursors, and revision history.
-- Binary media payloads (audioFiles.blob, speakingRecordings.blob) are stored
-- in Cloudflare R2; PostgreSQL stores metadata, checksums, and R2 object keys.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.user_profiles (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  auth_provider TEXT,
  auth_subject TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'pending_deletion')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_user_profiles_provider_subject
  ON public.user_profiles (auth_provider, auth_subject)
  WHERE auth_provider IS NOT NULL AND auth_subject IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  device_name TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'unknown'
    CHECK (platform IN ('web-desktop', 'web-android', 'web-ios', 'web-other', 'unknown')),
  user_agent TEXT,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_devices_user_last_seen
  ON public.devices (user_id, last_seen_at DESC);

-- 1. userSettings
CREATE TABLE IF NOT EXISTS public.user_settings (
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  learner_name TEXT NOT NULL DEFAULT '',
  japanese_level TEXT NOT NULL DEFAULT 'JLPT N5',
  preferred_translation_language TEXT NOT NULL DEFAULT 'Burmese'
    CHECK (preferred_translation_language IN ('Burmese', 'English', 'Burmese & English')),
  theme TEXT NOT NULL DEFAULT 'light' CHECK (theme IN ('light', 'dark')),
  default_playback_speed DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  auto_advance_transcript BOOLEAN NOT NULL DEFAULT TRUE,
  microphone_input_gain_hint TEXT NOT NULL DEFAULT 'standard'
    CHECK (microphone_input_gain_hint IN ('standard', 'boosted')),
  display_layers JSONB NOT NULL DEFAULT '{}'::jsonb,
  daily_goals JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sync_version BIGINT NOT NULL DEFAULT 1,
  origin_device_id TEXT,
  deleted_at TIMESTAMPTZ,
  client_updated_at TIMESTAMPTZ,
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id)
);

-- 2. learningMaterials
CREATE TABLE IF NOT EXISTS public.learning_materials (
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  source_type TEXT NOT NULL
    CHECK (source_type IN ('audio-file', 'video-file', 'youtube', 'tiktok', 'sample')),
  source_label TEXT NOT NULL DEFAULT '',
  source_url TEXT,
  embed_url TEXT,
  video_id TEXT,
  video_title TEXT,
  audio_file_id TEXT,
  server_media_key TEXT,
  transcription_job_id TEXT,
  transcript_id TEXT,
  transcript_status TEXT,
  transcript_status_message TEXT,
  transcript_error TEXT,
  processing_percent DOUBLE PRECISION,
  processing_logs JSONB,
  chunk_progress JSONB,
  chunks JSONB,
  storage_warning TEXT,
  file_name TEXT,
  file_size_bytes BIGINT CHECK (file_size_bytes IS NULL OR file_size_bytes >= 0),
  duration_seconds DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  level TEXT NOT NULL DEFAULT 'N4' CHECK (level IN ('N5', 'N4', 'N3', 'N2', 'N1')),
  is_sample BOOLEAN NOT NULL DEFAULT FALSE,
  last_played_position DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (last_played_position >= 0),
  last_practiced_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_accessed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sync_version BIGINT NOT NULL DEFAULT 1,
  origin_device_id TEXT,
  deleted_at TIMESTAMPTZ,
  client_updated_at TIMESTAMPTZ,
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_learning_materials_user_last_accessed
  ON public.learning_materials (user_id, last_accessed_at DESC);
CREATE INDEX IF NOT EXISTS idx_learning_materials_user_sync
  ON public.learning_materials (user_id, server_updated_at DESC);

-- 3. audioFiles (Metadata + R2 reference only; binary blob resides in Cloudflare R2)
CREATE TABLE IF NOT EXISTS public.audio_files (
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  material_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  duration_seconds DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  storage_provider TEXT NOT NULL DEFAULT 'cloudflare-r2',
  r2_bucket TEXT,
  r2_object_key TEXT,
  sha256_checksum TEXT,
  etag TEXT,
  upload_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (upload_status IN ('pending', 'uploaded', 'failed', 'deleted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sync_version BIGINT NOT NULL DEFAULT 1,
  origin_device_id TEXT,
  deleted_at TIMESTAMPTZ,
  client_updated_at TIMESTAMPTZ,
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id, material_id)
    REFERENCES public.learning_materials(user_id, id)
    ON DELETE CASCADE
    DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX IF NOT EXISTS idx_audio_files_user_material
  ON public.audio_files (user_id, material_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_audio_files_r2_object_key
  ON public.audio_files (r2_object_key)
  WHERE r2_object_key IS NOT NULL;

-- 4. transcripts
CREATE TABLE IF NOT EXISTS public.transcripts (
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  material_id TEXT NOT NULL,
  video_id TEXT,
  language TEXT NOT NULL DEFAULT 'ja',
  timestamps_available BOOLEAN,
  is_sample BOOLEAN NOT NULL DEFAULT FALSE,
  sentences_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sync_version BIGINT NOT NULL DEFAULT 1,
  origin_device_id TEXT,
  deleted_at TIMESTAMPTZ,
  client_updated_at TIMESTAMPTZ,
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id),
  UNIQUE (user_id, material_id),
  FOREIGN KEY (user_id, material_id)
    REFERENCES public.learning_materials(user_id, id)
    ON DELETE CASCADE
    DEFERRABLE INITIALLY DEFERRED
);

-- 5. transcriptSentences
CREATE TABLE IF NOT EXISTS public.transcript_sentences (
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  sentence_id TEXT NOT NULL,
  transcript_id TEXT NOT NULL,
  sentence_index INTEGER NOT NULL CHECK (sentence_index >= 0),
  start_time DOUBLE PRECISION,
  end_time DOUBLE PRECISION,
  timestamps_available BOOLEAN,
  japanese TEXT NOT NULL DEFAULT '',
  hiragana TEXT NOT NULL DEFAULT '',
  romaji TEXT NOT NULL DEFAULT '',
  burmese TEXT NOT NULL DEFAULT '',
  english TEXT,
  confidence DOUBLE PRECISION,
  sync_version BIGINT NOT NULL DEFAULT 1,
  origin_device_id TEXT,
  deleted_at TIMESTAMPTZ,
  client_updated_at TIMESTAMPTZ,
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id, transcript_id)
    REFERENCES public.transcripts(user_id, id)
    ON DELETE CASCADE
    DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX IF NOT EXISTS idx_transcript_sentences_user_transcript_idx
  ON public.transcript_sentences (user_id, transcript_id, sentence_index);

-- 6. vocabulary
CREATE TABLE IF NOT EXISTS public.vocabulary (
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  word TEXT NOT NULL,
  hiragana TEXT NOT NULL DEFAULT '',
  kanji TEXT NOT NULL DEFAULT '',
  romaji TEXT NOT NULL DEFAULT '',
  burmese_meaning TEXT NOT NULL DEFAULT '',
  english_meaning TEXT,
  example_sentence TEXT NOT NULL DEFAULT '',
  example_translation TEXT NOT NULL DEFAULT '',
  jlpt_level TEXT NOT NULL DEFAULT 'N4' CHECK (jlpt_level IN ('N5', 'N4', 'N3', 'N2', 'N1')),
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  source_material_id TEXT,
  source_material_title TEXT,
  source_sentence_id TEXT,
  learned BOOLEAN NOT NULL DEFAULT FALSE,
  review_count INTEGER NOT NULL DEFAULT 0 CHECK (review_count >= 0),
  next_review_date TIMESTAMPTZ,
  is_sample BOOLEAN NOT NULL DEFAULT FALSE,
  date_added TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sync_version BIGINT NOT NULL DEFAULT 1,
  origin_device_id TEXT,
  deleted_at TIMESTAMPTZ,
  client_updated_at TIMESTAMPTZ,
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_vocabulary_user_jlpt
  ON public.vocabulary (user_id, jlpt_level);
CREATE INDEX IF NOT EXISTS idx_vocabulary_user_review
  ON public.vocabulary (user_id, next_review_date);
CREATE INDEX IF NOT EXISTS idx_vocabulary_user_date_added
  ON public.vocabulary (user_id, date_added DESC);

-- 7. practiceSessions
CREATE TABLE IF NOT EXISTS public.practice_sessions (
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('listening', 'speaking', 'shadowing', 'vocabulary')),
  material_id TEXT,
  duration_seconds DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  items_completed INTEGER NOT NULL DEFAULT 0 CHECK (items_completed >= 0),
  notes TEXT,
  date TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sync_version BIGINT NOT NULL DEFAULT 1,
  origin_device_id TEXT,
  deleted_at TIMESTAMPTZ,
  client_updated_at TIMESTAMPTZ,
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_practice_sessions_user_date
  ON public.practice_sessions (user_id, date DESC);

-- 8. shadowingSessions
CREATE TABLE IF NOT EXISTS public.shadowing_sessions (
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  material_id TEXT NOT NULL,
  practice_mode TEXT NOT NULL
    CHECK (practice_mode IN ('listen-first', 'listen-repeat', 'record-compare', 'sentence-loop', 'full-shadowing')),
  sentences_practiced INTEGER NOT NULL DEFAULT 0 CHECK (sentences_practiced >= 0),
  duration_seconds DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  last_sentence_index INTEGER NOT NULL DEFAULT 0 CHECK (last_sentence_index >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sync_version BIGINT NOT NULL DEFAULT 1,
  origin_device_id TEXT,
  deleted_at TIMESTAMPTZ,
  client_updated_at TIMESTAMPTZ,
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id, material_id)
    REFERENCES public.learning_materials(user_id, id)
    ON DELETE CASCADE
    DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX IF NOT EXISTS idx_shadowing_sessions_user_material
  ON public.shadowing_sessions (user_id, material_id);

-- 9. speakingRecordings (Metadata + R2 reference only; binary blob resides in Cloudflare R2)
CREATE TABLE IF NOT EXISTS public.speaking_recordings (
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  sentence_id TEXT,
  material_id TEXT,
  target_japanese TEXT NOT NULL DEFAULT '',
  recognized_transcript TEXT,
  duration_seconds DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  mode TEXT NOT NULL CHECK (mode IN ('speaking', 'shadowing')),
  storage_provider TEXT NOT NULL DEFAULT 'cloudflare-r2',
  r2_bucket TEXT,
  r2_object_key TEXT,
  sha256_checksum TEXT,
  etag TEXT,
  upload_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (upload_status IN ('pending', 'uploaded', 'failed', 'deleted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sync_version BIGINT NOT NULL DEFAULT 1,
  origin_device_id TEXT,
  deleted_at TIMESTAMPTZ,
  client_updated_at TIMESTAMPTZ,
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_speaking_recordings_user_created
  ON public.speaking_recordings (user_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_speaking_recordings_r2_object_key
  ON public.speaking_recordings (r2_object_key)
  WHERE r2_object_key IS NOT NULL;

-- 10. learningProgress
CREATE TABLE IF NOT EXISTS public.learning_progress (
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  total_listening_seconds DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (total_listening_seconds >= 0),
  speaking_practice_count INTEGER NOT NULL DEFAULT 0 CHECK (speaking_practice_count >= 0),
  shadowing_practice_count INTEGER NOT NULL DEFAULT 0 CHECK (shadowing_practice_count >= 0),
  vocabulary_learned_count INTEGER NOT NULL DEFAULT 0 CHECK (vocabulary_learned_count >= 0),
  streak_days INTEGER NOT NULL DEFAULT 0 CHECK (streak_days >= 0),
  last_active_date TEXT NOT NULL DEFAULT '',
  today_date TEXT NOT NULL DEFAULT '',
  today_listening_seconds DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (today_listening_seconds >= 0),
  today_speaking_count INTEGER NOT NULL DEFAULT 0 CHECK (today_speaking_count >= 0),
  today_shadowing_count INTEGER NOT NULL DEFAULT 0 CHECK (today_shadowing_count >= 0),
  today_vocabulary_count INTEGER NOT NULL DEFAULT 0 CHECK (today_vocabulary_count >= 0),
  sync_version BIGINT NOT NULL DEFAULT 1,
  origin_device_id TEXT,
  deleted_at TIMESTAMPTZ,
  client_updated_at TIMESTAMPTZ,
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id)
);

-- 11. conversationHistory
CREATE TABLE IF NOT EXISTS public.conversation_history (
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  mode TEXT NOT NULL,
  level TEXT NOT NULL,
  messages JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sync_version BIGINT NOT NULL DEFAULT 1,
  origin_device_id TEXT,
  deleted_at TIMESTAMPTZ,
  client_updated_at TIMESTAMPTZ,
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_conversation_history_user_updated
  ON public.conversation_history (user_id, updated_at DESC);

-- 12. subtitleProjects
CREATE TABLE IF NOT EXISTS public.subtitle_projects (
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  video_source_type TEXT NOT NULL DEFAULT 'none'
    CHECK (video_source_type IN ('none', 'youtube', 'local')),
  youtube_url TEXT,
  youtube_video_id TEXT,
  local_video_name TEXT,
  segments JSONB NOT NULL DEFAULT '[]'::jsonb,
  unmatched_burmese JSONB NOT NULL DEFAULT '[]'::jsonb,
  display_settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  preserve_katakana BOOLEAN NOT NULL DEFAULT TRUE,
  phonetic_particles BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sync_version BIGINT NOT NULL DEFAULT 1,
  origin_device_id TEXT,
  deleted_at TIMESTAMPTZ,
  client_updated_at TIMESTAMPTZ,
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_subtitle_projects_user_updated
  ON public.subtitle_projects (user_id, updated_at DESC);

-- 13. Sync Cursors & Per-Device Checkpoints
CREATE TABLE IF NOT EXISTS public.sync_metadata (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  device_id TEXT REFERENCES public.devices(id) ON DELETE SET NULL,
  entity_type TEXT NOT NULL,
  last_cursor BIGINT NOT NULL DEFAULT 0 CHECK (last_cursor >= 0),
  last_synced_at TIMESTAMPTZ,
  checkpoint_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_metadata_user_device_entity
  ON public.sync_metadata (user_id, COALESCE(device_id, ''), entity_type);

-- 14. Append-Only Record Revision History for Conflict Resolution
CREATE TABLE IF NOT EXISTS public.record_revisions (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  device_id TEXT REFERENCES public.devices(id) ON DELETE SET NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  revision_number BIGINT NOT NULL CHECK (revision_number >= 1),
  operation TEXT NOT NULL CHECK (operation IN ('create', 'update', 'delete')),
  payload_checksum TEXT,
  changed_fields JSONB NOT NULL DEFAULT '[]'::jsonb,
  client_updated_at TIMESTAMPTZ,
  server_recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, entity_type, entity_id, revision_number)
);

CREATE INDEX IF NOT EXISTS idx_record_revisions_user_recorded
  ON public.record_revisions (user_id, server_recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_record_revisions_user_entity
  ON public.record_revisions (user_id, entity_type, entity_id);
