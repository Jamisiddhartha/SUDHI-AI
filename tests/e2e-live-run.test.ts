import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadDatabaseEnv } from '../electron/main/config/env';
import { runMigrations } from '../electron/main/db/migrate';
import { closeDatabasePool, connectDatabasePool, getPool } from '../electron/main/db/pool';
import {
  addAttachment,
  createAuditRecord,
  getOrCreateAppSettings,
  defaultTeamOwner,
  getRunById,
  listApprovalsForRun,
  listRunEvents,
  listTasksForRun,
  updateProjectConfig,
  upsertConnection,
  upsertProject
} from '../electron/main/db/repositories';
import { RunEngine } from '../electron/main/engine/scheduler';
import {
  acceptIntegrationBranch,
  removeWorktreeAndBranch,
  runGit
} from '../electron/main/git/git-service';
import { inspectCodexConnection } from '../electron/main/providers/codex-app-server';
import { inspectAntigravityConnection } from '../electron/main/providers/antigravity-acp';
import { discoverBinaries } from '../electron/main/providers/discovery';
import { ProviderManager } from '../electron/main/providers/manager';
import { scanUnifiedDiffForSecrets } from '../electron/shared/redactor';

const createdProjectIds: string[] = [];
const createdConnIds: string[] = [];
const tempDirs: string[] = [];
const provider = process.env.SUDHI_LIVE_PROVIDER === 'antigravity' ? 'antigravity' : 'codex';

beforeAll(async () => {
  const env = loadDatabaseEnv(process.cwd());
  if (!env.configured || !env.databaseUrl) {
    throw new Error('DATABASE_URL must be configured in .env');
  }
  const pool = await connectDatabasePool(env.databaseUrl);
  await runMigrations(pool);
});

