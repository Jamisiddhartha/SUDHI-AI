import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadDatabaseEnv } from '../electron/main/config/env';
import { runMigrations } from '../electron/main/db/migrate';
import { closeDatabasePool, connectDatabasePool, getPool } from '../electron/main/db/pool';
import {
  claimTaskWithLease,
  defaultTeamOwner,
  getOrCreateAppSettings,
  getRunById,
  listTasksForRun,
  recoverExpiredWorkerLeases,
  releaseWorkerLease,
  resetConnectionSessions,
  updateAppSettings,
  updateProjectConfig,
  upsertConnection,
  upsertProject
} from '../electron/main/db/repositories';
import { RunEngine, taskNeedsDesign } from '../electron/main/engine/scheduler';
import { renderDesign } from '../electron/main/engine/design';
import { initializeGitRepository, removeWorktreeAndBranch } from '../electron/main/git/git-service';
import { discoverBinaries } from '../electron/main/providers/discovery';
import { ProviderManager } from '../electron/main/providers/manager';
import { generateStitchDesign, getStitchKey } from '../electron/main/providers/stitch';
import type { ProjectRecord, ProviderConnection, RunPlan } from '../electron/shared/types';

vi.mock('../electron/shared/design', async original => ({
  ...await original<typeof import('../electron/shared/design')>(),
  designChoiceWindowMs: 50
}));

vi.mock('../electron/main/providers/stitch', async (original) => ({
  ...(await original<typeof import('../electron/main/providers/stitch')>()),
  generateStitchDesign: vi.fn(),
  getStitchKey: vi.fn()
}));

const cleanupProjects: string[] = [];
const cleanupConns: string[] = [];
const cleanupDirs: Array<{ dir: string; runIds: string[] }> = [];
let originalMaxParallel = 3;

beforeAll(async () => {
  const cfg = loadDatabaseEnv(process.cwd());
  if (!cfg.configured || !cfg.databaseUrl) {
    throw new Error('DATABASE_URL must be configured in .env');
  }
  await runMigrations(await connectDatabasePool(cfg.databaseUrl));
  originalMaxParallel = (await getOrCreateAppSettings()).maxParallelTasks;
});

afterAll(async () => {
  await updateAppSettings({ maxParallelTasks: originalMaxParallel }).catch(() => undefined);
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
  await closeDatabasePool().catch(() => undefined);
});

