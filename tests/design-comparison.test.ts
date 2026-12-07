import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { expect, it, vi } from 'vitest';
import { decideDesign, renderDesign, shouldCompareDesigns } from '../electron/main/engine/design';
import { trustedStitchAsset, generateStitchDesign, getStitchKey } from '../electron/main/providers/stitch';
import { chooseDesign, getDesignReview, openDesignChoice } from '../electron/main/db/designs';
import { RunEngine } from '../electron/main/engine/scheduler';
import { loadDatabaseEnv } from '../electron/main/config/env';
import { closeDatabasePool, connectDatabasePool, getPool } from '../electron/main/db/pool';
import { runMigrations } from '../electron/main/db/migrate';
import { defaultTeamOwner, getOrCreateAppSettings, getRunById, listTasksForRun, updateProjectConfig, upsertConnection, upsertProject } from '../electron/main/db/repositories';
import { removeWorktreeAndBranch, runGit } from '../electron/main/git/git-service';
import { ProviderManager } from '../electron/main/providers/manager';
import { discoverBinaries } from '../electron/main/providers/discovery';
import type { ProjectAttachment, RunPlan } from '../electron/shared/types';

vi.mock('../electron/main/providers/stitch', async original => ({
  ...await original<typeof import('../electron/main/providers/stitch')>(),
  generateStitchDesign: vi.fn(), getStitchKey: vi.fn()
}));

const scores = (value: number, reason: string) => ({ requirements: value, usability: value,
  accessibility: value, visualHierarchy: value, reason });
const plan: RunPlan = { compareDesigns: true, rationale: 'Implement the requested screen.', droppedTasks: [],
  verificationCommands: [], browserChecks: [], tasks: [{ key: 'build-ui', routing: {modelId:null,effort:'low',reason:'Simple screen'}, title: 'Implement screen',
    description: 'Build the requested intake screen.', preferredProvider: 'codex', kind: 'frontend',
    ownedFiles: ['index.html'], requiresEdit: true, dependencies: [], apiContract: null, acceptanceChecks: ['Usable form'] }] };

it('uses project authorization, request intent, and supplied designs', () => {
  expect(shouldCompareDesigns(undefined, plan, [])).toBe(false);
  expect(shouldCompareDesigns('auto', { ...plan, compareDesigns: false }, [])).toBe(false);
  expect(shouldCompareDesigns('auto', plan, [])).toBe(true);
  expect(shouldCompareDesigns('always', { ...plan, compareDesigns: false }, [])).toBe(false);
  expect(shouldCompareDesigns('always', plan, [{ mediaType: 'image/png' } as ProjectAttachment])).toBe(false);
});

it('computes weighted scores, handles ties and rejects invalid reviews', () => {
  const A = scores(7, 'Clear button labels'), B = scores(7, 'Clear table headers');
  expect(decideDesign(JSON.stringify({ A, B, tiePreference: 'B' }), 'stitch').winner).toBe('codex');
  expect(decideDesign(JSON.stringify({ A: { ...A, requirements: 8 }, B: { ...B, visualHierarchy: 10 }, tiePreference: 'B' }), 'codex').winner).toBe('codex');
  expect(() => decideDesign(JSON.stringify({ A: scores(11, 'invalid'), B, tiePreference: 'B' }), 'codex')).toThrow();
});

it('limits asset requests to Google HTTPS download hosts', () => {
  expect(trustedStitchAsset('https://lh3.googleusercontent.com/file').hostname).toBe('lh3.googleusercontent.com');
  for (const url of ['http://127.0.0.1', 'file:///C:/private', 'https://lh3.googleusercontent.com.evil.invalid/a',
    'https://test@storage.googleapis.com/file']) expect(() => trustedStitchAsset(url)).toThrow();
});