afterAll(async () => {
  const pool = getPool();
  for (const id of createdProjectIds) {
    await pool.query('DELETE FROM projects WHERE id = $1', [id]).catch(() => undefined);
  }
  for (const id of createdConnIds) {
    await pool.query('DELETE FROM provider_connections WHERE id = $1', [id]).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
  await closeDatabasePool().catch(() => undefined);
});

describe('Live End-to-End RunEngine execution', () => {
  it(`plans, edits, verifies and accepts changes using the live ${provider} CLI`, async () => {
    const settings = await getOrCreateAppSettings();
    const bins = await discoverBinaries(settings);
    const binary = bins[provider];
    if (!binary) {
      throw new Error(`${provider} CLI must be installed to execute its live E2E test.`);
    }

    const connId = `e2e-${provider}-${Date.now()}`;
    const inspect = provider === 'antigravity' ? inspectAntigravityConnection : inspectCodexConnection;
    const liveConn = await inspect(binary, {
      id: connId,
      ownerMachine: defaultTeamOwner()
    });
    if (liveConn.status !== 'connected') {
      throw new Error(`${provider} connection is not ready (${liveConn.status}): ${liveConn.lastError}`);
    }
    createdConnIds.push(connId);
    await upsertConnection(liveConn);

    // Create real multi-file git repo and external read-only attachment outside the repo
    const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sudhi-e2e-live-'));
    tempDirs.push(baseTmp);
    const repoDir = path.join(baseTmp, 'demo-app');
    const handoffFile = path.join(baseTmp, 'spec-handoff.html');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'test'), { recursive: true });

    fs.writeFileSync(
      handoffFile,
      '<html><body><h1>Health Endpoint Spec</h1><p>GET /health returns {"status":"ok","app":"demo"}</p></body></html>',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'demo-app', version: '1.0.0', scripts: { test: 'node --test' } }, null, 2),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'src', 'app.js'),
      `function handleRequest(url) {\n  if (url === '/') return { status: 200, body: { ok: true } };\n  return { status: 404, body: { error: 'not found' } };\n}\nmodule.exports = { handleRequest };\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'test', 'app.test.js'),
      `const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { handleRequest } = require('../src/app');\ntest('root returns 200', () => {\n  assert.equal(handleRequest('/').status, 200);\n});\n`,
      'utf8'
    );

    await runGit(['init', '-b', 'main'], repoDir);
    await runGit(['config', 'user.email', 'e2e@sudhi.local'], repoDir);
    await runGit(['config', 'user.name', 'Sudhi E2E'], repoDir);
    await runGit(['config', 'core.autocrlf', 'false'], repoDir);
    await runGit(['add', '.'], repoDir);
    await runGit(['commit', '-m', 'Initial demo app'], repoDir);

    const project = await upsertProject({
      name: 'e2e-demo-app',
      rootPath: repoDir,
      defaultBranch: 'main'
    });
    createdProjectIds.push(project.id);

    await updateProjectConfig(project.id, {
      allowedProviders: [provider],
      acceptanceConfig: { testCommand: 'node --test' }
    });
    await addAttachment({
      projectId: project.id,
      filePath: handoffFile,
      label: 'spec-handoff.html',
      mediaType: 'text/html',
      byteSize: fs.statSync(handoffFile).size
    });

    const providerManager = new ProviderManager();
    const runEngine = new RunEngine(providerManager);

    const run = await runEngine.startNewRun({
      projectId: project.id,
      prompt:
        'Implement the GET /health route in src/app.js returning status 200 and body { status: "ok", app: "demo" } per the attached spec-handoff.html, and add a test for /health in test/app.test.js. Do not copy spec-handoff.html into the repo.',
      plannerConnectionId: connId
    });

    // Wait for run completion while auto-resolving any approval callbacks safely inside this test
    const deadline = Date.now() + 300000;
    let finalRun = await getRunById(run.id);
    while (
      finalRun &&
      !['ready_for_review', 'failed', 'cancelled', 'accepted'].includes(finalRun.status) &&
      Date.now() < deadline
    ) {
      const approvals = await listApprovalsForRun(run.id);
      for (const app of approvals) {
        if (app.status === 'pending') {
          await runEngine.resolveApproval(app.id, true);
        }
      }
      await new Promise((r) => setTimeout(r, 1000));
      finalRun = await getRunById(run.id);
    }

    const events = await listRunEvents(run.id);
    if (!finalRun || finalRun.status !== 'ready_for_review') {
      throw new Error(
        `Live E2E run ended in "${finalRun?.status}": ${finalRun?.errorMessage}\nEvents:\n${events
          .slice(-15)
          .map((e) => `[${e.category}] ${e.message}`)
          .join('\n')}`
      );
    }

    const tasks = await listTasksForRun(run.id);
    if (!finalRun.combinedDiff || !finalRun.combinedDiff.includes('/health')) {
      throw new Error(
        `Unexpected combinedDiff=${JSON.stringify(finalRun.combinedDiff)}\nPlan=${JSON.stringify(finalRun.plan)}\nTasks=${JSON.stringify(tasks)}\nEvents=${events.map((e) => `[${e.category}] ${e.message}`).join('\n')}`
      );
    }
    expect(tasks.length).toBeGreaterThanOrEqual(1);
    expect(tasks.every((t) => t.status === 'completed')).toBe(true);
    expect(finalRun.plan).toBeTruthy();
    expect(finalRun.combinedDiff).toContain('/health');
    expect(finalRun.verificationSummary?.passed).toBe(true);
    expect(finalRun.secretScanSummary?.clean).toBe(true);

    // Ensure external handoff file was NOT copied into the repo
    expect(fs.existsSync(path.join(repoDir, 'spec-handoff.html'))).toBe(false);

    // Accept reviewed changes into main branch and verify audit record
    const accepted = await acceptIntegrationBranch({
      repoPath: repoDir,
      baseCommit: finalRun.baseCommit!,
      integrationBranch: finalRun.integrationBranch!,
      targetBranch: 'main',
      reviewedCommit: finalRun.verificationSummary?.reviewedCommit
    });
    expect(accepted.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(accepted.commitSha).toBe(finalRun.verificationSummary?.reviewedCommit);

    const audit = await createAuditRecord({
      projectId: project.id,
      runId: finalRun.id,
      commitSha: accepted.commitSha,
      acceptedBy: settings.teamOwnerName,
      diffScan: scanUnifiedDiffForSecrets(finalRun.combinedDiff ?? ''),
      verificationEvidence: finalRun.verificationSummary
    });
    expect(audit.commitSha).toBe(accepted.commitSha);

    // Clean up temporary worktrees/branches
    for (const t of tasks) {
      await removeWorktreeAndBranch(repoDir, t.worktreePath, t.branchName);
    }
    await removeWorktreeAndBranch(
      repoDir,
      finalRun.integrationWorktreePath,
      finalRun.integrationBranch
    );

    // Verify accepted code on main passes tests cleanly
    const appMod = require(path.join(repoDir, 'src', 'app.js')) as {
      handleRequest: (u: string) => { status: number; body: Record<string, unknown> };
    };
    const healthRes = appMod.handleRequest('/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body).toEqual({ status: 'ok', app: 'demo' });
  }, 320000);
});
