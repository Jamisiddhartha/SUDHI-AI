ALTER TABLE runs ADD COLUMN IF NOT EXISTS owner_machine TEXT;

UPDATE runs
SET owner_machine = provider_connections.owner_machine
FROM provider_connections
WHERE runs.planner_connection_id = provider_connections.id
  AND runs.owner_machine IS NULL;

CREATE INDEX IF NOT EXISTS runs_owner_status_idx ON runs (owner_machine, status);
