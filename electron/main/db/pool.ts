import { Pool } from 'pg';
import type { DatabaseStatus } from '../../shared/types';
import { redactSecrets } from '../../shared/redactor';

let activePool: Pool | null = null;
let activeUrl: string | null = null;

export async function connectDatabasePool(databaseUrl: string): Promise<Pool> {
  if (activePool && activeUrl === databaseUrl) {
    return activePool;
  }

  if (activePool) {
    await activePool.end().catch(() => undefined);
    activePool = null;
    activeUrl = null;
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    max: 12,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 8000
  });

  const client = await pool.connect();
  try {
    await client.query('SELECT 1');
  } finally {
    client.release();
  }

  activePool = pool;
  activeUrl = databaseUrl;
  return pool;
}

export function getPool(): Pool {
  if (!activePool) {
    throw new Error('PostgreSQL database pool is not initialized. Configure DATABASE_URL first.');
  }
  return activePool;
}

export async function checkDatabaseHealth(configured: boolean): Promise<DatabaseStatus> {
  if (!configured) {
    return {
      configured: false,
      connected: false,
      databaseName: null,
      error: 'DATABASE_URL is not configured.'
    };
  }
  if (!activePool) {
    return {
      configured: true,
      connected: false,
      databaseName: null,
      error: 'Database pool has not connected.'
    };
  }
  try {
    const res = await activePool.query<{ current_database: string }>('SELECT current_database()');
    return {
      configured: true,
      connected: true,
      databaseName: res.rows[0]?.current_database ?? null,
      error: null
    };
  } catch (err) {
    return {
      configured: true,
      connected: false,
      databaseName: null,
      error: redactSecrets(err instanceof Error ? err.message : String(err))
    };
  }
}

export async function closeDatabasePool(): Promise<void> {
  if (activePool) {
    await activePool.end();
    activePool = null;
    activeUrl = null;
  }
}
