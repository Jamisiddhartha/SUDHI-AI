import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadDatabaseEnv } from '../electron/main/config/env';
import { runMigrations } from '../electron/main/db/migrate';
import { closeDatabasePool, connectDatabasePool, getPool } from '../electron/main/db/pool';
import {
  addAttachment,
  appendRunEvent,
  computeTeamBoardSummary,
  createAuditRecord,
  createRun,
  createTasksForRun,
  getRunById,
  listAttachments,
  listRunEvents,
  listTasksForRun,
  markAuditPushed,
  updateProjectConfig,
  updateTask,
  upsertConnection,
  upsertProject
} from '../electron/main/db/repositories';
import { RunEngine } from '../electron/main/engine/scheduler';
import { ProviderManager } from '../electron/main/providers/manager';

let dbConnected = false;
const createdProjectIds: string[] = [];
const createdConnectionIds: string[] = [];

beforeAll(async () => {
  const env = loadDatabaseEnv(process.cwd());
  if (!env.configured || !env.databaseUrl) {
    throw new Error('DATABASE_URL must be configured in .env to run PostgreSQL integration tests.');
  }
  const pool = await connectDatabasePool(env.databaseUrl);
  await runMigrations(pool);
  dbConnected = true;
});

afterAll(async () => {
  if (dbConnected) {
    const pool = getPool();
    for (const id of createdProjectIds) {
      await pool.query('DELETE FROM projects WHERE id = $1', [id]).catch(() => undefined);
    }
    for (const id of createdConnectionIds) {
      await pool.query('DELETE FROM provider_connections WHERE id = $1', [id]).catch(() => undefined);
    }
  }
  await closeDatabasePool().catch(() => undefined);
});

describe('PostgreSQL schema, persistence & crash recovery', () => {
  it('persists projects, attachments, connections, runs, tasks, recovery, and audit records', async () => {
    const tempProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sudhi-db-proj-'));
    try {
      const project = await upsertProject({
        name: 'vitest-temp-project',
        rootPath: tempProjectDir,
        defaultBranch: 'main'
      });
      createdProjectIds.push(project.id);

      const updatedProject = await updateProjectConfig(project.id, {
        allowedProviders: ['codex', 'antigravity']
      });
      expect(updatedProject.allowedProviders).toEqual(['codex', 'antigravity']);

      const att = await addAttachment({
        projectId: project.id,
        filePath: path.join(os.tmpdir(), 'external-design.html'),
        label: 'external-design.html',
        mediaType: 'text/html',
        byteSize: 128
      });
      expect(att.readOnly).toBe(true);
      const attachments = await listAttachments(project.id);
      expect(attachments).toHaveLength(1);

      const connId = `test-conn-${Date.now()}`;
      createdConnectionIds.push(connId);
      const conn = await upsertConnection({
        id: connId,
        provider: 'codex',
        authMode: 'chatgpt',
        accountIdentity: 'dev@sudhi.local',
        displayLabel: 'Test Codex',
        ownerMachine: 'test-host',
        planTier: 'plus',
        status: 'connected',
        activeSessions: 1,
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
      expect(conn.status).toBe('connected');

      const summary = computeTeamBoardSummary([conn]);
      const codexRow = summary.find((s) => s.provider === 'codex')!;
      expect(codexRow.distinctAccounts).toBe(1);
      expect(codexRow.workingSessions).toBe(1);

      const run = await createRun({
        projectId: project.id,
        prompt: 'Implement test module',
        plannerConnectionId: conn.id
      });
      const [tDone, tRunning] = await createTasksForRun(run.id, [
        {
          taskKey: 'done-step',
          title: 'Completed step',
          description: 'Already finished before crash',
          kind: 'backend',
          status: 'completed',
          preferredProvider: 'codex',
          assignedConnectionId: conn.id,
          assignedLabel: 'codex',
          sessionId: 'sess-1',
          worktreePath: null,
          branchName: 'sudhi/done',
          requiresEdit: true,
          ownedFiles: ['a.ts'],
          dependencies: [],
          apiContract: null,
          acceptanceChecks: ['pass'],
          attemptCount: 1,
          maxAttempts: 3,
          lastErrorSignature: null,
          waitingReason: null,
          outputSummary: 'done',
          errorMessage: null,
          checkpoint: { committed: true }
        },
        {
          taskKey: 'crashed-step',
          title: 'Running step at crash',
          description: 'Was running when app stopped',
          kind: 'frontend',
          status: 'running',
          preferredProvider: 'antigravity',
          assignedConnectionId: null,
          assignedLabel: null,
          sessionId: null,
          worktreePath: null,
          branchName: null,
          requiresEdit: true,
          ownedFiles: ['b.ts'],
          dependencies: ['done-step'],
          apiContract: null,
          acceptanceChecks: ['pass'],
          attemptCount: 1,
          maxAttempts: 3,
          lastErrorSignature: null,
          waitingReason: null,
          outputSummary: null,
          errorMessage: null,
          checkpoint: null
        }
      ]);

      await appendRunEvent({
        runId: run.id,
        taskId: tRunning!.id,
        level: 'info',
        category: 'secret-check',
        message: 'Connected with key sk-proj-123456789012345678901234567890'
      });
      const events = await listRunEvents(run.id);
      expect(events[0]?.message).not.toContain('12345678901234567890');
      expect(events[0]?.message).toContain('***REDACTED***');

      // Simulate restart recovery
      await updateTask(tRunning!.id, { status: 'running' });
      const engine = new RunEngine(new ProviderManager());
      const remoteRun = await createRun({
        projectId: project.id,
        prompt: 'Assigned to another machine',
        plannerConnectionId: null
      });
      await getPool().query('UPDATE runs SET owner_machine = $1 WHERE id = $2', ['elsewhere@sudhi-test', remoteRun.id]);
      await engine.recoverOnStartup();
      expect((await getRunById(remoteRun.id))?.status).toBe('inspecting');
      await expect(engine.cancelRun(remoteRun.id)).rejects.toThrow(/machine that started/i);

      const recoveredRun = await getRunById(run.id);
      const recoveredTasks = await listTasksForRun(run.id);
      expect(recoveredRun?.status).toBe('paused');
      expect(recoveredTasks.find((t) => t.id === tDone!.id)?.status).toBe('completed');
      expect(recoveredTasks.find((t) => t.id === tRunning!.id)?.status).toBe('paused');

      const audit = await createAuditRecord({
        projectId: project.id,
        runId: run.id,
        commitSha: 'deadbeef1234567890',
        acceptedBy: 'tester',
        diffScan: { clean: true, findings: [], scannedAt: new Date().toISOString() },
        verificationEvidence: null
      });
      await markAuditPushed(run.id, 'origin');
      expect(audit.commitSha).toBe('deadbeef1234567890');
    } finally {
      fs.rmSync(tempProjectDir, { recursive: true, force: true });
    }
  });
});
