ALTER TABLE run_designs
  ADD COLUMN IF NOT EXISTS wait_reason TEXT NULL,
  ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS last_error_kind TEXT NULL,
  ADD COLUMN IF NOT EXISTS design_mode TEXT NOT NULL DEFAULT 'wait_for_both';

CREATE INDEX IF NOT EXISTS idx_run_designs_wait_retry
  ON run_designs(next_retry_at)
  WHERE next_retry_at IS NOT NULL;
