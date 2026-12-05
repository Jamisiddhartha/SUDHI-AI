import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadDatabaseEnv } from '../electron/main/config/env';
import { runMigrations } from '../electron/main/db/migrate';
import { closeDatabasePool, connectDatabasePool } from '../electron/main/db/pool';
import { TeamBoardServer } from '../electron/main/team/team-server';

let server: TeamBoardServer;

beforeAll(async () => {
  const env = loadDatabaseEnv(process.cwd());
  if (!env.configured || !env.databaseUrl) {
    throw new Error('DATABASE_URL must be configured in .env');
  }
  const pool = await connectDatabasePool(env.databaseUrl);
  await runMigrations(pool);
  server = new TeamBoardServer();
  await server.start({ port: 0 });
});

afterAll(async () => {
  await server.stop();
  await closeDatabasePool().catch(() => undefined);
});

describe('Authenticated Team Board HTTP API Server', () => {
  it('enforces Bearer token authentication and serves live PostgreSQL team data', async () => {
    const status = server.getStatus();
    expect(status.running).toBe(true);
    expect(status.url).toBeTruthy();
    expect(status.authToken).toBeTruthy();

    const health = await fetch(`${status.url}/api/health`);
    expect(health.status).toBe(200);

    const unauth = await fetch(`${status.url}/api/team/board`);
    expect(unauth.status).toBe(401);

    const wrongToken = await fetch(`${status.url}/api/team/board`, {
      headers: { Authorization: 'Bearer invalid-token' }
    });
    expect(wrongToken.status).toBe(401);

    const authed = await fetch(`${status.url}/api/team/board`, {
      headers: { Authorization: `Bearer ${status.authToken}` }
    });
    expect(authed.status).toBe(200);
    const body = (await authed.json()) as {
      summary: Array<{ provider: string }>;
      connections: Array<Record<string, unknown>>;
    };
    expect(body.summary.map((s) => s.provider)).toEqual(['antigravity', 'codex', 'managed_api']);
    for (const c of body.connections) {
      expect(c.binaryPath).toBeUndefined();
    }
  });
});
