import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';

function locateMigrationsDir(): string {
  const candidates = [
    path.join(__dirname, 'migrations'),
    path.join(process.cwd(), 'electron', 'main', 'db', 'migrations'),
    path.join(process.cwd(), 'dist-electron', 'migrations')
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      return dir;
    }
  }
  throw new Error(`Could not locate SQL migrations directory. Checked: ${candidates.join(', ')}`);
}

export async function runMigrations(pool: Pool): Promise<string[]> {
  const migrationsDir = locateMigrationsDir();
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const client = await pool.connect();
  const appliedNow: string[] = [];

  try {
    await client.query('SELECT pg_advisory_lock(731211, 1)');
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const existing = await client.query<{ version: string }>('SELECT version FROM schema_migrations');
    const appliedSet = new Set(existing.rows.map((r) => r.version));

    for (const file of files) {
      if (appliedSet.has(file)) continue;
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT DO NOTHING', [
          file
        ]);
        await client.query('COMMIT');
        appliedNow.push(file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
    return appliedNow;
  } finally {
    await client.query('SELECT pg_advisory_unlock(731211, 1)').catch(() => undefined);
    client.release();
  }
}
