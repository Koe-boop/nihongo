-- Atomic shared throttling state for multi-instance app deployments.
-- Keys are HMACed in the application; this table stores no raw IP/email/session IDs.
CREATE TABLE IF NOT EXISTS public.rate_limit_buckets (
  bucket_key_hash CHAR(64) PRIMARY KEY,
  window_started_at TIMESTAMPTZ NOT NULL,
  hit_count INTEGER NOT NULL CHECK (hit_count > 0),
  expires_at TIMESTAMPTZ NOT NULL,
  last_allowed BOOLEAN NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_expires
  ON public.rate_limit_buckets (expires_at);

-- The limiter has its own login role. The normal application role and
-- Supabase Data API roles cannot inspect or alter throttle state.
REVOKE ALL PRIVILEGES ON TABLE public.rate_limit_buckets
  FROM nihongo_runtime, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.rate_limit_buckets
  TO nihongo_limiter;
