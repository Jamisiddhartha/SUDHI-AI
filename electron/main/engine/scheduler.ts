import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type {
  ProjectAttachment,
  ProjectRecord,
  RunPlan,
  RunRecord,
  TaskRecord
} from '../../shared/types';
import { redactSecrets, scanUnifiedDiffForSecrets } from '../../shared/redactor';
import {
  appendRunEvent,
  cancelPendingApprovalsForRun,
  claimTaskWithLease,
  createApprovalRequest,
  createRun,
  createTaskAttempt,
  createTasksForRun,
  defaultTeamOwner,
  finishTaskAttempt,
  getConnectionById,
  getOrCreateAppSettings,
  getProjectById,
  getRunById,
  listAttachments,
  listIncompleteRuns,
  listTasksForRun,
  recoverExpiredWorkerLeases,
  releaseWorkerLease,
  renewWorkerLease,
  resolveApprovalRequest,
  updateRun,
  updateTask
} from '../db/repositories';
import {
  buildWorktreePath,
  commitWorktreeChanges,
  createIsolatedWorktree,
  getOutgoingHistoryPatch,
  hasOwnedFileOverlap,
  integrateTaskBranches,
  removeWorktreeAndBranch,
  runGit
} from '../git/git-service';
import { discoverBinaries } from '../providers/discovery';
import type { ProviderManager } from '../providers/manager';
import {
  clearDesignWaitState,
  getDesign,
  listWaitingDesignRuns
} from '../db/designs';
import { buildAttachmentContextForPrompt, inspectProjectWorkspace } from './inspector';
import { generateDynamicRunPlan, routeAdditionalTask } from './planner';
import {
  DesignWaitSignal,
  designHandoff,
  prepareDesign,
  shouldCompareDesigns
} from './design';
import { runVerificationSuite } from './verifier';

export { hasOwnedFileOverlap };

export function taskNeedsDesign(task: TaskRecord, allTasks: TaskRecord[]): boolean {
  if (!task.requiresEdit) return false;
  if (task.kind === 'frontend') return true;
  if (['backend', 'test', 'review', 'inspect'].includes(task.kind)) return false;
  return !allTasks.some((t) => t.kind === 'frontend');
}

export function computeErrorSignature(errMsg: string): string {
  const normalized = errMsg.toLowerCase().replace(/\b[0-9a-f]{7,40}\b/g, '<sha>').trim();
  return crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 16);
}

export function topologicalOrderTasks(tasks: TaskRecord[]): TaskRecord[] {
  const byKey = new Map(tasks.map((t) => [t.taskKey, t]));
  const visited = new Set<string>();
  const ordered: TaskRecord[] = [];

  const visit = (task: TaskRecord) => {
    if (visited.has(task.taskKey)) return;
    visited.add(task.taskKey);
    for (const depKey of task.dependencies) {
      const dep = byKey.get(depKey);
      if (dep) visit(dep);
    }
    ordered.push(task);
  };

  for (const t of tasks) visit(t);
  return ordered;
}

