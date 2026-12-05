ALTER TABLE provider_connections
  ADD COLUMN IF NOT EXISTS max_concurrency INTEGER NOT NULL DEFAULT 1
    CHECK (max_concurrency >= 1 AND max_concurrency <= 10);

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS routing_json JSONB NULL,
  ADD COLUMN IF NOT EXISTS accepted_model TEXT NULL,
  ADD COLUMN IF NOT EXISTS accepted_effort TEXT NULL;

CREATE TABLE IF NOT EXISTS worker_leases (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES provider_connections(id) ON DELETE CASCADE,
  owner_machine TEXT NOT NULL,
  lease_token TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_worker_leases_run_expires ON worker_leases(run_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_worker_leases_connection ON worker_leases(connection_id);
