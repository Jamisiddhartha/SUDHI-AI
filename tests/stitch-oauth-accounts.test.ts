import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadDatabaseEnv } from '../electron/main/config/env';
import { runMigrations } from '../electron/main/db/migrate';
import { closeDatabasePool, connectDatabasePool, getPool } from '../electron/main/db/pool';
import {
  defaultTeamOwner,
  getOrCreateAppSettings,
  getRunById,
  listTasksForRun,
  updateProjectConfig,
  upsertConnection,
  upsertProject
} from '../electron/main/db/repositories';
import { getDesignReview } from '../electron/main/db/designs';
import { renderDesign } from '../electron/main/engine/design';
import { RunEngine } from '../electron/main/engine/scheduler';
import { initializeGitRepository, removeWorktreeAndBranch } from '../electron/main/git/git-service';
import { discoverBinaries } from '../electron/main/providers/discovery';
import { ProviderManager } from '../electron/main/providers/manager';
import {
  connectStitchWithOAuth,
  deleteStitchAccount,
  getStitchAccountById,
  resolveStitchAccountCredential,
  saveStitchOAuthAppConfig,
  StitchOAuthError
} from '../electron/main/providers/stitch-oauth';
import { encryptSecretPayload } from '../electron/main/security/vault';
import { redactSecrets } from '../electron/shared/redactor';
import type { RunPlan } from '../electron/shared/types';

vi.mock('../electron/shared/design', async original => ({
  ...await original<typeof import('../electron/shared/design')>(),
  designChoiceWindowMs: 50
}));

const sdkClientConfigs: Array<{ accessToken?: string; apiKey?: string; projectId?: string }> = [];
let stitchCallBehavior: 'ok' | 'quota' | 'unauthorized' = 'ok';

vi.mock('electron', () => ({
  shell: { openExternal: vi.fn(async () => undefined) },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text: string) => Buffer.from(`vitest-enc:${text}`, 'utf8'),
    decryptStringAsync: async (buf: Buffer) => {
      const s = buf.toString('utf8');
      return {
        result: s.startsWith('vitest-enc:') ? s.slice('vitest-enc:'.length) : s,
        shouldReEncrypt: false
      };
    }
  }
}));

vi.mock('@google/stitch-sdk', () => {
  class StitchToolClient {
    config: { accessToken?: string; apiKey?: string; projectId?: string };
    constructor(cfg: { accessToken?: string; apiKey?: string; projectId?: string }) {
      this.config = cfg;
      sdkClientConfigs.push(cfg);
    }
    async close() {}
  }
  class Stitch {
    client: StitchToolClient;
    constructor(client: StitchToolClient) {
      this.client = client;
    }
    async projects() {
      return [];
    }
    private makeProject(projectId: string) {
      return {
        projectId,
        screens: async () => [],
        generate: async () => {
          if (stitchCallBehavior === 'quota') {
            throw Object.assign(new Error('HTTP 429 Daily quota allowance exhausted'), {
              status: 429,
              retryAfterMs: 300_000
            });
          }
          if (stitchCallBehavior === 'unauthorized') {
            throw Object.assign(new Error('HTTP 401 Unauthenticated: invalid authentication credentials'), {
              status: 401
            });
          }
          return {
            screenId: 's-oauth-1',
            getHtml: async () => 'https://googleusercontent.com/html',
            getImage: async () => 'https://googleusercontent.com/img'
          };
        }
      };
    }
    project(id: string) {
      return this.makeProject(id);
    }
    async createProject() {
      return this.makeProject('p-oauth-test');
    }
  }
  return { Stitch, StitchToolClient };
});

const cleanupAccountIds: string[] = [];
const cleanupProjects: string[] = [];
const cleanupConns: string[] = [];
const cleanupDirs: Array<{ dir: string; runIds: string[] }> = [];

beforeAll(async () => {
  const cfg = loadDatabaseEnv(process.cwd());
  if (!cfg.configured || !cfg.databaseUrl) {
    throw new Error('DATABASE_URL must be configured in .env');
  }
  await runMigrations(await connectDatabasePool(cfg.databaseUrl));
});

beforeEach(() => {
  sdkClientConfigs.length = 0;
  stitchCallBehavior = 'ok';
});