export class RunEngine extends EventEmitter {
  private activeAbortControllers = new Map<string, AbortController>();
  private activeTaskSteerFns = new Map<
    string,
    { runId: string; steer: (text: string) => Promise<void> }
  >();
  private pendingApprovals = new Map<
    string,
    { runId: string; resolve: (decision: Record<string, unknown>) => void }
  >();
  private activeRunLoops = new Map<string, Promise<void>>();
  private retryTimers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly providerManager: ProviderManager) {
    super();
  }

  private clearRetryTimer(runId: string): void {
    const timer = this.retryTimers.get(runId);
    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(runId);
    }
  }

  dispose(): void {
    for (const timer of this.retryTimers.values()) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
  }

  private scheduleDesignRetry(runId: string, nextRetryAtIso: string): void {
    this.clearRetryTimer(runId);
    const delayMs = Math.max(25, Date.parse(nextRetryAtIso) - Date.now());
    const boundedDelay = Math.min(delayMs, 2_147_483_647);
    const timer = setTimeout(() => {
      this.retryTimers.delete(runId);
      if (delayMs > 2_147_483_647) {
        this.scheduleDesignRetry(runId, nextRetryAtIso);
        return;
      }
      this.resumeScheduledDesign(runId, nextRetryAtIso).catch((err) => {
        console.error(`Failed scheduled resume for run ${runId}:`, err);
      });
    }, boundedDelay);
    this.retryTimers.set(runId, timer);
  }

  private async resumeScheduledDesign(runId: string, expectedRetry: string): Promise<void> {
    await this.activeRunLoops.get(runId);
    const run = await getRunById(runId);
    if (run?.status !== 'waiting') return;
    const checkpoint = await getDesign(runId);
    if (checkpoint?.next_retry_at && new Date(checkpoint.next_retry_at).getTime() === Date.parse(expectedRetry)) {
      await this.resumeRun(runId);
    }
  }

  async resumeRunsWaitingForStitchAccount(accountId?: string | null): Promise<string[]> {
    const waiting = await listWaitingDesignRuns(defaultTeamOwner(), accountId ?? null);
    const resumed: string[] = [];
    for (const item of waiting) {
      if (item.lastErrorKind === 'invalid_key' || (accountId && item.lastErrorKind === 'permission_denied')) {
        this.clearRetryTimer(item.runId);
        await clearDesignWaitState(item.runId);
        await appendRunEvent({
          runId: item.runId,
          level: 'info',
          category: 'design',
          message: 'Google Stitch reconnected; resuming run automatically.'
        });
        await this.resumeRun(item.runId);
        resumed.push(item.runId);
      }
    }
    return resumed;
  }

  async resumeRunsWaitingForStitchKey(): Promise<string[]> {
    return this.resumeRunsWaitingForStitchAccount(null);
  }

  private streamRunEvents(runId: string, category: string, taskId?: string) {
    const buffered: Array<{ level: 'info' | 'warn' | 'error'; text: string }> = [];
    let timer: NodeJS.Timeout | undefined;
    let pending = Promise.resolve();
    const flush = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      const batch = buffered.splice(0);
      pending = pending.then(async () => {
        for (const { level, text } of batch) {
          await appendRunEvent({ runId, taskId, category, level, message: text });
        }
        if (batch.length) this.emit('run-updated');
      }).catch(() => undefined);
      return pending;
    };
    return {
      flush,
      write: (level: 'info' | 'warn' | 'error', text: string) => {
        const last = buffered.at(-1);
        if (last?.level === level) last.text += text;
        else buffered.push({ level, text });
        timer ??= setTimeout(flush, 900);
      }
    };
  }

  async recoverOnStartup(): Promise<void> {
    const recoveredLeases = await recoverExpiredWorkerLeases(defaultTeamOwner());
    for (const item of recoveredLeases) {
      await appendRunEvent({
        runId: item.runId,
        taskId: item.taskId,
        level: 'warn',
        category: 'recovery',
        message: `Recovered expired worker lease for task "${item.taskKey}" on startup.`
      }).catch(() => undefined);
    }
    const incomplete = await listIncompleteRuns();
    for (const run of incomplete) {
      await cancelPendingApprovalsForRun(run.id);

      if (run.status === 'waiting') {
        const designRow = await getDesign(run.id);
        if (designRow?.last_error_kind === 'invalid_key' || designRow?.last_error_kind === 'permission_denied') {
          await appendRunEvent({
            runId: run.id,
            level: 'warn',
            category: 'design-wait',
            message:
              designRow.wait_reason ??
              'Recovered run waiting for a valid Google Stitch API key replacement.'
          });
          continue;
        }
        const retryAt = designRow?.next_retry_at
          ? designRow.next_retry_at instanceof Date
            ? designRow.next_retry_at.toISOString()
            : new Date(designRow.next_retry_at).toISOString()
          : null;
        if (retryAt && Date.parse(retryAt) <= Date.now()) {
          await appendRunEvent({
            runId: run.id,
            level: 'info',
            category: 'recovery',
            message: 'Stitch retry time elapsed while Sudhi was closed; resuming automatically.'
          });
          await this.resumeRun(run.id);
        } else if (retryAt) {
          this.scheduleDesignRetry(run.id, retryAt);
          await appendRunEvent({
            runId: run.id,
            level: 'info',
            category: 'recovery',
            message: `Restored scheduled Stitch retry for ${new Date(retryAt).toLocaleTimeString()}.`
          });
        } else {
          await updateRun(run.id, { status: 'paused' });
        }
        continue;
      }

      const tasks = await listTasksForRun(run.id);
      for (const t of tasks) {
        await releaseWorkerLease(t.id, defaultTeamOwner()).catch(() => undefined);
        if (t.status === 'running') {
          await updateTask(t.id, {
            status: 'paused',
            waitingReason: 'Interrupted by application restart — ready to resume from checkpoint'
          });
        }
      }
      if (run.status === 'inspecting' || run.status === 'planning') {
        await updateRun(run.id, {
          status: 'paused',
          errorMessage: 'Interrupted before task plan completed. Resume or start a new run.'
        });
      } else {
        await updateRun(run.id, { status: 'paused' });
      }
      await appendRunEvent({
        runId: run.id,
        level: 'warn',
        category: 'recovery',
        message: 'Recovered interrupted run state on startup. Completed tasks were preserved.'
      });
    }
    this.emit('run-updated');
  }

  async resolveApproval(approvalId: string, approved: boolean, payload?: Record<string, unknown>): Promise<void> {
    const waiter = this.pendingApprovals.get(approvalId);
    if (!waiter) return;
    this.pendingApprovals.delete(approvalId);
    const decision: Record<string, unknown> = { ...(payload ?? {}), approved };
    try {
      await resolveApprovalRequest(approvalId, approved ? 'approved' : 'denied', decision);
      waiter.resolve(decision);
    } catch (error) {
      waiter.resolve({ approved: false });
      throw error;
    }
    this.emit('approval-resolved');
  }

  private async stopRunLoop(runId: string): Promise<void> {
    this.activeAbortControllers.get(runId)?.abort();
    for (const [approvalId, waiter] of this.pendingApprovals) {
      if (waiter.runId !== runId) continue;
      this.pendingApprovals.delete(approvalId);
      waiter.resolve({ approved: false, cancelled: true });
    }
    await this.activeRunLoops.get(runId);
    await cancelPendingApprovalsForRun(runId);
  }

  private async requestApproval(
    details: Parameters<typeof createApprovalRequest>[0],
    signal: AbortSignal
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) return { approved: false };
    const approval = await createApprovalRequest(details);
    if (signal.aborted) {
      await resolveApprovalRequest(approval.id, 'cancelled', { cancelled: true });
      return { approved: false };
    }
    return new Promise((resolve) => {
      this.pendingApprovals.set(approval.id, { runId: details.runId, resolve });
      this.emit('run-updated');
    });
  }

  async startNewRun(input: {
    projectId: string;
    prompt: string;
    plannerConnectionId: string | null;
  }): Promise<RunRecord> {
    const project = await getProjectById(input.projectId);
    if (!project) throw new Error('Project not found.');
    if (!input.prompt.trim()) throw new Error('Prompt cannot be empty.');
    if (project.allowedProviders.length === 0) {
      throw new Error(
        `No providers are authorized for "${project.name}". Enable at least one provider in Project Settings.`
      );
    }

    const run = await createRun(input);
    this.launchRunLoop(run.id);
    return run;
  }

  async pauseRun(runId: string): Promise<void> {
    const run = await getRunById(runId);
    if (
      !run ||
      !['inspecting', 'planning', 'running', 'waiting', 'integrating', 'verifying'].includes(run.status)
    ) {
      return;
    }
    this.assertRunOwner(run);
    this.clearRetryTimer(runId);
    await this.stopRunLoop(runId);
    const tasks = await listTasksForRun(runId);
    for (const t of tasks) {
      if (t.status === 'running' || t.status === 'ready') {
        await updateTask(t.id, { status: 'paused', waitingReason: 'Paused by user' });
      }
    }
    await updateRun(runId, { status: 'paused' });
    await appendRunEvent({
      runId,
      level: 'info',
      category: 'control',
      message: 'Run paused by user.'
    });
    this.emit('run-updated');
  }

  async resumeRun(runId: string): Promise<void> {
    if (this.activeRunLoops.has(runId)) return;
    const run = await getRunById(runId);
    if (!run) throw new Error('Run not found.');
    this.assertRunOwner(run);
    if (!['paused', 'waiting', 'failed', 'ready_for_review'].includes(run.status)) {
      throw new Error(`Cannot resume run in status "${run.status}".`);
    }
    this.clearRetryTimer(runId);
    const tasks = await listTasksForRun(runId);
    for (const t of tasks) {
      if (t.status === 'paused' || t.status === 'failed') {
        await updateTask(t.id, {
          status: 'pending', waitingReason: null, errorMessage: null, finishedAt: null
        });
      }
    }
    await updateRun(runId, {
      status: run.plan ? 'running' : 'inspecting',
      errorMessage: null
    });
    await appendRunEvent({
      runId,
      level: 'info',
      category: 'control',
      message: 'Resuming run from saved checkpoint.'
    });
    this.launchRunLoop(runId);
  }

  async retryTask(runId: string, taskId: string): Promise<void> {
    const run = await getRunById(runId);
    if (!run) throw new Error('Run not found.');
    this.assertRunOwner(run);
    const tasks = await listTasksForRun(runId);
    const target = tasks.find((t) => t.id === taskId);
    if (!target) throw new Error('Task not found.');
    if (!['failed', 'paused', 'cancelled'].includes(target.status)) {
      throw new Error(`Cannot retry task in status "${target.status}".`);
    }
    await releaseWorkerLease(target.id, defaultTeamOwner()).catch(() => undefined);
    await updateTask(target.id, {
      status: 'ready',
      waitingReason: 'Manual retry requested by user',
      errorMessage: null,
      lastErrorSignature: null,
      finishedAt: null,
      maxAttempts: Math.max(target.maxAttempts, target.attemptCount + 1)
    });
    if (['failed', 'paused', 'cancelled'].includes(run.status)) {
      await updateRun(runId, { status: 'running', errorMessage: null, finishedAt: null });
    }
    await appendRunEvent({
      runId,
      taskId: target.id,
      level: 'info',
      category: 'control',
      message: `Retrying task "${target.title}".`
    });
    this.emit('run-updated');
    if (!this.activeRunLoops.has(runId)) {
      this.launchRunLoop(runId);
    }
  }

  async steerRun(runId: string, message: string): Promise<void> {
    const trimmed = message.trim();
    if (!trimmed) throw new Error('Follow-up message cannot be empty.');
    const run = await getRunById(runId);
    if (!run) throw new Error('Run not found.');
    this.assertRunOwner(run);
    if (run.status === 'accepted' || run.status === 'cancelled') {
      throw new Error(`Cannot send follow-up to run in status "${run.status}".`);
    }

    await appendRunEvent({
      runId,
      level: 'info',
      category: 'steer',
      message: `User follow-up: ${trimmed}`
    });

    const liveWorkers = [...this.activeTaskSteerFns.values()].filter((w) => w.runId === runId);
    if (liveWorkers.length > 0) {
      await Promise.all(liveWorkers.map((w) => w.steer(trimmed)));
      this.emit('run-updated');
      return;
    }

    // If paused, failed, or waiting in review, add a scoped follow-up task and resume cleanly
    if (!run.plan) {
      await updateRun(runId, { prompt: `${run.prompt}\n\nFollow-up: ${trimmed}`, errorMessage: null });
      await this.resumeRun(runId);
      return;
    }

    const existingTasks = await listTasksForRun(runId);
    const completedKeys = existingTasks
      .filter((t) => t.status === 'completed')
      .map((t) => t.taskKey);
    const followKey = `followup-${existingTasks.length + 1}`;
    const settings = await getOrCreateAppSettings();

    await createTasksForRun(runId, [
      {
        taskKey: followKey,
        title: `Follow-up: ${trimmed.slice(0, 60)}`,
        description: trimmed,
        kind: 'implement',
        status: 'pending',
        preferredProvider: null,
        assignedConnectionId: null,
        assignedLabel: null,
        sessionId: null,
        worktreePath: null,
        branchName: null,
        requiresEdit: true,
        ownedFiles: ['*'],
        dependencies: completedKeys,
        apiContract: null,
        acceptanceChecks: ['Follow-up request implemented and verification passes'],
        attemptCount: 0,
        maxAttempts: settings.maxTaskAttempts,
        lastErrorSignature: null,
        waitingReason: null,
        outputSummary: null,
        errorMessage: null,
        checkpoint: null
      }
    ]);
    await this.resumeRun(runId);
  }

  async cancelRun(runId: string): Promise<void> {
    const run = await getRunById(runId);
    if (!run || run.status === 'accepted' || run.status === 'cancelled') return;
    this.assertRunOwner(run);
    this.clearRetryTimer(runId);
    await clearDesignWaitState(runId).catch(() => undefined);
    await this.stopRunLoop(runId);
    const stopped = (await getRunById(runId)) ?? run;
    const project = await getProjectById(run.projectId);
    const settings = await getOrCreateAppSettings();
    const binaries = await discoverBinaries(settings);
    const gitBin = binaries.git ?? 'git';

    const tasks = await listTasksForRun(runId);
    for (const t of tasks) {
      if (project) {
        await removeWorktreeAndBranch(project.rootPath, t.worktreePath, t.branchName, gitBin);
      }
      if (!['completed', 'dropped', 'cancelled'].includes(t.status)) {
        await updateTask(t.id, { status: 'cancelled', waitingReason: 'Cancelled by user' });
      }
    }
    if (project) {
      await removeWorktreeAndBranch(
        project.rootPath,
        stopped.integrationWorktreePath,
        stopped.integrationBranch,
        gitBin
      );
    }

    await updateRun(runId, {
      status: 'cancelled',
      finishedAt: new Date().toISOString()
    });
    await appendRunEvent({
      runId,
      level: 'warn',
      category: 'control',
      message: 'Run cancelled. Temporary worktrees were cleaned up; original repo files remain untouched.'
    });
    this.emit('run-updated');
  }

  private assertRunOwner(run: RunRecord): void {
    if (run.ownerMachine !== defaultTeamOwner()) {
      throw new Error('Run controls are available on the machine that started the run.');
    }
  }

  private launchRunLoop(runId: string): void {
    if (this.activeRunLoops.has(runId)) return;
    const controller = new AbortController();
    this.activeAbortControllers.set(runId, controller);

    const loop = this.executeRunPipeline(runId, controller.signal)
      .catch(async (err) => {
        if (controller.signal.aborted) return;
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        await updateRun(runId, {
          status: 'failed',
          errorMessage: msg,
          finishedAt: new Date().toISOString()
        });
        await appendRunEvent({
          runId,
          level: 'error',
          category: 'run',
          message: `Run failed: ${msg}`
        });
      })
      .finally(() => {
        this.activeRunLoops.delete(runId);
        this.activeAbortControllers.delete(runId);
        this.emit('run-updated');
      });
    this.activeRunLoops.set(runId, loop);
  }

  private async executeRunPipeline(runId: string, signal: AbortSignal): Promise<void> {
    let run = await getRunById(runId);
    if (!run) return;
    const project = await getProjectById(run.projectId);
    if (!project) throw new Error('Project missing.');
    const settings = await getOrCreateAppSettings();
    const binaries = await discoverBinaries(settings);
    const gitBin = binaries.git ?? 'git';
    const attachments = await listAttachments(project.id);

    if (!run.inspection || !run.baseCommit) {
      await updateRun(runId, { status: 'inspecting' });
      this.emit('run-updated');
      await appendRunEvent({
        runId,
        level: 'info',
        category: 'inspect',
        message: `Inspecting workspace "${project.rootPath}"...`
      });

      const inspection = await inspectProjectWorkspace(project.rootPath, gitBin);
      if (!inspection.isGitRepo || !inspection.baseCommit) {
        throw new Error(
          `Workspace "${project.rootPath}" must be an initialized Git repository with at least one commit so Sudhi AI can isolate changes in worktrees.`
        );
      }

      if (inspection.dirtyFiles.length > 0) {
        await appendRunEvent({
          runId,
          level: 'warn',
          category: 'inspect',
          message: `Detected ${inspection.dirtyFiles.length} uncommitted file(s) in working tree. Sudhi AI will preserve them via isolated worktrees.`,
          metadata: { dirtyFiles: inspection.dirtyFiles.map((d) => d.path) }
        });
      }

      run = await updateRun(runId, {
        inspection,
        baseCommit: inspection.baseCommit,
        baseBranch: inspection.gitBranch ?? project.defaultBranch
      });
      this.emit('run-updated');
    }

    if (!run.plan) {
      await updateRun(runId, { status: 'planning' });
      this.emit('run-updated');

      const plannerConn = await this.providerManager.selectEligibleConnection(
        project,
        null,
        run.plannerConnectionId
      );
      if (!plannerConn) {
        throw new Error(
          'No eligible connected provider is available to build the plan. Check Connections and Project Allowed Providers.'
        );
      }

      await appendRunEvent({
        runId,
        level: 'info',
        category: 'plan',
        message: `Deriving task plan using ${plannerConn.displayLabel} (${plannerConn.provider})...`
      });

      const plannerLog = this.streamRunEvents(runId, 'planner-stream');
      const plan = await generateDynamicRunPlan({
        project,
        inspection: run.inspection!,
        attachments,
        prompt: run.prompt,
        plannerConnection: plannerConn,
        providerManager: this.providerManager,
        onLog: plannerLog.write,
        abortSignal: signal
      }).finally(plannerLog.flush);

      if (signal.aborted) return;

      plan.compareDesigns = shouldCompareDesigns(project.acceptanceConfig.designComparison, plan, attachments);
      if (plan.compareDesigns) {
        const hasFrontend = plan.tasks.some((t) => t.kind === 'frontend');
        for (const task of plan.tasks) {
          if (
            task.requiresEdit &&
            (task.kind === 'frontend' || (!hasFrontend && !['backend', 'test', 'review', 'inspect'].includes(task.kind)))
          ) {
            task.preferredProvider = 'antigravity';
          }
        }
      }

      for (const dropped of plan.droppedTasks) {
        await appendRunEvent({
          runId,
          level: 'info',
          category: 'adapt',
          message: `Skipped unnecessary task "${dropped.title}": ${dropped.reason}`
        });
      }

      await createTasksForRun(
        runId,
        plan.tasks.map((t) => ({
          taskKey: t.key,
          title: t.title,
          description: t.description,
          kind: t.kind,
          status: 'pending',
          preferredProvider: t.preferredProvider,
          assignedConnectionId: null,
          assignedLabel: null,
          sessionId: null,
          worktreePath: null,
          branchName: null,
          requiresEdit: t.requiresEdit,
          ownedFiles: t.ownedFiles,
          dependencies: t.dependencies,
          apiContract: t.apiContract,
          acceptanceChecks: t.acceptanceChecks,
          routing: t.routing ?? null,
          acceptedModel: null,
          acceptedEffort: null,
          attemptCount: 0,
          maxAttempts: settings.maxTaskAttempts,
          lastErrorSignature: null,
          waitingReason: null,
          outputSummary: null,
          errorMessage: null,
          checkpoint: null
        }))
      );

      run = await updateRun(runId, {
        plan,
        plannerConnectionId: plannerConn.id,
        status: 'running'
      });
      await appendRunEvent({
        runId,
        level: 'info',
        category: 'plan',
        message: `Plan created with ${plan.tasks.length} task(s): ${plan.rationale}`
      });
      this.emit('run-updated');
    }

    const designState: {
      enabled: boolean;
      finished: boolean;
      result: Awaited<ReturnType<typeof prepareDesign>> | null;
      waitSignal: DesignWaitSignal | null;
      error: unknown;
      promise: Promise<void> | null;
    } = {
      enabled: Boolean(run.plan?.compareDesigns),
      finished: !run.plan?.compareDesigns,
      result: null,
      waitSignal: null,
      error: null,
      promise: null
    };

    if (designState.enabled) {
      designState.promise = prepareDesign({
        runId,
        prompt: run.prompt,
        project,
        manager: this.providerManager,
        browser: binaries.browser,
        signal,
        onProgress: async (message) => {
          await appendRunEvent({ runId, level: 'info', category: 'design', message });
          this.emit('run-updated');
        }
      })
        .then((res) => {
          designState.result = res;
        })
        .catch((err) => {
          if (err instanceof DesignWaitSignal) {
            designState.waitSignal = err;
          } else {
            designState.error = err;
          }
        })
        .finally(() => {
          designState.finished = true;
          this.emit('run-updated');
        });
    }

    // Main DAG + Integration + Verification + Bounded Repair loop
    let repairCycles = (await listTasksForRun(runId)).filter(
      (task) => task.taskKey.startsWith('repair-conflict-') || task.taskKey.startsWith('repair-verify-')
    ).length;
    let lastVerifySignature: string | null = null;

    while (!signal.aborted) {
      await this.executeTaskDag(runId, project, attachments, gitBin, signal, designState);
      if (signal.aborted) return;

      if (designState.waitSignal) {
        const err = designState.waitSignal;
        await updateRun(runId, { status: 'waiting', errorMessage: null });
        await appendRunEvent({
          runId,
          level: 'warn',
          category: 'design-wait',
          message: err.waitReason,
          metadata: {
            kind: err.kind,
            attemptCount: err.attemptCount,
            nextRetryAt: err.nextRetryAt
          }
        });
        if (err.nextRetryAt) {
          this.scheduleDesignRetry(runId, err.nextRetryAt);
        }
        this.emit('run-updated');
        return;
      }

      if (designState.error) {
        throw designState.error;
      }

      const latestRun = (await getRunById(runId))!;
      const plannerProvider = latestRun.plannerConnectionId
        ? (await getConnectionById(latestRun.plannerConnectionId))?.provider ?? 'codex'
        : 'codex';
      const tasks = await listTasksForRun(runId);
      const anyFailed = tasks.some((t) => t.status === 'failed');
      if (anyFailed) {
        const failedMsgs = tasks
          .filter((t) => t.status === 'failed')
          .map((t) => `${t.taskKey}: ${t.errorMessage ?? 'failed'}`)
          .join(' | ');
        throw new Error(`One or more tasks failed: ${failedMsgs}`);
      }

      const orderedTasks = topologicalOrderTasks(tasks);
      const editingTasks = orderedTasks.filter(
        (t) => t.status === 'completed' && t.requiresEdit && t.branchName && t.checkpoint?.committed
      );
      const conflictRepair = editingTasks.filter((t) => t.taskKey.startsWith('repair-conflict-')).at(-1);
      const editingBranches = (conflictRepair
        ? [conflictRepair, ...editingTasks.filter((t) => t.id !== conflictRepair.id)]
        : editingTasks
      ).map((t) => ({ taskKey: t.taskKey, branchName: t.branchName! }));

      await updateRun(runId, { status: 'integrating' });
      this.emit('run-updated');
      await appendRunEvent({
        runId,
        level: 'info',
        category: 'integrate',
        message: `Integrating ${editingBranches.length} task branch(es) into temporary branch...`
      });

      const intBranch = `sudhi/${runId.slice(0, 8)}/integrate`;
      const intWorktree = buildWorktreePath(project.rootPath, runId, 'integrate');
      await updateRun(runId, { integrationBranch: intBranch, integrationWorktreePath: intWorktree });
      const integration = await integrateTaskBranches({
        repoPath: project.rootPath,
        baseCommit: latestRun.baseCommit!,
        integrationBranch: intBranch,
        integrationWorktreePath: intWorktree,
        branches: editingBranches,
        gitBin
      });
      signal.throwIfAborted();

      if (!integration.ok) {
        if (!integration.conflictedFiles.length || !integration.integrationCommit || !integration.conflictingBranch) {
          throw new Error(`Integration could not merge ${integration.conflictingBranch}: ${integration.error}`);
        }
        const sig = computeErrorSignature(
          `conflict:${integration.conflictingBranch}:${integration.conflictedFiles.join(',')}`
        );
        if (repairCycles >= settings.maxTaskAttempts || sig === lastVerifySignature) {
          throw new Error(
            `Merge conflict during integration on ${integration.conflictingBranch} (${integration.conflictedFiles.join(', ')})`
          );
        }
        repairCycles += 1;
        lastVerifySignature = sig;
        const mergePaths = await runGit(
          ['diff', '--name-only', '--no-renames', '-z', `${integration.integrationCommit}...${integration.conflictingBranch}`],
          intWorktree,
          gitBin
        );
        await this.enqueueRepairTask(runId, {
          key: `repair-conflict-${repairCycles}`,
          title: `Resolve integration conflict (${integration.conflictedFiles.join(', ')})`,
          description: `Resolve merge conflict from branch ${integration.conflictingBranch} on files: ${integration.conflictedFiles.join(', ')}. Error: ${integration.error}`,
          ownedFiles: [...new Set([...integration.conflictedFiles, ...mergePaths.stdout.split('\0').filter(Boolean)])],
          dependencies: orderedTasks.filter((t) => t.status === 'completed').map((t) => t.taskKey),
          conflict: { base: integration.integrationCommit, branch: integration.conflictingBranch }
        });
        continue;
      }

      await updateRun(runId, {
        integrationBranch: intBranch,
        integrationWorktreePath: intWorktree,
        combinedDiff: redactSecrets(integration.diff),
        status: 'verifying'
      });
      this.emit('run-updated');

      const historyPatch = await getOutgoingHistoryPatch(
        intWorktree, latestRun.baseCommit!, integration.integrationCommit!, gitBin
      );
      const secretScan = scanUnifiedDiffForSecrets(historyPatch);
      if (!secretScan.clean) {
        await updateRun(runId, {
          status: 'failed',
          secretScanSummary: secretScan,
          errorMessage: 'The outgoing commit history contains potential secrets. Inspect the findings before continuing.'
        });
        this.emit('run-updated');
        return;
      }

      const verification = await runVerificationSuite({
        project,
        plan: latestRun.plan!,
        worktreePath: intWorktree,
        settings,
        signal,
        approveCommand: async (command) => {
          const decision = await this.requestApproval({
            runId,
            taskId: null,
            provider: plannerProvider,
            externalRequestId: crypto.randomUUID(),
            kind: 'command',
            title: `Run verification command: ${command}`,
            details: { command, cwd: intWorktree }
          }, signal);
          return decision.approved === true;
        },
        onLog: (lvl, msg) => {
          appendRunEvent({ runId, level: lvl, category: 'verify', message: msg }).catch(
            () => undefined
          );
        }
      });
      signal.throwIfAborted();
      const verifiedHead = await runGit(['rev-parse', 'HEAD'], intWorktree, gitBin);
      if (verifiedHead.stdout.trim() !== integration.integrationCommit) {
        throw new Error('A verification command moved the integration branch. The changes need a fresh review.');
      }

      if (!verification.passed) {
        const failureText = [
          ...verification.commands
            .filter((c) => !c.passed)
            .map((c) => `${c.command}: ${c.stderr || c.stdout}`),
          ...verification.browserChecks
            .filter((b) => !b.passed)
            .map((b) => `${b.title}: ${b.error ?? b.pageErrors.join(';')}`)
        ].join('\n');
        const sig = computeErrorSignature(failureText);

        if (repairCycles >= settings.maxTaskAttempts || sig === lastVerifySignature) {
          await updateRun(runId, {
            verificationSummary: verification,
            secretScanSummary: secretScan,
            status: 'failed',
            errorMessage: `Combined verification failed and reached repair limit: ${failureText.slice(0, 600)}`,
            finishedAt: new Date().toISOString()
          });
          return;
        }

        repairCycles += 1;
        lastVerifySignature = sig;
        await appendRunEvent({
          runId,
          level: 'warn',
          category: 'repair',
          message: `Verification failed; scheduling scoped repair task #${repairCycles}.`
        });

        await this.enqueueRepairTask(runId, {
          key: `repair-verify-${repairCycles}`,
          title: `Repair verification failure #${repairCycles}`,
          description: `Fix the verification failures on the integrated codebase:\n${failureText.slice(0, 3500)}`,
          ownedFiles: ['*'],
          dependencies: orderedTasks.filter((t) => t.status === 'completed').map((t) => t.taskKey)
        });
        continue;
      }

      await updateRun(runId, {
        verificationSummary: { ...verification, reviewedCommit: integration.integrationCommit ?? undefined },
        secretScanSummary: secretScan,
        status: 'ready_for_review'
      });
      await appendRunEvent({
        runId,
        level: 'info',
        category: 'review',
        message: 'All tasks integrated, verified, and secret-scanned. Ready for user review.'
      });
      this.emit('run-updated');
      return;
    }
  }

  private async enqueueRepairTask(
    runId: string,
    spec: {
      key: string;
      title: string;
      description: string;
      ownedFiles: string[];
      dependencies: string[];
      conflict?: { base: string; branch: string };
    }
  ): Promise<void> {
    const settings = await getOrCreateAppSettings();
    await createTasksForRun(runId, [
      {
        taskKey: spec.key,
        title: spec.title,
        description: spec.description,
        kind: 'repair',
        status: 'pending',
        preferredProvider: null,
        assignedConnectionId: null,
        assignedLabel: null,
        sessionId: null,
        worktreePath: null,
        branchName: null,
        requiresEdit: true,
        ownedFiles: spec.ownedFiles,
        dependencies: spec.dependencies,
        apiContract: null,
        acceptanceChecks: ['Verification commands and browser checks pass after repair'],
        attemptCount: 0,
        maxAttempts: settings.maxTaskAttempts,
        lastErrorSignature: null,
        waitingReason: null,
        outputSummary: null,
        errorMessage: null,
        checkpoint: spec.conflict ? { conflict: spec.conflict } : null
      }
    ]);
    await updateRun(runId, { status: 'running' });
    this.emit('run-updated');
  }

  private async executeTaskDag(
    runId: string,
    project: ProjectRecord,
    attachments: ProjectAttachment[],
    gitBin: string,
    signal: AbortSignal,
    designState: {
      enabled: boolean;
      finished: boolean;
      result: Awaited<ReturnType<typeof prepareDesign>> | null;
      waitSignal: DesignWaitSignal | null;
      error: unknown;
      promise: Promise<void> | null;
    }
  ): Promise<void> {
    const inFlight = new Map<string, Promise<void>>();
    const inFlightConnections = new Map<string, string>();
    const plan = (await getRunById(runId))?.plan;
    const owner = defaultTeamOwner();

    while (!signal.aborted) {
      const settings = await getOrCreateAppSettings();
      const maxParallel = Math.max(1, Math.min(10, settings.maxParallelTasks));
      const recovered = await recoverExpiredWorkerLeases(owner).catch(() => []);
      for (const item of recovered) {
        await appendRunEvent({
          runId: item.runId,
          taskId: item.taskId,
          level: 'warn',
          category: 'recovery',
          message: `Expired worker lease for task "${item.taskKey}" was automatically reclaimed.`
        });
      }

      if (designState.error && inFlight.size === 0) {
        throw designState.error;
      }

      const tasks = await listTasksForRun(runId);
      const incomplete = tasks.filter(
        (t) => !['completed', 'dropped', 'cancelled', 'failed'].includes(t.status)
      );
      if (incomplete.length === 0 && inFlight.size === 0) {
        if (designState.promise && !designState.finished) {
          await designState.promise;
        }
        break;
      }
      if (tasks.some((t) => t.status === 'failed') && inFlight.size === 0) break;

      const byKey = new Map(tasks.map((t) => [t.taskKey, t]));
      const runningTasks = tasks.filter((t) => t.status === 'running');
      let awaitingDesignTask = false;

      for (const task of tasks) {
        if (inFlight.size >= maxParallel) break;
        if (!['pending', 'ready'].includes(task.status)) continue;

        const deps = task.dependencies.map((k) => byKey.get(k)).filter(Boolean) as TaskRecord[];
        const blockingDeps = deps.filter((d) => d.status !== 'completed');
        if (blockingDeps.length > 0) {
          await updateTask(task.id, {
            status: 'pending',
            waitingReason: `Waiting for dependencies: ${blockingDeps.map((d) => d.taskKey).join(', ')}`
          });
          continue;
        }

        if (task.requiresEdit) {
          const conflictingRunner = runningTasks.find((r) =>
            r.requiresEdit && hasOwnedFileOverlap(task.ownedFiles, r.ownedFiles)
          );
          if (conflictingRunner) {
            await updateTask(task.id, {
              status: 'ready',
              waitingReason: `Waiting for file ownership lock held by "${conflictingRunner.taskKey}"`
            });
            continue;
          }
        }

        const needsDesign = designState.enabled && taskNeedsDesign(task, tasks);
        if (needsDesign && !designState.result) {
          awaitingDesignTask = true;
          const waitMsg = designState.waitSignal
            ? designState.waitSignal.waitReason
            : 'Waiting for Google Stitch + OpenAI design comparison';
          await updateTask(task.id, {
            status: 'ready',
            waitingReason: waitMsg
          });
          continue;
        }

        const preferred = needsDesign || (!task.preferredProvider && project.acceptanceConfig.antigravityWorkers === 'managed_gemini')
          ? 'antigravity' : task.preferredProvider;
        const route = task.routing ?? plan?.tasks.find((t) => t.key === task.taskKey)?.routing;
        const conn = await this.providerManager.selectEligibleConnection(project, preferred, null, [...inFlightConnections.values()], route?.modelId);
        if (!conn) {
          await updateTask(task.id, {
            status: 'ready',
            waitingReason: needsDesign ? 'Waiting for an authorized Antigravity implementation connection' : 'Waiting for an authorized available worker connection'
          });
          continue;
        }

        const assignedLabel = `${conn.provider} · ${conn.displayLabel}`;
        const claim = await claimTaskWithLease({
          taskId: task.id,
          runId,
          connectionId: conn.id,
          assignedLabel,
          ownerMachine: owner,
          globalMaxParallel: maxParallel,
          leaseTtlMs: 120_000
        });
        if (!claim.claimed || !claim.leaseToken) {
          await updateTask(task.id, {
            status: 'ready',
            waitingReason: claim.reason ?? 'Waiting for next available worker lease slot'
          });
          continue;
        }

        const claimedTask = claim.task ?? { ...task, status: 'running' as const, assignedConnectionId: conn.id, assignedLabel };
        runningTasks.push(claimedTask);
        inFlightConnections.set(task.id, conn.id);
        this.emit('run-updated');

        const leaseHeartbeat = setInterval(() => {
          renewWorkerLease(task.id, claim.leaseToken!, 120_000).catch(() => undefined);
        }, 30_000);

        const promise = this.runSingleTaskAttempt({
          runId,
          project,
          task: claimedTask,
          connId: conn.id,
          design: needsDesign ? designState.result : null,
          attachments,
          gitBin,
          signal
        }).finally(async () => {
          clearInterval(leaseHeartbeat);
          await releaseWorkerLease(task.id, owner, claim.leaseToken).catch(() => undefined);
          inFlight.delete(task.id);
          inFlightConnections.delete(task.id);
          this.providerManager.emit('connections-updated');
          this.emit('run-updated');
        });
        inFlight.set(task.id, promise);
      }

      if (inFlight.size > 0) {
        try {
          const racers: Array<Promise<void>> = [...inFlight.values()];
          if (designState.promise && !designState.finished) {
            racers.push(designState.promise);
          }
          await Promise.race(racers);
        } catch (error) {
          await Promise.allSettled(inFlight.values());
          throw error;
        }
      } else if (awaitingDesignTask && designState.promise && !designState.finished) {
        await designState.promise;
      } else if (awaitingDesignTask && designState.waitSignal) {
        break;
      } else if (designState.error) {
        throw designState.error;
      } else {
        // Nothing launched and nothing running -> blocked by unavailable connection or unresolvable state
        const remaining = (await listTasksForRun(runId)).filter(
          (t) => !['completed', 'dropped', 'cancelled', 'failed'].includes(t.status)
        );
        if (remaining.length > 0) {
          throw new Error(
            remaining.map((r) => `${r.taskKey}: ${r.waitingReason ?? 'blocked'}`).join('; ')
          );
        }
        break;
      }
    }
    await Promise.allSettled(inFlight.values());
  }

  private async runSingleTaskAttempt(input: {
    runId: string;
    project: ProjectRecord;
    task: TaskRecord;
    connId: string;
    design: Awaited<ReturnType<typeof prepareDesign>> | null;
    attachments: ProjectAttachment[];
    gitBin: string;
    signal: AbortSignal;
  }): Promise<void> {
    const run = (await getRunById(input.runId))!;
    const tasks = await listTasksForRun(input.runId);
    const byKey = new Map(tasks.map((t) => [t.taskKey, t]));
    const attemptNumber = input.task.attemptCount + 1;

    const conn = await this.providerManager.selectEligibleConnection(
      input.project,
      null,
      input.connId
    );
    if (!conn) {
      await updateTask(input.task.id, {
        status: 'ready',
        waitingReason: 'Connection became unavailable before dispatch'
      });
      return;
    }

    const attempt = await createTaskAttempt({
      taskId: input.task.id,
      attemptNumber,
      connectionId: conn.id,
      sessionId: input.task.sessionId
    });
    await updateTask(input.task.id, { attemptCount: attemptNumber });

    let worktreePath = input.task.worktreePath;
    let branchName = input.task.branchName;
    const taskLog = this.streamRunEvents(input.runId, 'task-log', input.task.id);

    try {
      if (!worktreePath || !branchName) {
        branchName = `sudhi/${input.runId.slice(0, 8)}/${input.task.taskKey}`;
        worktreePath = buildWorktreePath(input.project.rootPath, input.runId, input.task.taskKey);

        // Start from baseCommit, then merge any completed editing dependency branches so dependent tasks see prior edits!
        const conflict = input.task.checkpoint?.conflict as { base: string; branch: string } | undefined;
        await createIsolatedWorktree(
          input.project.rootPath,
          conflict?.base ?? run.baseCommit!,
          branchName,
          worktreePath,
          input.gitBin
        );

        await updateTask(input.task.id, { worktreePath, branchName });
        if (conflict) {
          try {
            await runGit(
              ['merge', '--no-ff', '--no-commit', conflict.branch],
              worktreePath,
              input.gitBin
            );
          } catch (error) {
            const unmerged = await runGit(['diff', '--name-only', '--diff-filter=U'], worktreePath, input.gitBin);
            if (!unmerged.stdout.trim()) throw error;
          }
        } else {
          const depTasks = topologicalOrderTasks(
            input.task.dependencies.map((k) => byKey.get(k)).filter(Boolean) as TaskRecord[]
          );
          const resolved = depTasks.filter((dep) => dep.taskKey.startsWith('repair-conflict-')).at(-1);
          const orderedDeps = resolved ? [resolved, ...depTasks.filter((t) => t.id !== resolved.id)] : depTasks;
          for (const dep of orderedDeps) {
            if (!dep.requiresEdit || !dep.branchName || !dep.checkpoint?.committed) continue;
            await runGit(['merge', '--no-ff', dep.branchName, '-m', `Base dep ${dep.taskKey}`],
              worktreePath, input.gitBin);
          }
        }
      }

      let routing = input.task.routing ?? run.plan?.tasks.find(task => task.key === input.task.taskKey)?.routing;
      if (!routing && (conn.provider === 'antigravity' || (conn.provider === 'managed_api' && conn.authMode !== 'openai-api'))) {
        routing = await routeAdditionalTask(this.providerManager, conn, input.task, worktreePath, input.signal);
        await updateTask(input.task.id, { routing });
      }
      const taskPrompt = this.buildWorkerPrompt(run, input.task, input.attachments) +
        (input.design ? designHandoff(input.design) : '');
      await appendRunEvent({
        runId: input.runId,
        taskId: input.task.id,
        level: 'info',
        category: 'task',
        message: `Starting "${input.task.title}" with ${conn.provider} (attempt ${attemptNumber}${routing ? `, effort: ${routing.effort}` : ''}).`
      });
      const result = await this.providerManager.runTaskWithConnection(conn, {
        slotAlreadyReserved: true,
        worktreePath,
        prompt: taskPrompt,
        routing,
        images: input.design ? [input.design.candidate.screenshot] : undefined,
        requiresEdit: input.task.requiresEdit,
        ownedFiles: input.task.ownedFiles,
        readOnlyAttachments: input.attachments.map((a) => a.filePath),
        onLog: taskLog.write,
        onApprovalRequired: async (req) => {
          return this.requestApproval({
            runId: input.runId,
            taskId: input.task.id,
            provider: conn.provider,
            externalRequestId: req.externalRequestId,
            kind: req.kind,
            title: req.title,
            details: req.details
          }, input.signal);
        },
        onSteerReady: (steer) => {
          this.activeTaskSteerFns.set(input.task.id, { runId: input.runId, steer });
        },
        abortSignal: input.signal
      }).finally(taskLog.flush);
      this.activeTaskSteerFns.delete(input.task.id);
      input.signal.throwIfAborted();

      let committed = false;
      let commitSha: string | null = null;
      let changedFiles: string[] = [];

      if (input.task.requiresEdit) {
        const commitRes = await commitWorktreeChanges(
          worktreePath,
          `Sudhi AI [${input.task.taskKey}]: ${input.task.title}`,
          input.task.ownedFiles,
          true,
          input.gitBin
        );
        if (!commitRes.committed) {
          throw new Error(
            `Task "${input.task.taskKey}" requires file edits but produced no modified files. Worker summary: ${result.outputText.slice(0, 400)}`
          );
        }
        committed = commitRes.committed;
        commitSha = commitRes.commitSha;
        changedFiles = commitRes.changedFiles;
      }

      const acceptedModel = result.acceptedModel ?? routing?.modelId ?? conn.selectedModel ?? null;
      const acceptedEffort = result.acceptedEffort ?? routing?.effort ?? null;

      await finishTaskAttempt(attempt.id, 'completed');
      await updateTask(input.task.id, {
        status: 'completed',
        sessionId: result.sessionId,
        routing: routing ?? null,
        acceptedModel,
        acceptedEffort,
        outputSummary: result.outputText.slice(0, 8000),
        checkpoint: { committed, commitSha, changedFiles },
        finishedAt: new Date().toISOString()
      });
      await appendRunEvent({
        runId: input.runId,
        taskId: input.task.id,
        level: 'info',
        category: 'task',
        message: `Task "${input.task.title}" completed (${changedFiles.length} file(s) modified).`
      });
    } catch (err) {
      this.activeTaskSteerFns.delete(input.task.id);
      if (input.signal.aborted) {
        await finishTaskAttempt(attempt.id, 'cancelled', 'Aborted');
        return;
      }
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      const sig = computeErrorSignature(msg);
      await finishTaskAttempt(attempt.id, 'failed', msg);

      const repeatedSameFailure = input.task.lastErrorSignature === sig;
      const exhausted = attemptNumber >= input.task.maxAttempts;

      if (repeatedSameFailure || exhausted) {
        await updateTask(input.task.id, {
          status: 'failed',
          lastErrorSignature: sig,
          errorMessage: repeatedSameFailure
            ? `Stopped retries after repeated identical error: ${msg}`
            : msg,
          finishedAt: new Date().toISOString()
        });
      } else {
        await updateTask(input.task.id, {
          status: 'ready',
          lastErrorSignature: sig,
          waitingReason: `Retrying after error (attempt ${attemptNumber}/${input.task.maxAttempts}): ${msg}`
        });
      }

      await appendRunEvent({
        runId: input.runId,
        taskId: input.task.id,
        level: 'error',
        category: 'task',
        message: `Task "${input.task.title}" attempt ${attemptNumber} failed: ${msg}`
      });
    }
  }

  private buildWorkerPrompt(
    run: RunRecord,
    task: TaskRecord,
    attachments: ProjectAttachment[]
  ): string {
    const attachmentCtx = buildAttachmentContextForPrompt(attachments);
    return `You are executing one scoped task for Sudhi AI.

Overall User Prompt:
${run.prompt}

Assigned Task (${task.taskKey} · ${task.kind}):
Title: ${task.title}
Description: ${task.description}
Requires File Edits: ${task.requiresEdit ? 'YES' : 'NO (read-only)'}
Allowed Owned Files: ${JSON.stringify(task.ownedFiles)}
${task.apiContract ? `Shared API Contract:\n${JSON.stringify(task.apiContract, null, 2)}` : ''}
Acceptance Checks:
${task.acceptanceChecks.map((c) => `- ${c}`).join('\n')}

External Read-Only Attachments (DO NOT copy these files into the repository):
${attachmentCtx}

Constraints:
- Modify ONLY files inside your assigned owned paths (${JSON.stringify(task.ownedFiles)}).
- Leave your changes in the worktree for Sudhi AI to commit. Do not run git commit or git push.
- Never hardcode mock data, fake statuses, or silent fallbacks.
- Summarize the exact files changed and checks run at the end.`;
  }
}