describe('10-worker scaling, contract-first design parallelism, leases, and Git readiness', () => {
  it('enforces max 10 concurrent workers, runs contract/backend/tests in parallel with design comparison, and serializes overlapping files', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sudhi-10w-'));
    const entry = { dir: repo, runIds: [] as string[] };
    cleanupDirs.push(entry);

    // 1. Test empty non-git folder initialization via initializeGitRepository
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'scale-app', version: '1.0.0' }), 'utf8');
    const gitState = await initializeGitRepository(repo, {
      initRepo: true,
      createInitialCommit: true,
      authorName: 'Sudhi Test'
    });
    expect(gitState.isGitRepo).toBe(true);
    expect(gitState.headCommit).toBeTruthy();

    const project: ProjectRecord = await upsertProject({
      name: '10w-scale-project',
      rootPath: repo,
      defaultBranch: gitState.branch ?? 'main'
    });
    cleanupProjects.push(project.id);
    await updateProjectConfig(project.id, {
      allowedProviders: ['antigravity', 'codex', 'managed_api'],
      acceptanceConfig: {
        designComparison: 'auto',
        antigravityWorkers: 'managed_gemini'
      }
    });

    await updateAppSettings({ maxParallelTasks: 10 });
    const owner = defaultTeamOwner();
    await resetConnectionSessions(owner);
    expect((await getOrCreateAppSettings()).maxParallelTasks).toBe(10);
    const geminiPoolId = randomUUID();
    const codexId = randomUUID();
    cleanupConns.push(geminiPoolId, codexId);

    const geminiPool: ProviderConnection = await upsertConnection({
      id: geminiPoolId,
      provider: 'managed_api',
      authMode: 'gemini-api',
      accountIdentity: `gemini-key:pool-${geminiPoolId}`,
      displayLabel: 'Gemini 10-Worker Pool',
      ownerMachine: owner,
      planTier: 'Organization Billed',
      status: 'connected',
      activeSessions: 0,
      maxConcurrency: 10,
      quota: null,
      rateLimitResetAt: null,
      permittedProjectIds: [project.id],
      spendingLimitUsd: 100,
      spentUsd: 0,
      binaryPath: null,
      availableModels: [{ id: 'gemini-pro', displayName: 'Gemini Pro' }],
      selectedModel: 'gemini-pro',
      lastCheckedAt: new Date().toISOString(),
      lastError: null
    });

    const codexConn: ProviderConnection = await upsertConnection({
      id: codexId,
      provider: 'codex',
      authMode: 'apiKey',
      accountIdentity: `codex-${codexId}`,
      displayLabel: 'Codex Design',
      ownerMachine: owner,
      planTier: 'apiKey',
      status: 'connected',
      activeSessions: 0,
      maxConcurrency: 4,
      quota: null,
      rateLimitResetAt: null,
      permittedProjectIds: [project.id],
      spendingLimitUsd: null,
      spentUsd: 0,
      binaryPath: null,
      availableModels: [{ id: 'gpt-5-codex', displayName: 'GPT-5 Codex' }],
      selectedModel: 'gpt-5-codex',
      lastCheckedAt: new Date().toISOString(),
      lastError: null
    });

    const featureTasks = Array.from({ length: 11 }, (_, idx) => ({
      key: `feat-${idx + 1}`,
      title: `Feature module ${idx + 1}`,
      description: `Write independent module ${idx + 1}`,
      kind: 'backend' as const,
      preferredProvider: 'managed_api' as const,
      routing: { modelId: 'gemini-pro', effort: 'low' as const, reason: 'Isolated module' },
      requiresEdit: true,
      ownedFiles: [`src/mod-${idx + 1}.ts`],
      dependencies: ['contract'],
      apiContract: null,
      acceptanceChecks: [`Module ${idx + 1} exports constant`]
    }));

    const plan: RunPlan = {
      compareDesigns: true,
      rationale: 'Build contract first, then run 10 parallel workers, serialized overlap, and comparison-gated frontend.',
      droppedTasks: [],
      verificationCommands: [],
      browserChecks: [],
      tasks: [
        {
          key: 'contract',
          title: 'Define API Contract',
          description: 'Produce shared TypeScript payload schema.',
          kind: 'inspect',
          preferredProvider: 'codex',
          routing: { modelId: null, effort: 'low', reason: 'Read-only contract step' },
          requiresEdit: false,
          ownedFiles: [],
          dependencies: [],
          apiContract: { summary: 'GET /api/items', endpointsOrTypes: ['ItemDTO'] },
          acceptanceChecks: ['Contract defined']
        },
        ...featureTasks,
        {
          key: 'overlap-a',
          title: 'Shared helper part A',
          description: 'Write shared helper A in src/shared/a.ts',
          kind: 'backend',
          preferredProvider: 'managed_api',
          routing: { modelId: 'gemini-pro', effort: 'medium', reason: 'Shared edit' },
          requiresEdit: true,
          ownedFiles: ['src/shared'],
          dependencies: ['contract'],
          apiContract: null,
          acceptanceChecks: ['Shared helper A updated']
        },
        {
          key: 'overlap-b',
          title: 'Shared helper part B',
          description: 'Write shared helper B in src/shared/b.ts',
          kind: 'backend',
          preferredProvider: 'managed_api',
          routing: { modelId: 'gemini-pro', effort: 'medium', reason: 'Shared edit' },
          requiresEdit: true,
          ownedFiles: ['src/shared'],
          dependencies: ['contract'],
          apiContract: null,
          acceptanceChecks: ['Shared helper B updated']
        },
        {
          key: 'ui-screen',
          title: 'Build Frontend Screen',
          description: 'Implement responsive screen matching selected design.',
          kind: 'frontend',
          preferredProvider: 'antigravity',
          routing: { modelId: 'gemini-pro', effort: 'high', reason: 'Frontend UI build' },
          requiresEdit: true,
          ownedFiles: ['src/App.tsx'],
          dependencies: ['contract'],
          apiContract: null,
          acceptanceChecks: ['Screen matches design']
        }
      ]
    };

    const browser = (await discoverBinaries(await getOrCreateAppSettings())).browser!;
    const stitchHtml = '<html><body><h1>Scale UI</h1><button>Apply</button></body></html>';
    const stitchShot = await renderDesign(stitchHtml, browser, new AbortController().signal);

    let designResolved = false;
    let releaseDesignGate: (() => void) | null = null;
    const designGate = new Promise<void>((resolve) => {
      releaseDesignGate = resolve;
      setTimeout(resolve, 10_000);
    });
    vi.mocked(getStitchKey).mockResolvedValue('fixture-stitch-key');
    vi.mocked(generateStitchDesign).mockImplementation(async () => {
      // Wait deterministically until contract finished and parallel workers started executing
      await designGate;
      designResolved = true;
      return { html: stitchHtml, screenshot: stitchShot };
    });

    const manager = new ProviderManager();
    vi.spyOn(manager, 'selectEligibleConnection').mockImplementation(
      async (_scope, preferred, explicitId, dispatched = []) => {
        const currentPool = await getPool().query('SELECT active_sessions, status FROM provider_connections WHERE id = $1', [geminiPoolId]);
        const currentCodex = await getPool().query('SELECT active_sessions, status FROM provider_connections WHERE id = $1', [codexId]);
        const poolBusy = Math.max(Number(currentPool.rows[0]?.active_sessions ?? 0), dispatched.filter((d) => d === geminiPoolId).length);
        const codexBusy = Math.max(Number(currentCodex.rows[0]?.active_sessions ?? 0), dispatched.filter((d) => d === codexId).length);
        if (explicitId === codexId) return codexConn;
        if (explicitId === geminiPoolId) return geminiPool;
        if (preferred === 'codex') return codexBusy < 4 ? codexConn : null;
        if (preferred === 'antigravity' || preferred === 'managed_api') {
          return poolBusy < 10 ? geminiPool : null;
        }
        return poolBusy < 10 ? geminiPool : codexBusy < 4 ? codexConn : null;
      }
    );

    let concurrentWorkers = 0;
    let maxConcurrentWorkers = 0;
    let activeOverlap = 0;
    let maxConcurrentOverlap = 0;
    let featStartedBeforeDesignResolved = false;
    let uiStartedBeforeDesignResolved = false;

    vi.spyOn(manager, 'runTaskWithConnection').mockImplementation(async (conn, input) => {
      if (input.purpose === 'design-preview') {
        expect(conn.id).toBe(codexId);
        expect(input.requiresEdit).toBe(false);
        expect(input.worktreePath).not.toBe(repo);
      } else {
        expect(conn.id).toBe(geminiPoolId);
      }
      if (input.prompt.startsWith('You are the Sudhi AI Planner')) {
        return { outputText: JSON.stringify(plan), sessionId: 's-plan', acceptedModel: 'gemini-pro', acceptedEffort: 'low' };
      }
      if (input.prompt.startsWith('Choose the least expensive model')) {
        return {
          sessionId: 's-route',
          acceptedModel: 'gemini-pro',
          acceptedEffort: 'low',
          outputText: JSON.stringify({ modelId: 'gemini-pro', effort: 'low', reason: 'Scoped task routing' })
        };
      }
      if (input.prompt.startsWith('Evaluate the two anonymous design screenshots')) {
        return {
          sessionId: 's-grade',
          acceptedModel: 'gpt-5-codex',
          acceptedEffort: 'low',
          outputText: JSON.stringify({
            A: { requirements: 9, usability: 9, accessibility: 9, visualHierarchy: 9, reason: 'Strong layout' },
            B: { requirements: 7, usability: 7, accessibility: 7, visualHierarchy: 7, reason: 'Good alternative' },
            tiePreference: 'A'
          })
        };
      }
      if (input.prompt.includes('Return one self-contained HTML document')) {
        return {
          sessionId: 's-codex-design',
          acceptedModel: 'gpt-5-codex',
          acceptedEffort: 'low',
          outputText: JSON.stringify({ html: '<html><body><h1>Codex</h1><button>Go</button></body></html>' })
        };
      }

      concurrentWorkers += 1;
      maxConcurrentWorkers = Math.max(maxConcurrentWorkers, concurrentWorkers);
      const isOverlap = input.ownedFiles.includes('src/shared');
      if (isOverlap) {
        activeOverlap += 1;
        maxConcurrentOverlap = Math.max(maxConcurrentOverlap, activeOverlap);
      }

      try {
        if (input.prompt.includes('Assigned Task (feat-1 ')) {
          if (!designResolved) {
            featStartedBeforeDesignResolved = true;
            releaseDesignGate?.();
          }
        }
        if (input.prompt.includes('Assigned Task (ui-screen ')) {
          if (!designResolved) uiStartedBeforeDesignResolved = true;
        }

        // Hold concurrent worker window long enough for parallel wave across Git worktrees
        const holdMs = input.prompt.includes('Assigned Task (feat-') ? 1500 : 120;
        await new Promise((r) => setTimeout(r, holdMs));

        if (input.requiresEdit && input.ownedFiles[0]) {
          const owned = input.ownedFiles[0];
          const relTarget =
            owned === 'src/shared'
              ? input.prompt.includes('overlap-b')
                ? 'src/shared/b.ts'
                : 'src/shared/a.ts'
              : owned;
          const targetPath = path.join(input.worktreePath, relTarget);
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.writeFileSync(targetPath, `export const id = ${JSON.stringify(relTarget)};\n`, 'utf8');
        }

        return {
          sessionId: `sess-${randomUUID().slice(0, 8)}`,
          outputText: 'Completed scoped task cleanly.',
          acceptedModel: input.routing?.modelId ?? conn.selectedModel ?? 'gemini-pro',
          acceptedEffort: input.routing?.effort ?? 'low'
        };
      } finally {
        if (isOverlap) activeOverlap -= 1;
        concurrentWorkers -= 1;
      }
    });

    const engine = new RunEngine(manager);
    const run = await engine.startNewRun({
      projectId: project.id,
      prompt: 'Build 10 parallel modules, shared helper, API contract, and responsive screen',
      plannerConnectionId: codexId
    });
    entry.runIds.push(run.id);

    await vi.waitFor(async () => {
      const cur = await getRunById(run.id);
      if (cur?.status === 'failed') {
        const ts = await listTasksForRun(run.id);
        throw new Error(`Run failed: ${cur.errorMessage}\nTasks: ${JSON.stringify(ts.map(t => ({ k: t.taskKey, s: t.status, w: t.waitingReason, e: t.errorMessage })))}`);
      }
      expect(cur?.status).toBe('ready_for_review');
    }, { timeout: 60000, interval: 100 });

    engine.dispose();

    const completedTasks = await listTasksForRun(run.id);
    expect(completedTasks).toHaveLength(15);
    expect((await getRunById(run.id))?.plannerConnectionId).toBe(geminiPoolId);
    expect(completedTasks.every(t => t.assignedConnectionId === geminiPoolId && t.preferredProvider === 'antigravity')).toBe(true);
    expect(completedTasks.every((t) => t.status === 'completed')).toBe(true);
    expect(completedTasks.every((t) => Boolean(t.acceptedModel && t.acceptedEffort))).toBe(true);

    // Concurrency & ordering invariants
    expect(maxConcurrentWorkers).toBe(10);
    expect(maxConcurrentOverlap).toBe(1);
    expect(featStartedBeforeDesignResolved).toBe(true);
    expect(uiStartedBeforeDesignResolved).toBe(false);

    // Confirm design gating helper works symmetrically
    const uiTask = completedTasks.find((t) => t.taskKey === 'ui-screen')!;
    const backendTask = completedTasks.find((t) => t.taskKey === 'feat-1')!;
    expect(taskNeedsDesign(uiTask, completedTasks)).toBe(true);
    expect(taskNeedsDesign(backendTask, completedTasks)).toBe(false);
  }, 120000);

  it('recovers expired worker leases and blocks cleanly on disconnected or rate-limited workers without silent failover', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sudhi-lease-'));
    const entry = { dir: repo, runIds: [] as string[] };
    cleanupDirs.push(entry);

    await initializeGitRepository(repo, {
      initRepo: true,
      createInitialCommit: true,
      authorName: 'Sudhi Test'
    });

    const project = await upsertProject({
      name: 'lease-recovery-project',
      rootPath: repo,
      defaultBranch: 'main'
    });
    cleanupProjects.push(project.id);
    await updateProjectConfig(project.id, { allowedProviders: ['codex'] });

    const owner = defaultTeamOwner();
    const rateLimitedId = randomUUID();
    const idlePeerId = randomUUID();
    cleanupConns.push(rateLimitedId, idlePeerId);

    // Register two personal Codex accounts where one is rate_limited -> should NOT silently failover to peer
    await upsertConnection({
      id: rateLimitedId,
      provider: 'codex',
      authMode: 'chatgpt',
      accountIdentity: 'user-a@sudhi.local',
      displayLabel: 'Personal A',
      ownerMachine: owner,
      planTier: 'plus',
      status: 'rate_limited',
      activeSessions: 0,
      maxConcurrency: 1,
      quota: null,
      rateLimitResetAt: new Date(Date.now() + 60_000).toISOString(),
      permittedProjectIds: [project.id],
      spendingLimitUsd: null,
      spentUsd: 0,
      binaryPath: null,
      availableModels: [],
      selectedModel: null,
      lastCheckedAt: new Date().toISOString(),
      lastError: 'Rate limited'
    });
    await upsertConnection({
      id: idlePeerId,
      provider: 'codex',
      authMode: 'chatgpt',
      accountIdentity: 'user-b@sudhi.local',
      displayLabel: 'Personal B',
      ownerMachine: owner,
      planTier: 'plus',
      status: 'connected',
      activeSessions: 0,
      maxConcurrency: 1,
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
    });

    const mgr = new ProviderManager();
    expect(await mgr.selectEligibleConnection(project, 'codex')).toBeNull();

    // Claim task on idlePeerId after setting rateLimitedId to needs_auth or disconnected, then expire its lease in SQL
    await upsertConnection({
      id: rateLimitedId,
      provider: 'codex',
      authMode: 'chatgpt',
      accountIdentity: 'user-a@sudhi.local',
      displayLabel: 'Personal A',
      ownerMachine: owner,
      planTier: 'plus',
      status: 'needs_auth',
      activeSessions: 0,
      maxConcurrency: 1,
      quota: null,
      rateLimitResetAt: null,
      permittedProjectIds: [project.id],
      spendingLimitUsd: null,
      spentUsd: 0,
      binaryPath: null,
      availableModels: [],
      selectedModel: null,
      lastCheckedAt: new Date().toISOString(),
      lastError: 'Disconnected'
    });

    const pool = getPool();
    const runId = randomUUID();
    const taskId = randomUUID();
    await pool.query(
      `INSERT INTO runs (id, project_id, prompt, status, owner_machine) VALUES ($1,$2,'Test lease expiry','running',$3)`,
      [runId, project.id, owner]
    );
    entry.runIds.push(runId);
    await pool.query(
      `INSERT INTO tasks (id, run_id, task_key, title, description, kind, status, requires_edit, owned_files, dependencies)
       VALUES ($1,$2,'t1','Lease test','Check expiry','backend','ready',TRUE,'["a.ts"]'::jsonb,'[]'::jsonb)`,
      [taskId, runId]
    );

    const claim = await claimTaskWithLease({
      taskId,
      runId,
      connectionId: idlePeerId,
      assignedLabel: 'Personal B',
      ownerMachine: owner,
      globalMaxParallel: 10,
      leaseTtlMs: 60_000
    });
    expect(claim.claimed).toBe(true);

    // Competing double-claim on same task must be rejected atomically
    const duplicate = await claimTaskWithLease({
      taskId,
      runId,
      connectionId: idlePeerId,
      assignedLabel: 'Personal B',
      ownerMachine: owner,
      globalMaxParallel: 10
    });
    expect(duplicate.claimed).toBe(false);

    // Expire lease in PostgreSQL and verify recoverExpiredWorkerLeases restores slot + queue status
    await pool.query(`UPDATE worker_leases SET expires_at = NOW() - INTERVAL '5 seconds' WHERE task_id = $1`, [taskId]);
    const recovered = await recoverExpiredWorkerLeases(owner);
    expect(recovered.some((r) => r.taskId === taskId)).toBe(true);

    const afterConn = await pool.query('SELECT active_sessions FROM provider_connections WHERE id = $1', [idlePeerId]);
    expect(Number(afterConn.rows[0]?.active_sessions)).toBe(0);

    const afterTask = await pool.query('SELECT status FROM tasks WHERE id = $1', [taskId]);
    expect(afterTask.rows[0]?.status).toBe('ready');

    await releaseWorkerLease(taskId, owner).catch(() => undefined);
  });
});
