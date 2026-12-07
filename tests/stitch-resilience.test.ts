import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
import { getDesign, getDesignReview } from '../electron/main/db/designs';
import { renderDesign } from '../electron/main/engine/design';
import { RunEngine } from '../electron/main/engine/scheduler';
import { removeWorktreeAndBranch, runGit } from '../electron/main/git/git-service';
import { discoverBinaries } from '../electron/main/providers/discovery';
import { ProviderManager } from '../electron/main/providers/manager';
import {
  classifyStitchError,
  generateStitchDesign,
  getStitchKey,
  parseRetryAfterHeader,
  StitchFailureError
} from '../electron/main/providers/stitch';
import type { RunPlan } from '../electron/shared/types';

vi.mock('../electron/shared/design', async original => ({
  ...await original<typeof import('../electron/shared/design')>(),
  designChoiceWindowMs: 50
}));

vi.mock('../electron/main/providers/stitch', async (original) => ({
  ...(await original<typeof import('../electron/main/providers/stitch')>()),
  generateStitchDesign: vi.fn(),
  getStitchKey: vi.fn()
}));

const scores = (value: number, reason: string) => ({
  requirements: value,
  usability: value,
  accessibility: value,
  visualHierarchy: value,
  reason
});

const basePlan: RunPlan = {
  compareDesigns: true,
  rationale: 'Build the requested screen.',
  droppedTasks: [],
  verificationCommands: [],
  browserChecks: [],
  tasks: [
    {
      key: 'build-ui',
      routing: { modelId: null, effort: 'low', reason: 'Simple screen' },
      title: 'Implement screen',
      description: 'Implement the screen in index.html.',
      preferredProvider: 'antigravity',
      kind: 'frontend',
      ownedFiles: ['index.html'],
      requiresEdit: true,
      dependencies: [],
      apiContract: null,
      acceptanceChecks: ['Renders main screen']
    }
  ]
};

const cleanupProjects: string[] = [];
const cleanupConns: string[] = [];
const cleanupRepos: Array<{ repo: string; runIds: string[] }> = [];

beforeAll(async () => {
  const cfg = loadDatabaseEnv(process.cwd());
  await runMigrations(await connectDatabasePool(cfg.databaseUrl!));
});

beforeEach(() => {
  vi.clearAllMocks();
});

afterAll(async () => {
  for (const item of cleanupRepos) {
    for (const runId of item.runIds) {
      for (const task of await listTasksForRun(runId).catch(() => [])) {
        await removeWorktreeAndBranch(item.repo, task.worktreePath, task.branchName).catch(
          () => undefined
        );
      }
      const run = await getRunById(runId).catch(() => null);
      if (run) {
        await removeWorktreeAndBranch(
          item.repo,
          run.integrationWorktreePath,
          run.integrationBranch
        ).catch(() => undefined);
      }
    }
    await rm(item.repo, { recursive: true, force: true }).catch(() => undefined);
  }
  for (const id of cleanupProjects) {
    await getPool().query('DELETE FROM projects WHERE id = $1', [id]).catch(() => undefined);
  }
  for (const id of cleanupConns) {
    await getPool()
      .query('DELETE FROM provider_connections WHERE id = $1', [id])
      .catch(() => undefined);
  }
  await closeDatabasePool().catch(() => undefined);
});

