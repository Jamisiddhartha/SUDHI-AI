CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS app_settings (
  id TEXT PRIMARY KEY,
  antigravity_cli_path TEXT NULL,
  codex_cli_path TEXT NULL,
  browser_executable_path TEXT NULL,
  max_parallel_tasks INTEGER NOT NULL DEFAULT 3 CHECK (max_parallel_tasks >= 1 AND max_parallel_tasks <= 16),
  max_task_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_task_attempts >= 1 AND max_task_attempts <= 10),
  team_owner_name TEXT NOT NULL,
  require_command_approval BOOLEAN NOT NULL DEFAULT TRUE,
  command_denylist JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL UNIQUE,
  default_branch TEXT NOT NULL,
  allowed_providers JSONB NOT NULL DEFAULT '[]'::jsonb,
  acceptance_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS project_attachments (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  file_path TEXT NOT NULL,
  label TEXT NOT NULL,
  media_type TEXT NOT NULL,
  read_only BOOLEAN NOT NULL DEFAULT TRUE,
  byte_size BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (project_id, file_path)
);

CREATE TABLE IF NOT EXISTS provider_connections (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('antigravity', 'codex', 'managed_api')),
  auth_mode TEXT NOT NULL,
  account_identity TEXT NULL,
  display_label TEXT NOT NULL,
  owner_machine TEXT NOT NULL,
  plan_tier TEXT NULL,
  status TEXT NOT NULL,
  active_sessions INTEGER NOT NULL DEFAULT 0,
  quota_json JSONB NULL,
  rate_limit_reset_at TIMESTAMPTZ NULL,
  permitted_project_ids JSONB NULL,
  spending_limit_usd NUMERIC(12, 4) NULL,
  spent_usd NUMERIC(12, 4) NOT NULL DEFAULT 0,
  binary_path TEXT NULL,
  available_models JSONB NOT NULL DEFAULT '[]'::jsonb,
  selected_model TEXT NULL,
  last_checked_at TIMESTAMPTZ NULL,
  last_error TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS provider_secrets (
  connection_id TEXT PRIMARY KEY REFERENCES provider_connections(id) ON DELETE CASCADE,
  encrypted_payload TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL,
  planner_connection_id TEXT NULL REFERENCES provider_connections(id) ON DELETE SET NULL,
  status TEXT NOT NULL,
  base_commit TEXT NULL,
  base_branch TEXT NULL,
  integration_branch TEXT NULL,
  integration_worktree_path TEXT NULL,
  combined_diff TEXT NULL,
  inspection_json JSONB NULL,
  plan_json JSONB NULL,
  verification_json JSONB NULL,
  secret_scan_json JSONB NULL,
  error_message TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  task_key TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  preferred_provider TEXT NULL,
  assigned_connection_id TEXT NULL REFERENCES provider_connections(id) ON DELETE SET NULL,
  assigned_label TEXT NULL,
  session_id TEXT NULL,
  worktree_path TEXT NULL,
  branch_name TEXT NULL,
  requires_edit BOOLEAN NOT NULL DEFAULT TRUE,
  owned_files JSONB NOT NULL DEFAULT '[]'::jsonb,
  dependencies JSONB NOT NULL DEFAULT '[]'::jsonb,
  api_contract JSONB NULL,
  acceptance_checks JSONB NOT NULL DEFAULT '[]'::jsonb,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  last_error_signature TEXT NULL,
  waiting_reason TEXT NULL,
  output_summary TEXT NULL,
  error_message TEXT NULL,
  checkpoint_json JSONB NULL,
  started_at TIMESTAMPTZ NULL,
  finished_at TIMESTAMPTZ NULL,
  UNIQUE (run_id, task_key)
);

CREATE TABLE IF NOT EXISTS task_attempts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL,
  connection_id TEXT NULL REFERENCES provider_connections(id) ON DELETE SET NULL,
  session_id TEXT NULL,
  status TEXT NOT NULL,
  error_message TEXT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ NULL
);

CREATE TABLE IF NOT EXISTS approval_requests (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  task_id TEXT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  external_request_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL,
  decision_json JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ NULL
);

CREATE TABLE IF NOT EXISTS run_events (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  task_id TEXT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  level TEXT NOT NULL,
  category TEXT NOT NULL,
  message TEXT NOT NULL,
  metadata_json JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_records (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  commit_sha TEXT NOT NULL,
  accepted_by TEXT NOT NULL,
  diff_scan_json JSONB NOT NULL,
  verification_evidence_json JSONB NULL,
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  pushed_remote TEXT NULL,
  pushed_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_runs_project_created ON runs(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_run_status ON tasks(run_id, status);
CREATE INDEX IF NOT EXISTS idx_events_run_created ON run_events(run_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_approvals_run_status ON approval_requests(run_id, status);
