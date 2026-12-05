import crypto from 'node:crypto';
import http from 'node:http';
import type { TeamServerStatus } from '../../shared/types';
import {
  computeTeamBoardSummary,
  listAuditsForProject,
  listConnections,
  listProjects,
  listRunsByProject,
  listTasksForRun
} from '../db/repositories';
import type { RunEngine } from '../engine/scheduler';

function safeEqualBearer(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const supplied = authHeader.slice(7).trim();
  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

export class TeamBoardServer {
  private server: http.Server | null = null;
  private url: string | null = null;
  private authToken: string | null = null;

  constructor(private readonly runEngine?: RunEngine) {}

  getStatus(): TeamServerStatus {
    return {
      running: Boolean(this.server),
      url: this.url,
      authToken: this.authToken
    };
  }

  async start(options?: { host?: string; port?: number; token?: string }): Promise<TeamServerStatus> {
    if (this.server) return this.getStatus();

    const host = options?.host ?? '127.0.0.1';
    const port = options?.port ?? 0;
    const token = options?.token?.trim() || crypto.randomBytes(24).toString('hex');

    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url ?? '/', `http://${host}`);
        if (reqUrl.pathname === '/api/health') {
          sendJson(res, 200, { ok: true, service: 'sudhi-ai-team-board' });
          return;
        }

        if (!safeEqualBearer(req.headers.authorization, token)) {
          sendJson(res, 401, { error: 'Unauthorized. Supply a valid Bearer token.' });
          return;
        }

        const ctrlMatch = /^\/api\/runs\/([^/]+)\/(pause|resume)$/.exec(reqUrl.pathname);
        if (req.method === 'POST' && ctrlMatch?.[1] && ctrlMatch[2]) {
          if (!this.runEngine) {
            sendJson(res, 501, { error: 'RunEngine control unavailable on this server.' });
            return;
          }
          const runId = decodeURIComponent(ctrlMatch[1]);
          if (ctrlMatch[2] === 'pause') {
            await this.runEngine.pauseRun(runId);
          } else {
            await this.runEngine.resumeRun(runId);
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }

        if (reqUrl.pathname === '/api/team/board') {
          const connections = await listConnections();
          const summary = computeTeamBoardSummary(connections);
          const sanitizedConnections = connections.map((c) => ({
            id: c.id,
            provider: c.provider,
            authMode: c.authMode,
            accountIdentity: c.accountIdentity,
            displayLabel: c.displayLabel,
            ownerMachine: c.ownerMachine,
            planTier: c.planTier,
            status: c.status,
            activeSessions: c.activeSessions,
            rateLimitResetAt: c.rateLimitResetAt,
            lastCheckedAt: c.lastCheckedAt
          }));
          sendJson(res, 200, { summary, connections: sanitizedConnections });
          return;
        }

        if (reqUrl.pathname === '/api/projects') {
          sendJson(res, 200, { projects: await listProjects() });
          return;
        }

        const runsMatch = /^\/api\/projects\/([^/]+)\/runs$/.exec(reqUrl.pathname);
        if (runsMatch?.[1]) {
          sendJson(res, 200, { runs: await listRunsByProject(decodeURIComponent(runsMatch[1])) });
          return;
        }

        const tasksMatch = /^\/api\/runs\/([^/]+)\/tasks$/.exec(reqUrl.pathname);
        if (tasksMatch?.[1]) {
          sendJson(res, 200, { tasks: await listTasksForRun(decodeURIComponent(tasksMatch[1])) });
          return;
        }

        const auditsMatch = /^\/api\/projects\/([^/]+)\/audits$/.exec(reqUrl.pathname);
        if (auditsMatch?.[1]) {
          sendJson(res, 200, {
            audits: await listAuditsForProject(decodeURIComponent(auditsMatch[1]))
          });
          return;
        }

        sendJson(res, 404, { error: 'Not found' });
      } catch (err) {
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : 'Internal server error'
        });
      }
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve());
    });

    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Failed to resolve Team Board HTTP server address.');
    }

    this.server = server;
    this.url = `http://${host}:${addr.port}`;
    this.authToken = token;
    return this.getStatus();
  }

  async stop(): Promise<TeamServerStatus> {
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server!.close(() => resolve());
      });
      this.server = null;
      this.url = null;
      this.authToken = null;
    }
    return this.getStatus();
  }
}
