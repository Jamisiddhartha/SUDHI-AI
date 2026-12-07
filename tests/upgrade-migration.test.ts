import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { loadDatabaseEnv } from '../electron/main/config/env';
import { runMigrations } from '../electron/main/db/migrate';

describe('PostgreSQL additive upgrade migrations (v1 001_init -> latest)', () => {
  it('upgrades an existing v1 database schema preserving projects, encrypted secrets, runs, tasks, and audits', async () => {
    const env = loadDatabaseEnv(process.cwd());
    if (!env.configured || !env.databaseUrl) {
      throw new Error('DATABASE_URL must be configured in .env to run upgrade migration tests.');
    }

    const schemaName = `sudhi_upgrade_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const adminPool = new Pool({ connectionString: env.databaseUrl });
    await adminPool.query(`CREATE SCHEMA "${schemaName}"`);

    const upgradePool = new Pool({
      connectionString: env.databaseUrl,
      options: `-c search_path=${schemaName}`
    });

    try {
      const initSql = fs.readFileSync(
        path.join(process.cwd(), 'electron', 'main', 'db', 'migrations', '001_init.sql'),
        'utf8'
      );
      await upgradePool.query(initSql);
      await upgradePool.query(
        `INSERT INTO schema_migrations (version) VALUES ('001_init.sql') ON CONFLICT DO NOTHING`
      );

      // Seed realistic v1 user state before upgrading
      const projectId = 'v1-project-id';
      const connId = 'v1-codex-conn';
      const runId = 'v1-paused-run';
      const doneTaskId = 'v1-task-done';
      const pausedTaskId = 'v1-task-paused';

      await upgradePool.query(
        `INSERT INTO projects (id, name, root_path, default_branch, allowed_providers, acceptance_config)
         VALUES ($1, 'Legacy V1 App', 'D:\\legacy-v1', 'main', '["codex","antigravity"]'::jsonb, '{}'::jsonb)`,
        [projectId]
      );
      await upgradePool.query(
        `INSERT INTO provider_connections (id, provider, auth_mode, account_identity, display_label, owner_machine, status)
         VALUES ($1, 'codex', 'apiKey', 'v1@sudhi.local', 'Legacy Codex', 'legacy-host', 'connected')`,
        [connId]
      );
      await upgradePool.query(
        `INSERT INTO provider_secrets (connection_id, encrypted_payload)
         VALUES ($1, 'plain:v1-opaque-vault-payload')`,
        [connId]
      );
      await upgradePool.query(
        `INSERT INTO runs (id, project_id, prompt, planner_connection_id, status, base_commit)
         VALUES ($1, $2, 'Finish invoice flow from v1', $3, 'paused', 'abc1234')`,
        [runId, projectId, connId]
      );
      await upgradePool.query(
        `INSERT INTO tasks (id, run_id, task_key, title, description, kind, status, requires_edit, owned_files, dependencies)
         VALUES
           ($1, $3, 'api', 'Backend API', 'Done in v1', 'backend', 'completed', TRUE, '["src/api.ts"]'::jsonb, '[]'::jsonb),
           ($2, $3, 'ui', 'Frontend Form', 'Paused at upgrade', 'frontend', 'paused', TRUE, '["src/ui.tsx"]'::jsonb, '["api"]'::jsonb)`,
        [doneTaskId, pausedTaskId, runId]
      );

      // Execute additive forward migrations
      const applied = await runMigrations(upgradePool);
      expect(applied).toEqual([
        '002_run_owner.sql',
        '003_design_comparisons.sql',
        '004_stitch_resilience.sql',
        '005_managed_worker_identity.sql',
        '006_worker_leases_and_concurrency.sql',
        '007_stitch_accounts.sql',
        '008_design_choice.sql'
      ]);

      // Confirm idempotency on second boot
      const secondRun = await runMigrations(upgradePool);
      expect(secondRun).toEqual([]);

      // Confirm all v1 records survived intact and new columns/tables have sane defaults
      const projRes = await upgradePool.query('SELECT * FROM projects WHERE id = $1', [projectId]);
      expect(projRes.rows[0]?.name).toBe('Legacy V1 App');

      const secretRes = await upgradePool.query(
        'SELECT encrypted_payload FROM provider_secrets WHERE connection_id = $1',
        [connId]
      );
      expect(secretRes.rows[0]?.encrypted_payload).toBe('plain:v1-opaque-vault-payload');

      const connRes = await upgradePool.query(
        'SELECT max_concurrency FROM provider_connections WHERE id = $1',
        [connId]
      );
      expect(Number(connRes.rows[0]?.max_concurrency)).toBe(1);

      const runRes = await upgradePool.query('SELECT status, owner_machine FROM runs WHERE id = $1', [runId]);
      expect(runRes.rows[0]?.status).toBe('paused');
      expect(runRes.rows[0]?.owner_machine).toBe('legacy-host');

      const tasksRes = await upgradePool.query(
        'SELECT id, status, routing_json, accepted_model FROM tasks WHERE run_id = $1 ORDER BY task_key ASC',
        [runId]
      );
      expect(tasksRes.rows.map((r) => ({ id: r.id, status: r.status }))).toEqual([
        { id: doneTaskId, status: 'completed' },
        { id: pausedTaskId, status: 'paused' }
      ]);

      // Verify new worker_leases & design tables are queryable after migration
      const tablesRes = await upgradePool.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = $1`,
        [schemaName]
      );
      const tableNames = new Set(tablesRes.rows.map((r) => r.table_name));
      expect(tableNames.has('worker_leases')).toBe(true);
      expect(tableNames.has('run_designs')).toBe(true);
      expect(tableNames.has('design_credentials')).toBe(true);
      expect(tableNames.has('stitch_accounts')).toBe(true);
      expect(tableNames.has('stitch_oauth_app_config')).toBe(true);
    } finally {
      await upgradePool.end().catch(() => undefined);
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => undefined);
      await adminPool.end().catch(() => undefined);
    }
  });
});