afterAll(async () => {
  vi.unstubAllGlobals();
  for (const item of cleanupDirs) {
    for (const runId of item.runIds) {
      for (const t of await listTasksForRun(runId).catch(() => [])) {
        await removeWorktreeAndBranch(item.dir, t.worktreePath, t.branchName).catch(() => undefined);
      }
      const run = await getRunById(runId).catch(() => null);
      if (run) {
        await removeWorktreeAndBranch(item.dir, run.integrationWorktreePath, run.integrationBranch).catch(() => undefined);
      }
    }
    fs.rmSync(item.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
  for (const id of cleanupProjects) {
    await getPool().query('DELETE FROM projects WHERE id = $1', [id]).catch(() => undefined);
  }
  for (const id of cleanupConns) {
    await getPool().query('DELETE FROM provider_connections WHERE id = $1', [id]).catch(() => undefined);
  }
  for (const id of cleanupAccountIds) {
    await deleteStitchAccount(id).catch(() => undefined);
  }
  await getPool()
    .query('DELETE FROM stitch_oauth_app_config WHERE owner_machine = $1', [defaultTeamOwner()])
    .catch(() => undefined);
  await closeDatabasePool().catch(() => undefined);
});

describe('Google Stitch Desktop OAuth PKCE, renewal, isolation & Reconnect', () => {
  it('completes OAuth PKCE flow, renews expired tokens automatically, detects invalid_grant revocation, and redacts OAuth tokens', async () => {
    await saveStitchOAuthAppConfig({ clientId: 'test-desktop-client.apps.googleusercontent.com' });

    const realFetch = globalThis.fetch;
    let tokenGrantMode: 'exchange' | 'refresh' | 'revoked' = 'exchange';
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://oauth2.googleapis.com/token') {
        const body = String(init?.body ?? '');
        if (tokenGrantMode === 'revoked') {
          return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Token revoked' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        if (body.includes('grant_type=refresh_token')) {
          return new Response(
            JSON.stringify({
              access_token: 'ya29.fresh-refreshed-access-token-1234567890',
              expires_in: 3600
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        const header = Buffer.from('{"alg":"none"}').toString('base64url');
        const payload = Buffer.from(JSON.stringify({ email: 'account-a@example.com' })).toString('base64url');
        return new Response(
          JSON.stringify({
            access_token: 'ya29.initial-access-token-1234567890abcd',
            refresh_token: '1//0gInitialRefreshTokenABCDEFGH123456789',
            expires_in: 3600,
            id_token: `${header}.${payload}.sig`
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return realFetch(input, init);
    });

    try {
      let capturedAuthUrl = '';
      const account = await connectStitchWithOAuth({
        gcpProjectId: 'gcp-proj-alpha',
        openExternalUrl: async (url) => {
          capturedAuthUrl = url;
          const parsed = new URL(url);
          const redirectUri = parsed.searchParams.get('redirect_uri')!;
          const state = parsed.searchParams.get('state')!;
          // Simulate browser redirect back to local loopback server
          const callbackRes = await realFetch(`${redirectUri}?code=google-auth-code-1&state=${state}`);
          expect(callbackRes.status).toBe(200);
        }
      });
      cleanupAccountIds.push(account.id);

      expect(account.authMode).toBe('oauth_pkce');
      expect(account.accountEmail).toBe('account-a@example.com');
      expect(account.gcpProjectId).toBe('gcp-proj-alpha');
      expect(account.status).toBe('connected');

      const authParsed = new URL(capturedAuthUrl);
      expect(authParsed.searchParams.get('code_challenge_method')).toBe('S256');
      expect(authParsed.searchParams.get('code_challenge')).toBeTruthy();
      expect(authParsed.searchParams.get('access_type')).toBe('offline');
      expect(authParsed.searchParams.get('prompt')).toBe('consent select_account');

      // Simulate restart with expired access token but valid refresh token -> automatic renewal
      const expiredPayload = await encryptSecretPayload({
        refreshToken: '1//0gInitialRefreshTokenABCDEFGH123456789',
        accessToken: 'ya29.old-expired-token-1234567890',
        expiresAt: String(Date.now() - 10_000)
      });
      await getPool().query('UPDATE stitch_accounts SET encrypted_payload = $2 WHERE id = $1', [
        account.id,
        expiredPayload
      ]);

      tokenGrantMode = 'refresh';
      const renewed = await resolveStitchAccountCredential(account.id);
      expect(renewed.accessToken).toBe('ya29.fresh-refreshed-access-token-1234567890');
      expect(renewed.projectId).toBe('gcp-proj-alpha');

      // Simulate revoked Google authorization -> StitchOAuthError(kind='invalid_key') & account marked needs_auth
      await getPool().query('UPDATE stitch_accounts SET encrypted_payload = $2 WHERE id = $1', [
        account.id,
        expiredPayload
      ]);
      tokenGrantMode = 'revoked';
      await expect(resolveStitchAccountCredential(account.id)).rejects.toMatchObject({
        kind: 'invalid_key'
      } satisfies Partial<StitchOAuthError>);
      const afterRevoke = await getStitchAccountById(account.id);
      expect(afterRevoke?.status).toBe('needs_auth');

      // Verify secret redaction strips both Google OAuth access & refresh tokens
      const redacted = redactSecrets(
        'Header Bearer ya29.secretAccessTokenValue123456 and refresh 1//0gSecretRefreshTokenValue987654321'
      );
      expect(redacted).not.toContain('secretAccessTokenValue');
      expect(redacted).not.toContain('SecretRefreshTokenValue');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('enforces strict per-repo isolation between two Stitch accounts, separates quota wait from reconnect popup, and auto-resumes on reconnect', async () => {
    const owner = defaultTeamOwner();
    await saveStitchOAuthAppConfig({ clientId: 'multi-acc-client.apps.googleusercontent.com' });

    const accAId = randomUUID();
    const accBId = randomUUID();
    cleanupAccountIds.push(accAId, accBId);

    const encA = await encryptSecretPayload({
      refreshToken: '1//0gRefreshAccountA-00000000000000000000',
      accessToken: 'ya29.access-A-valid-00000000000000000000',
      expiresAt: String(Date.now() + 3600_000)
    });
    const encB = await encryptSecretPayload({
      refreshToken: '1//0gRefreshAccountB-00000000000000000000',
      accessToken: 'ya29.access-B-valid-00000000000000000000',
      expiresAt: String(Date.now() + 3600_000)
    });

    await getPool().query(
      `INSERT INTO stitch_accounts (id, owner_machine, auth_mode, account_email, display_label, gcp_project_id, oauth_client_id, status, encrypted_payload)
       VALUES
         ($1, $3, 'oauth_pkce', 'alpha@example.com', 'Account Alpha', 'proj-alpha', 'multi-acc-client.apps.googleusercontent.com', 'connected', $4),
         ($2, $3, 'oauth_pkce', 'beta@example.com', 'Account Beta', 'proj-beta', 'multi-acc-client.apps.googleusercontent.com', 'connected', $5)`,
      [accAId, accBId, owner, encA, encB]
    );

    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sudhi-stitch-iso-'));
    const entry = { dir: repoDir, runIds: [] as string[] };
    cleanupDirs.push(entry);
    fs.writeFileSync(path.join(repoDir, 'index.html'), '<h1>Start</h1>', 'utf8');
    await initializeGitRepository(repoDir, { initRepo: true, createInitialCommit: true, authorName: 'Test' });

    const projEcomark = await upsertProject({
      name: 'ECOMARK',
      rootPath: repoDir,
      defaultBranch: 'main'
    });
    cleanupProjects.push(projEcomark.id);
    await updateProjectConfig(projEcomark.id, {
      allowedProviders: ['antigravity'],
      acceptanceConfig: {
        designComparison: 'auto',
        stitchAccountId: accAId
      }
    });

    // Connected Codex & Antigravity worker fixtures
    const codexId = randomUUID();
    const agyId = randomUUID();
    cleanupConns.push(codexId, agyId);
    const baseConn = {
      ownerMachine: owner,
      planTier: null,
      status: 'connected' as const,
      activeSessions: 0,
      maxConcurrency: 2,
      quota: null,
      rateLimitResetAt: null,
      permittedProjectIds: [projEcomark.id],
      spendingLimitUsd: null,
      spentUsd: 0,
      binaryPath: null,
      availableModels: [],
      selectedModel: null,
      lastCheckedAt: new Date().toISOString(),
      lastError: null
    };
    const codexConn = await upsertConnection({ ...baseConn, id: codexId, provider: 'codex', authMode: 'chatgpt', accountIdentity: codexId, displayLabel: 'Codex' });
    const agyConn = await upsertConnection({ ...baseConn, id: agyId, provider: 'antigravity', authMode: 'oauth-personal', accountIdentity: agyId, displayLabel: 'Antigravity' });

    const manager = new ProviderManager();
    vi.spyOn(manager, 'selectEligibleConnection').mockImplementation(async (_scope, p) =>
      p === 'codex' ? codexConn : agyConn
    );

    const browser = (await discoverBinaries(await getOrCreateAppSettings())).browser!;
    const plan: RunPlan = {
      compareDesigns: true,
      rationale: 'Build screen cleanly',
      droppedTasks: [],
      verificationCommands: [],
      browserChecks: [],
      tasks: [
        {
          key: 'build-ui',
          title: 'Build UI',
          description: 'Implement index.html',
          kind: 'frontend',
          preferredProvider: 'antigravity',
          routing: { modelId: null, effort: 'low', reason: 'Single file' },
          requiresEdit: true,
          ownedFiles: ['index.html'],
          dependencies: [],
          apiContract: null,
          acceptanceChecks: ['UI updated']
        }
      ]
    };

    const realFetch = globalThis.fetch;
    const stitchHtml = '<html><body><h1>Stitch ECOMARK</h1><button>Buy</button></body></html>';
    const stitchShot = await renderDesign(stitchHtml, browser, new AbortController().signal);
    const pngBase64 = stitchShot.replace(/^data:image\/\w+;base64,/, '');

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://googleusercontent.com/html') {
        return new Response(stitchHtml, { status: 200, headers: { 'Content-Type': 'text/html' } });
      }
      if (url === 'https://googleusercontent.com/img') {
        // Real JPEG bytes via renderDesign rendered screenshot
        return new Response(Buffer.from(pngBase64, 'base64'), {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg' }
        });
      }
      return realFetch(input, init);
    });

    vi.spyOn(manager, 'runTaskWithConnection').mockImplementation(async (_conn, input) => {
      if (input.prompt.startsWith('You are the Sudhi AI Planner')) {
        return { outputText: JSON.stringify(plan), sessionId: 's-plan' };
      }
      if (input.prompt.includes('Return one self-contained HTML document')) {
        return { outputText: JSON.stringify({ html: '<html><body><h1>Codex</h1><button>Go</button></body></html>' }), sessionId: 's-codex' };
      }
      if (input.prompt.startsWith('Evaluate the two anonymous design screenshots')) {
        return {
          outputText: JSON.stringify({
            A: { requirements: 9, usability: 9, accessibility: 9, visualHierarchy: 9, reason: 'Clear workflow' },
            B: { requirements: 7, usability: 7, accessibility: 7, visualHierarchy: 7, reason: 'Alternative' },
            tiePreference: 'A'
          }),
          sessionId: 's-grade'
        };
      }
      fs.writeFileSync(path.join(input.worktreePath, 'index.html'), '<h1>Implemented</h1>', 'utf8');
      return { outputText: 'Updated index.html', sessionId: 's-edit' };
    });

    // 1. Trigger 401 unauthorized on Account Alpha -> pauses waiting with Reconnect prompt for ECOMARK (never fails over to Account Beta!)
    stitchCallBehavior = 'unauthorized';
    const engine = new RunEngine(manager);
    const run = await engine.startNewRun({
      projectId: projEcomark.id,
      prompt: 'Design ECOMARK page',
      plannerConnectionId: agyId
    });
    entry.runIds.push(run.id);

    await vi.waitFor(async () => {
      const rev = await getDesignReview(run.id);
      const cur = await getRunById(run.id);
      expect(cur?.status).toBe('waiting');
      expect(rev?.lastErrorKind).toBe('invalid_key');
      expect(rev?.stitchAccountId).toBe(accAId);
      expect(rev?.projectName).toBe('ECOMARK');
      expect(rev?.waitReason).toContain('Reconnect Google Stitch for ECOMARK');
    }, { timeout: 25_000, interval: 50 });

    // Confirm ONLY Account Alpha credentials were ever passed to StitchToolClient (never Account Beta!)
    expect(sdkClientConfigs.every((c) => c.accessToken === 'ya29.access-A-valid-00000000000000000000')).toBe(true);
    expect(sdkClientConfigs.some((c) => c.accessToken?.includes('access-B'))).toBe(false);

    // Confirm reconnecting Account Beta does NOT resume ECOMARK's run
    expect(await engine.resumeRunsWaitingForStitchAccount(accBId)).toEqual([]);

    // 2. Restore Account Alpha connectivity & verify resumeRunsWaitingForStitchAccount(accAId) finishes run
    stitchCallBehavior = 'ok';
    const resumed = await engine.resumeRunsWaitingForStitchAccount(accAId);
    expect(resumed).toContain(run.id);

    await vi.waitFor(async () => {
      const cur = await getRunById(run.id);
      if (cur?.status === 'failed') {
        throw new Error(`Resumed run failed unexpectedly: ${cur.errorMessage}`);
      }
      expect(cur?.status).toBe('ready_for_review');
    }, { timeout: 30_000, interval: 100 });

    // 3. Verify quota exhausted sets status='rate_limited' & waitReason='Stitch quota reached...' (NOT 'needs_auth')
    stitchCallBehavior = 'quota';
    const quotaRun = await engine.startNewRun({
      projectId: projEcomark.id,
      prompt: 'Design ECOMARK checkout',
      plannerConnectionId: agyId
    });
    entry.runIds.push(quotaRun.id);

    await vi.waitFor(async () => {
      const rev = await getDesignReview(quotaRun.id);
      const cur = await getRunById(quotaRun.id);
      const acc = await getStitchAccountById(accAId);
      expect(cur?.status).toBe('waiting');
      expect(rev?.lastErrorKind).toBe('quota_exhausted');
      expect(rev?.waitReason).toContain('Stitch quota reached');
      expect(acc?.status).toBe('rate_limited');
    }, { timeout: 25_000, interval: 50 });

    engine.dispose();
  }, 60_000);
});
