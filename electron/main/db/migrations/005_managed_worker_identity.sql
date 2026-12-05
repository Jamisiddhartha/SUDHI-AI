CREATE UNIQUE INDEX IF NOT EXISTS managed_gemini_identity
  ON provider_connections(owner_machine, account_identity)
  WHERE provider = 'managed_api' AND auth_mode = 'gemini-api' AND account_identity LIKE 'gemini-key:%';