async function setupHarness(fallbackPolicy: 'wait_for_both' | 'continue_with_openai' = 'wait_for_both') {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'sudhi-stitch-resilience-'));
  const entry = { repo, runIds: [] as string[] };
  cleanupRepos.push(entry);

  await runGit(['init', '-b', 'main'], repo);
  await runGit(['config', 'user.name', 'Sudhi Test'], repo);
  await runGit(['config', 'user.email', 'test@example.invalid'], repo);
  await writeFile(path.join(repo, 'index.html'), '<h1>Initial</h1>', 'utf8');
  await runGit(['add', 'index.html'], repo);
  await runGit(['commit', '-m', 'Initial'], repo);

  const project = await upsertProject({
    name: `stitch-resilience-${Date.now()}`,
    rootPath: repo,
    defaultBranch: 'main'
  });
  cleanupProjects.push(project.id);
  await updateProjectConfig(project.id, {
    allowedProviders: ['antigravity'],
    acceptanceConfig: {
      designComparison: 'auto',
      designFallbackPolicy: fallbackPolicy
    }
  });

  const connections = [];
  for (const provider of ['codex', 'antigravity'] as const) {
    const id = randomUUID();
    cleanupConns.push(id);
    connections.push(
      await upsertConnection({
        id,
        provider,
        authMode: provider === 'codex' ? 'chatgpt' : 'oauth-personal',
        accountIdentity: id,
        displayLabel: `${provider} test`,
        ownerMachine: defaultTeamOwner(),
        planTier: null,
        status: 'connected',
        activeSessions: 0,
        quota: null,
        rateLimitResetAt: null,
        permittedProjectIds: [project.id],
        spendingLimitUsd: null,
        spentUsd: 0,
        binaryPath: null,
        availableModels: [],
        selectedModel: null,
        lastCheckedAt: new Date().toISOString(),
        lastError: null
      })
    );
  }

  const [codex, google] = connections;
  const manager = new ProviderManager();
  vi.spyOn(manager, 'selectEligibleConnection').mockImplementation(async (_scope, provider) => {
    return provider === 'codex' ? codex! : google!;
  });

  const browser = (await discoverBinaries(await getOrCreateAppSettings())).browser!;
  const stitchHtml = '<html><body><h1>Stitch design</h1><button>Submit</button></body></html>';
  const stitchScreenshot = await renderDesign(stitchHtml, browser, new AbortController().signal);

  const counters = { generated: 0, graded: 0, edited: 0 };
  let lastEditPrompt = '';

  vi.spyOn(manager, 'runTaskWithConnection').mockImplementation(async (_conn, input) => {
    if (input.prompt.startsWith('You are the Sudhi AI Planner')) {
      return { outputText: JSON.stringify(basePlan), sessionId: 's-plan' };
    }
    if (input.requiresEdit) {
      counters.edited += 1;
      lastEditPrompt = input.prompt;
      await writeFile(path.join(input.worktreePath, 'index.html'), '<h1>Implemented</h1>', 'utf8');
      return { outputText: 'Implemented screen.', sessionId: 's-edit' };
    }
    if (input.images) {
      counters.graded += 1;
      const firstStitch = input.images[0] === stitchScreenshot;
      return {
        outputText: JSON.stringify({
          A: scores(firstStitch ? 9 : 7, 'Clear primary CTA'),
          B: scores(firstStitch ? 7 : 9, 'Secondary option'),
          tiePreference: 'A'
        }),
        sessionId: 's-grade'
      };
    }
    counters.generated += 1;
    return {
      outputText: JSON.stringify({
        html: '<html><body><h1>OpenAI proposal</h1><button>Save</button></body></html>'
      }),
      sessionId: 's-openai-design'
    };
  });

  return {
    repo,
    entry,
    project,
    google: google!,
    manager,
    stitchHtml,
    stitchScreenshot,
    counters,
    getLastEditPrompt: () => lastEditPrompt
  };
}

