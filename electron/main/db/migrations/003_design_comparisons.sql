CREATE TABLE design_credentials (
  owner_machine TEXT PRIMARY KEY,
  encrypted_payload TEXT NOT NULL
);
CREATE TABLE run_designs (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  stitch_project TEXT,
  stitch_screen TEXT,
  stitch_candidate JSONB,
  codex_candidate JSONB,
  decision JSONB
);
