-- Phase 5.3.2: durable transcription job records and queue state.
-- The R2 object key is verified against the caller's sync media metadata by
-- the authenticated API before a job is created. No binary data is stored here.
CREATE TABLE IF NOT EXISTS public.transcription_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  media_key TEXT NOT NULL,
  r2_bucket TEXT,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'completed', 'failed')),
  metadata JSONB NOT NULL,
  error_code TEXT,
  error_message TEXT,
  claim_token TEXT,
  claimed_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (char_length(id) BETWEEN 8 AND 64),
  CHECK (char_length(media_key) BETWEEN 1 AND 512),
  CHECK (r2_bucket IS NULL OR char_length(r2_bucket) BETWEEN 3 AND 63),
  CHECK (error_code IS NULL OR char_length(error_code) BETWEEN 1 AND 64),
  CHECK (error_message IS NULL OR char_length(error_message) <= 500),
  CHECK (claim_token IS NULL OR char_length(claim_token) BETWEEN 8 AND 128),
  CHECK (
    (status = 'queued' AND claim_token IS NULL AND claimed_at IS NULL
      AND started_at IS NULL AND completed_at IS NULL)
    OR (status = 'processing' AND claim_token IS NOT NULL
      AND claimed_at IS NOT NULL AND started_at IS NOT NULL
      AND completed_at IS NULL)
    OR (status IN ('completed', 'failed') AND completed_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_transcription_jobs_user_created
  ON public.transcription_jobs (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_transcription_jobs_user_status
  ON public.transcription_jobs (user_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_transcription_jobs_status_queue
  ON public.transcription_jobs (status, created_at ASC, id ASC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_transcription_jobs_claim_token
  ON public.transcription_jobs (claim_token)
  WHERE claim_token IS NOT NULL;