describe('Stitch failure classification', () => {
  it('distinguishes invalid_key, quota_exhausted, rate_limit with Retry-After, and network errors without leaking secrets', () => {
    const authErr = classifyStitchError(
      Object.assign(new Error('HTTP 401 Unauthorized for key sk-proj-secretsecretsecretsecret'), {
        code: 'AUTH_FAILED'
      })
    );
    expect(authErr.kind).toBe('invalid_key');
    expect(authErr.userMessage).not.toContain('secretsecret');

    const quotaErr = classifyStitchError(
      new Error('Error 429: Daily quota allowance exhausted. Reset at 2026-12-05T08:00:00Z')
    );
    expect(quotaErr.kind).toBe('quota_exhausted');
    expect(quotaErr.resetAt).toBe('2026-12-05T08:00:00.000Z');

    const rateErr = classifyStitchError(
      Object.assign(new Error('Too many requests (429), retry after 12s'), {
        code: 'RATE_LIMITED'
      })
    );
    expect(rateErr.kind).toBe('rate_limit');
    expect(rateErr.retryAfterMs).toBe(12000);

    expect(classifyStitchError(Object.assign(new Error('Project permission denied'), { status: 403 })).kind).toBe('permission_denied');
    expect(classifyStitchError(Object.assign(new Error('Daily quota exhausted'), { status: 403 })).kind).toBe('quota_exhausted');
    expect(classifyStitchError(Object.assign(new Error('Per-minute quota exceeded'), { status: 429 })).kind).toBe('rate_limit');
    const netErr = classifyStitchError(new Error('fetch failed: ECONNRESET https://lh3.googleusercontent.com/secret?sig=abc'));
    expect(netErr.kind).toBe('network');
    expect(netErr.userMessage).not.toContain('sig=abc');

    expect(parseRetryAfterHeader('30').retryAfterMs).toBe(30000);
  });
});

