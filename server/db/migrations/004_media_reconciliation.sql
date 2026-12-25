-- Additive queue for exact object keys left behind when media metadata writes
-- have an ambiguous outcome. No existing rows or objects are changed.
CREATE TABLE IF NOT EXISTS public.media_reconciliation (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL UNIQUE,
  sha256_checksum TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('audio-files', 'speaking-recordings')),
  storage_provider TEXT NOT NULL CHECK (storage_provider IN ('cloudflare-r2', 'local-preview')),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_media_reconciliation_user_status
  ON public.media_reconciliation (user_id, status, created_at);