it.each(['user', 'antigravity'] as const)('resumes with both previews and dispatches only the design selected by %s', async (selectedBy) => {
  const config = loadDatabaseEnv(process.cwd());
  await runMigrations(await connectDatabasePool(config.databaseUrl!));
  const repo = await mkdtemp(path.join(os.tmpdir(), 'sudhi-design-test-'));
  let projectId = '', runId = '';
  const ids: string[] = [];
  try {
    await runGit(['init','-b','main'], repo);
    await runGit(['config','user.name','Sudhi test'], repo);
    await runGit(['config','user.email','test@example.invalid'], repo);
    await writeFile(path.join(repo,'index.html'), '<h1>Original app</h1>');
    await runGit(['add','index.html'], repo);
    await runGit(['commit','-m','Initial state'], repo);
    const project = await upsertProject({ name: 'design-test', rootPath: repo, defaultBranch: 'main' });
    projectId = project.id;
    await updateProjectConfig(project.id, { allowedProviders: ['antigravity'], acceptanceConfig: { designComparison: 'auto' } });
    const connections = [];
    for (const provider of ['codex','antigravity'] as const) {
      const id = randomUUID();
      ids.push(id);
      connections.push(await upsertConnection({ id, provider, authMode: provider === 'codex' ? 'chatgpt' : 'oauth-personal',
        accountIdentity: id, displayLabel: provider + ' test', ownerMachine: defaultTeamOwner(), planTier: null,
        status: 'connected', activeSessions: 0, quota: null, rateLimitResetAt: null, permittedProjectIds: [project.id],
        spendingLimitUsd: null, spentUsd: 0, binaryPath: null, availableModels: [], selectedModel: null,
        lastCheckedAt: new Date().toISOString(), lastError: null }));
    }
    const [codex, google] = connections;
    const manager = new ProviderManager();
    vi.spyOn(manager, 'selectEligibleConnection').mockImplementation(async (scope, provider, exact) => {
      if (provider === 'codex') {
        expect(scope.allowedProviders).toEqual(['codex']);
        return codex!;
      }
      expect(scope.allowedProviders).toEqual(['antigravity']);
      return google!;
    });
    const browser = (await discoverBinaries(await getOrCreateAppSettings())).browser!;
    const html = '<html><body><h1>Stitch proposal</h1><button>Save draft</button></body></html>';
    const screenshot = await renderDesign(html, browser, new AbortController().signal);
    vi.mocked(getStitchKey).mockResolvedValue('fixture');
    vi.mocked(generateStitchDesign).mockRejectedValueOnce(new Error('Temporary Stitch failure')).mockResolvedValue({ html, screenshot });
    let generated = 0, graded = 0, edited = 0;
    vi.spyOn(manager, 'runTaskWithConnection').mockImplementation(async (conn, input) => {
      let outputText = '';
      if (input.prompt.startsWith('You are the Sudhi AI Planner')) outputText = JSON.stringify(plan);
      else if (input.requiresEdit) {
        expect(conn.provider).toBe('antigravity');
        const choseCodex = selectedBy === 'user';
        expect(input.prompt).toContain(choseCodex ? 'Second proposal' : 'Stitch proposal');
        expect(input.prompt).not.toContain(choseCodex ? 'Stitch proposal' : 'Second proposal');
        expect(input.images).toEqual([choseCodex ? (await getDesignReview(runId))?.codex : screenshot]);
        await writeFile(path.join(input.worktreePath,'index.html'), '<h1>Implemented draft screen</h1>');
        edited++;
        outputText = 'Implemented intake.';
      } else if (input.images) {
        expect(conn.provider).toBe('antigravity');
        expect(input.images.length).toBe(2);
        const first = input.images[0] === screenshot;
        outputText = JSON.stringify({ A: scores(first ? 9 : 7, 'Visible save action'),
          B: scores(first ? 7 : 9, 'Clear table labels'), tiePreference: 'A' });
        graded++;
      } else {
        expect(input.worktreePath).not.toBe(repo);
        outputText = JSON.stringify({ html: '<html><body><h1>Second proposal</h1><button>Continue</button></body></html>' });
        generated++;
      }
      return { outputText, sessionId: 'fixture-session' };
    });
    const engine = new RunEngine(manager);
    const run = await engine.startNewRun({ projectId, prompt: 'Design an intake screen with Save draft.', plannerConnectionId: google!.id });
    runId = run.id;
    const wait = async () => {
      await vi.waitFor(async () => {
        const current = await getRunById(run.id);
        expect(['failed','ready_for_review']).toContain(current?.status);
      }, { timeout: 45000, interval: 150 });
      return (await getRunById(run.id))!;
    };
    expect((await wait()).errorMessage).toContain('Temporary Stitch failure');
    expect((await getDesignReview(run.id))?.codex).toMatch(/^data:image\/jpeg/);
    expect((await getDesignReview(run.id))?.choiceDeadline).toBeNull();
    expect(edited).toBe(0);
    await engine.resumeRun(run.id);
    await vi.waitFor(async () => expect((await getDesignReview(run.id))?.choiceDeadline).toBeTruthy(), { timeout: 30000 });
    const deadline = (await getDesignReview(run.id))!.choiceDeadline!;
    expect(Date.parse(deadline) - Date.now()).toBeGreaterThan(55_000);
    expect(Date.parse(deadline) - Date.now()).toBeLessThanOrEqual(60_000);
    await openDesignChoice(run.id);
    expect((await getDesignReview(run.id))?.choiceDeadline).toBe(deadline);
    expect([graded, edited]).toEqual([0, 0]);
    if (selectedBy === 'user') {
      await chooseDesign(run.id, projectId, defaultTeamOwner(), 'codex');
    } else {
      await getPool().query("UPDATE run_designs SET choice_deadline = now() - interval '1 second' WHERE run_id = $1", [run.id]);
    }
    await expect(chooseDesign(run.id, projectId, defaultTeamOwner(), 'stitch')).rejects.toThrow('no longer accepting');
    const result = await wait();
    expect(result.errorMessage).toBeNull();
    expect(result.status).toBe('ready_for_review');
    expect((await getDesignReview(run.id))?.decision).toMatchObject({ selectedBy, winner: selectedBy === 'user' ? 'codex' : 'stitch' });
    expect([generated, graded, edited]).toEqual([1, selectedBy === 'user' ? 0 : 1, 1]);
    expect(await readFile(path.join(repo,'index.html'),'utf8')).toBe('<h1>Original app</h1>');
    expect(result.combinedDiff).not.toContain('Stitch proposal');
  } finally {
    if (runId) {
      for (const task of await listTasksForRun(runId)) await removeWorktreeAndBranch(repo, task.worktreePath, task.branchName);
      const run = await getRunById(runId);
      if (run) await removeWorktreeAndBranch(repo, run.integrationWorktreePath, run.integrationBranch);
    }
    if (projectId) await getPool().query('DELETE FROM projects WHERE id = $1', [projectId]);
    for (const id of ids) await getPool().query('DELETE FROM provider_connections WHERE id = $1', [id]);
    await closeDatabasePool();
    await rm(repo, { recursive: true, force: true });
  }
}, 100000);