describe('Stitch resilience, restart recovery, key replacement, and design policies', () => {
  it('handles temporary 429 rate limit honoring retryAfterMs and auto-resumes without duplicating OpenAI design', async () => {
    const h = await setupHarness('wait_for_both');
    vi.mocked(getStitchKey).mockResolvedValue('valid-key');
    vi.mocked(generateStitchDesign)
      .mockRejectedValueOnce(
        new StitchFailureError({
          kind: 'rate_limit',
          httpStatus: 429,
          retryAfterMs: 120,
          userMessage: 'Google Stitch rate limited (HTTP 429).'
        })
      )
      .mockResolvedValue({ html: h.stitchHtml, screenshot: h.stitchScreenshot });

    const engine = new RunEngine(h.manager);
    const run = await engine.startNewRun({
      projectId: h.project.id,
      prompt: 'Design and implement a sleek screen',
      plannerConnectionId: h.google.id
    });
    h.entry.runIds.push(run.id);

    // Confirm run hits waiting state with persisted wait metadata first
    await vi.waitFor(async () => {
      const review = await getDesignReview(run.id);
      expect(review?.attemptCount).toBe(1);
      expect(review?.lastErrorKind).toBe('rate_limit');
      expect(review?.nextRetryAt).toBeTruthy();
      expect(review?.codex).toMatch(/^data:image\/jpeg/);
    }, { timeout: 25000, interval: 40 });

    // Confirm timer automatically resumes and finishes end-to-end
    await vi.waitFor(async () => {
      const cur = await getRunById(run.id);
      expect(cur?.status).toBe('ready_for_review');
    }, { timeout: 30000, interval: 100 });

    expect(h.counters).toEqual({ generated: 1, graded: 1, edited: 1 });
    const finalReview = await getDesignReview(run.id);
    expect(finalReview?.decision?.winner).toBe('stitch');
    expect(finalReview?.waitReason).toBeNull();
    engine.dispose();
  }, 60000);

  it('recovers a waiting run after app restart (recoverOnStartup) without repeating completed designs', async () => {
    const h = await setupHarness('wait_for_both');
    vi.mocked(getStitchKey).mockResolvedValue('valid-key');
    vi.mocked(generateStitchDesign)
      .mockRejectedValueOnce(
        new StitchFailureError({
          kind: 'rate_limit',
          httpStatus: 429,
          retryAfterMs: 250,
          userMessage: 'Transient 429'
        })
      )
      .mockResolvedValue({ html: h.stitchHtml, screenshot: h.stitchScreenshot });

    const engine1 = new RunEngine(h.manager);
    const run = await engine1.startNewRun({
      projectId: h.project.id,
      prompt: 'Design screen surviving restart',
      plannerConnectionId: h.google.id
    });
    h.entry.runIds.push(run.id);

    await vi.waitFor(async () => {
      const cur = await getRunById(run.id);
      expect(cur?.status).toBe('waiting');
    }, { timeout: 25000, interval: 50 });

    // Simulate closing Sudhi before retry timer fires
    engine1.dispose();

    const engine2 = new RunEngine(h.manager);
    await engine2.recoverOnStartup();

    await vi.waitFor(async () => {
      const cur = await getRunById(run.id);
      expect(cur?.status).toBe('ready_for_review');
    }, { timeout: 30000, interval: 100 });

    expect(h.counters).toEqual({ generated: 1, graded: 1, edited: 1 });
    engine2.dispose();
  }, 60000);

  it('pauses on invalid/revoked key and resumes the same run automatically when replacement key is saved', async () => {
    const h = await setupHarness('wait_for_both');
    vi.mocked(getStitchKey)
      .mockResolvedValueOnce('revoked-key')
      .mockResolvedValue('fresh-valid-key');
    vi.mocked(generateStitchDesign)
      .mockRejectedValueOnce(
        new StitchFailureError({
          kind: 'invalid_key',
          httpStatus: 403,
          userMessage: 'Google Stitch rejected the saved API key (HTTP 403).'
        })
      )
      .mockResolvedValue({ html: h.stitchHtml, screenshot: h.stitchScreenshot });

    const engine = new RunEngine(h.manager);
    const run = await engine.startNewRun({
      projectId: h.project.id,
      prompt: 'Design screen with key replacement',
      plannerConnectionId: h.google.id
    });
    h.entry.runIds.push(run.id);

    await vi.waitFor(async () => {
      const cur = await getRunById(run.id);
      const rev = await getDesignReview(run.id);
      expect(cur?.status).toBe('waiting');
      expect(rev?.lastErrorKind).toBe('invalid_key');
      expect(rev?.nextRetryAt).toBeNull();
    }, { timeout: 25000, interval: 50 });

    expect(h.counters.edited).toBe(0);

    // User saves replacement key -> engine triggers resumeRunsWaitingForStitchKey()
    const resumedIds = await engine.resumeRunsWaitingForStitchKey();
    expect(resumedIds).toContain(run.id);

    await vi.waitFor(async () => {
      const cur = await getRunById(run.id);
      expect(cur?.status).toBe('ready_for_review');
    }, { timeout: 30000, interval: 100 });

    expect(h.counters).toEqual({ generated: 1, graded: 1, edited: 1 });
    engine.dispose();
  }, 60000);

  it('recovers lost Stitch generate response via list_screens without generating a second screen', async () => {
    const actualStitch = await vi.importActual<typeof import('../electron/main/providers/stitch')>(
      '../electron/main/providers/stitch'
    );
    const dbDesigns = await vi.importActual<typeof import('../electron/main/db/designs')>(
      '../electron/main/db/designs'
    );
    const cfg = loadDatabaseEnv(process.cwd());
    await runMigrations(await connectDatabasePool(cfg.databaseUrl!));

    const h = await setupHarness('wait_for_both');
    const run = await (
      await import('../electron/main/db/repositories')
    ).createRun({
      projectId: h.project.id,
      prompt: 'Lost response test',
      plannerConnectionId: h.google.id
    });
    h.entry.runIds.push(run.id);
    await dbDesigns.beginDesign(run.id, 'wait_for_both');

    const html = '<html><body><main>Recovered Stitch Screen</main></body></html>';
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFyoAAAAASUVORK5CYII=',
      'base64'
    );
    const toolCalls: string[] = [];
    let failFirstGenerateAfterServerCreate = true;

    vi.stubGlobal('fetch', async (url: URL | Request | string, init?: RequestInit) => {
      const req = new Request(url, init);
      const u = new URL(req.url);
      if (u.hostname === 'lh3.googleusercontent.com') {
        return u.pathname.endsWith('.html') ? new Response(html) : new Response(png);
      }
      if (req.method !== 'POST') return new Response(null, { status: 405 });
      const rpc = (await req.json()) as {
        id?: number;
        method: string;
        params?: { name?: string };
      };
      if (rpc.id === undefined) return new Response(null, { status: 202 });
      const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: rpc.id, result });
      if (rpc.method === 'initialize') {
        return ok({
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture', version: '1' }
        });
      }
      const toolName = rpc.params?.name ?? '';
      toolCalls.push(toolName);
      if (toolName === 'create_project') {
        return ok({ content: [{ type: 'text', text: JSON.stringify({ name: 'projects/p-lost' }) }] });
      }
      if (toolName === 'generate_screen_from_text') {
        if (failFirstGenerateAfterServerCreate) {
          failFirstGenerateAfterServerCreate = false;
          throw new Error('fetch failed: ECONNRESET');
        }
        throw new Error('Should NOT call generate_screen_from_text twice!');
      }
      if (toolName === 'list_screens') {
        return ok({
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                screens: [
                  {
                    id: 'screen-recovered',
                    htmlCode: { downloadUrl: 'https://lh3.googleusercontent.com/recovered.html' },
                    screenshot: { downloadUrl: 'https://lh3.googleusercontent.com/recovered.png' }
                  }
                ]
              })
            }
          ]
        });
      }
      return ok({ content: [{ type: 'text', text: '{}' }] });
    });

    try {
      await expect(
        actualStitch.generateStitchDesign({
          key: 'k1',
          runId: run.id,
          brief: 'Test',
          projectId: null,
          screenId: null,
          signal: new AbortController().signal
        })
      ).rejects.toMatchObject({ kind: 'network' });

      const savedMid = await getDesign(run.id);
      expect(savedMid?.stitch_project).toBe('p-lost');
      expect(savedMid?.stitch_screen).toBeNull();

      const recovered = await actualStitch.generateStitchDesign({
        key: 'k1',
        runId: run.id,
        brief: 'Test',
        projectId: savedMid!.stitch_project,
        screenId: savedMid!.stitch_screen,
        signal: new AbortController().signal
      });
      expect(recovered.html).toBe(html);
      expect(toolCalls.filter((t) => t === 'generate_screen_from_text')).toHaveLength(1);
      expect(toolCalls).toContain('list_screens');
    } finally {
      vi.unstubAllGlobals();
    }
  }, 30000);

  it('waits for both providers even when an older project opted into a single design', async () => {
    // 1. wait_for_both -> waits, does not edit
    const waitHarness = await setupHarness('wait_for_both');
    vi.mocked(getStitchKey).mockResolvedValue('valid-key');
    vi.mocked(generateStitchDesign).mockRejectedValue(
      new StitchFailureError({
        kind: 'quota_exhausted',
        httpStatus: 429,
        resetAt: new Date(Date.now() + 600_000).toISOString(),
        userMessage: 'Google Stitch allowance exhausted.'
      })
    );

    const engineWait = new RunEngine(waitHarness.manager);
    const waitRun = await engineWait.startNewRun({
      projectId: waitHarness.project.id,
      prompt: 'Wait for both designs test',
      plannerConnectionId: waitHarness.google.id
    });
    waitHarness.entry.runIds.push(waitRun.id);

    await vi.waitFor(async () => {
      const cur = await getRunById(waitRun.id);
      const rev = await getDesignReview(waitRun.id);
      expect(cur?.status).toBe('waiting');
      expect(rev?.lastErrorKind).toBe('quota_exhausted');
      expect(rev?.designMode).toBe('wait_for_both');
    }, { timeout: 25000, interval: 50 });
    expect(waitHarness.counters.edited).toBe(0);
    engineWait.dispose();

    const legacy = await setupHarness('continue_with_openai');
    const engine = new RunEngine(legacy.manager);
    const run = await engine.startNewRun({ projectId: legacy.project.id, prompt: 'Compare both designs', plannerConnectionId: legacy.google.id });
    legacy.entry.runIds.push(run.id);
    await vi.waitFor(async () => {
      expect((await getRunById(run.id))?.status).toBe('waiting');
      expect((await getDesignReview(run.id))?.decision).toBeNull();
    }, { timeout: 25000 });
    expect(legacy.counters.edited).toBe(0);
    engine.dispose();
  }, 60000);
});
