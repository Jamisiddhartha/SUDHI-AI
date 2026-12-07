CREATE TABLE IF NOT EXISTS stitch_accounts (
  id TEXT PRIMARY KEY,
  owner_machine TEXT NOT NULL,
  auth_mode TEXT NOT NULL CHECK (auth_mode IN ('oauth_pkce', 'api_key')),
  account_email TEXT NULL,
  display_label TEXT NOT NULL,
  gcp_project_id TEXT NULL,
  oauth_client_id TEXT NULL,
  status TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'needs_auth', 'rate_limited', 'error')),
  rate_limit_reset_at TIMESTAMPTZ NULL,
  last_checked_at TIMESTAMPTZ NULL,
  last_error TEXT NULL,
  encrypted_payload TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stitch_accounts_owner ON stitch_accounts(owner_machine, created_at ASC);

CREATE TABLE IF NOT EXISTS stitch_oauth_app_config (
  owner_machine TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  encrypted_payload TEXT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE run_designs
  ADD COLUMN IF NOT EXISTS stitch_account_id TEXT NULL REFERENCES stitch_accounts(id) ON DELETE SET NULL;
