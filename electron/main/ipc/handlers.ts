import fs from 'node:fs';
import path from 'node:path';
import { dialog, ipcMain, type BrowserWindow } from 'electron';
import type {
  AppSettings,
  AuthMode,
  ProjectAcceptanceConfig,
  ProjectInspection,
  ProjectReadiness,
  ProjectReadinessIssue,
  ProjectRecord,
  ProviderConnection,
  ProviderType,
  WorkspaceSnapshot
} from '../../shared/types';
import { redactSecrets, scanUnifiedDiffForSecrets } from '../../shared/redactor';
import { isRepositoryWorker } from '../../shared/provider-roles';
import { loadDesktopDatabase, saveDesktopDatabase } from '../config/desktop-database';
import { runMigrations } from '../db/migrate';
import { checkDatabaseHealth, connectDatabasePool } from '../db/pool';
import {
  addAttachment,
  computeTeamBoardSummary,
  createAuditRecord,
  defaultTeamOwner,
  getConnectionById,
  getOrCreateAppSettings,
  getProjectById,
  getRunById,
  listApprovalsForRun,
  listAttachments,
  listAuditsForProject,
  listConnections,
  listProjects,
  listRunEvents,
  listRunsByProject,
  listTasksForRun,
  markAuditPushed,
  removeAttachment,
  updateAppSettings,
  updateProjectConfig,
  updateRun,
  upsertConnection,
  upsertProject
} from '../db/repositories';
import type { RunEngine } from '../engine/scheduler';
import { inspectProjectWorkspace } from '../engine/inspector';
import {
  acceptIntegrationBranch,
  initializeGitRepository,
  inspectGitRepository,
  pushProjectBranch,
  removeWorktreeAndBranch
} from '../git/git-service';
import { hasStitchKey, setStitchKey } from '../providers/stitch';
import {
  cancelPendingStitchLogin,
  connectStitchWithOAuth,
  deleteStitchAccount,
  getStitchAccountById,
  getStitchOAuthAppInfo,
  listStitchAccounts,
  saveStitchApiKeyAccount,
  saveStitchOAuthAppConfig
} from '../providers/stitch-oauth';
import { chooseDesign, getDesignReview } from '../db/designs';
import type { Designer } from '../../shared/design';
import { discoverBinaries } from '../providers/discovery';
import type { ProviderManager } from '../providers/manager';
import { assertAttachmentOutsideOrReadOnly } from '../security/policy';
import type { TeamBoardServer } from '../team/team-server';

function inferMediaType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.html' || ext === '.htm') return 'text/html';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.md') return 'text/markdown';
  if (ext === '.json') return 'application/json';
  return 'text/plain';
}

function computeProjectReadiness(
  project: ProjectRecord,
  inspection: ProjectInspection | null,
  connections: ProviderConnection[]
): ProjectReadiness {
  const issues: ProjectReadinessIssue[] = [];
  if (!inspection?.isGitRepo) {
    issues.push({
      code: 'not_git_repo',
      severity: 'blocker',
      title: 'Selected folder is not a Git repository',
      detail:
        'Sudhi AI isolates parallel workers in temporary Git worktrees. Initialize Git here or pick a folder that already has .git.',
      fixAction: 'init_git',
      fixLabel: 'Initialize Git & Initial Commit'
    });
  } else if (!inspection.baseCommit) {
    issues.push({
      code: 'no_initial_commit',
      severity: 'blocker',
      title: 'Git repository has no initial commit',
      detail:
        'At least one commit on the branch is required before creating isolated worker worktrees.',
      fixAction: 'commit_initial',
      fixLabel: 'Create Initial Commit'
    });
  }

  const eligibleWorkers = connections.filter(
    (c) =>
      c.status === 'connected' &&
      c.ownerMachine === defaultTeamOwner() &&
      isRepositoryWorker(project, c) &&
      (c.permittedProjectIds === null || c.permittedProjectIds.includes(project.id)) &&
      (c.provider !== 'managed_api' || c.spendingLimitUsd === null || c.spentUsd < c.spendingLimitUsd)
  );
  if (!project.allowedProviders.some(p => p === 'antigravity' || p === 'managed_api')) {
    issues.push({
      code: 'no_authorized_worker',
      severity: 'blocker',
      title: 'No providers enabled for this project',
      detail: 'Authorize Antigravity to plan and implement repository changes in Project Settings.',
      fixAction: 'open_project_settings',
      fixLabel: 'Authorize Providers'
    });
  } else if (eligibleWorkers.length === 0) {
    issues.push({
      code: 'no_authorized_worker',
      severity: 'blocker',
      title: 'No authorized worker connected',
      detail:
        'Connect an Antigravity worker matching this project’s implementation settings.',
      fixAction: 'open_workers',
      fixLabel: 'Configure Workers'
    });
  }

  if (inspection?.isGitRepo && inspection.dirtyFiles.length > 0) {
    issues.push({
      code: 'dirty_working_tree',
      severity: 'warning',
      title: `${inspection.dirtyFiles.length} uncommitted local edit(s) present`,
      detail: 'Sudhi AI preserves local edits and works from temporary worktrees on HEAD.'
    });
  }

  return {
    canStart: !issues.some((i) => i.severity === 'blocker'),
    issues
  };
}

export interface IpcRuntimeState {
  activeProjectId: string | null;
  activeRunId: string | null;
  envDir: string;
}

export function registerIpcHandlers(deps: {
  getWindow: () => BrowserWindow | null;
  providerManager: ProviderManager;
  runEngine: RunEngine;
  teamServer: TeamBoardServer;
  state: IpcRuntimeState;
}): void {
  const assertMainFrame = (event: Electron.IpcMainInvokeEvent) => {
    const window = deps.getWindow();
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
      throw new Error('This operation is available only in the Sudhi desktop window.');
    }
  };
  const handle = (channel: string, listener: Parameters<typeof ipcMain.handle>[1]) =>
    ipcMain.handle(channel, (event, ...args) => { assertMainFrame(event); return listener(event, ...args); });
  handle('sudhi:stitch-status', async event => {
    return hasStitchKey();
  });
  handle('sudhi:stitch-key', async (event, key: string | null) => {
    await setStitchKey(key);
    if (key !== null) {
      await deps.runEngine.resumeRunsWaitingForStitchKey();
    }
    broadcast();
  });
  handle(
    'sudhi:stitch-oauth-app',
    async (_evt, input: { clientId: string; clientSecret?: string | null }) => {
      await saveStitchOAuthAppConfig(input);
      broadcast();
      return buildSnapshot();
    }
  );
  handle(
    'sudhi:stitch-connect-oauth',
    async (
      _evt,
      input: {
        accountId?: string;
        gcpProjectId?: string;
        displayLabel?: string;
        loginHint?: string | null;
      }
    ) => {
      const account = await connectStitchWithOAuth(input);
      await deps.runEngine.resumeRunsWaitingForStitchAccount(account.id);
      broadcast();
      return { snapshot: await buildSnapshot(), account };
    }
  );
  handle('sudhi:stitch-cancel-oauth', async () => {
    cancelPendingStitchLogin();
    return buildSnapshot();
  });
  handle(
    'sudhi:stitch-connect-apikey',
    async (
      _evt,
      input: {
        id?: string;
        displayLabel: string;
        apiKey: string;
        gcpProjectId?: string | null;
      }
    ) => {
      const account = await saveStitchApiKeyAccount(input);
      await deps.runEngine.resumeRunsWaitingForStitchAccount(account.id);
      broadcast();
      return { snapshot: await buildSnapshot(), account };
    }
  );
  handle('sudhi:stitch-remove-account', async (_evt, accountId: string) => {
    const existing = await getStitchAccountById(accountId);
    if (!existing) return buildSnapshot();
    const allProjects = await listProjects();
    for (const proj of allProjects) {
      if (proj.acceptanceConfig.stitchAccountId === accountId) {
        await updateProjectConfig(proj.id, {
          acceptanceConfig: { ...proj.acceptanceConfig, stitchAccountId: null }
        });
      }
    }
    await deleteStitchAccount(accountId);
    broadcast();
    return buildSnapshot();
  });
  handle('sudhi:design-review', async (event, runId: string) => {
    const run = await getRunById(runId);
    if (!run || run.projectId !== deps.state.activeProjectId) throw new Error('Select the project to review its designs.');
    return getDesignReview(runId);
  });
  handle('sudhi:choose-design', async (_event, runId: string, winner: Designer) => {
    if (!deps.state.activeProjectId) throw new Error('Select the project to choose its design.');
    return chooseDesign(runId, deps.state.activeProjectId, defaultTeamOwner(), winner);
  });
  const buildSnapshot = async (): Promise<WorkspaceSnapshot> => {
    const envCfg = await loadDesktopDatabase(deps.state.envDir);
    const dbStatus = await checkDatabaseHealth(envCfg.configured);

    if (!dbStatus.connected) {
      const emptySettings: AppSettings = {
        antigravityCliPath: null,
        codexCliPath: null,
        browserExecutablePath: null,
        maxParallelTasks: 3,
        maxTaskAttempts: 3,
        teamOwnerName: 'local',
        requireCommandApproval: true,
        commandDenylist: []
      };
      return {
        database: dbStatus,
        settings: emptySettings,
        discovered: await discoverBinaries(emptySettings),
        teamServer: deps.teamServer.getStatus(),
        projects: [],
        activeProject: null,
        attachments: [],
        inspection: null,
        readiness: null,
        connections: [],
        teamSummary: [],
        runs: [],
        activeRun: null,
        tasks: [],
        approvals: [],
        events: [],
        audits: []
      };
    }

    const settings = await getOrCreateAppSettings();
    const discovered = await discoverBinaries(settings);
    const projects = await listProjects();
    const activeProject =
      (deps.state.activeProjectId
        ? projects.find((p) => p.id === deps.state.activeProjectId)
        : null) ??
      projects[0] ??
      null;
    if (activeProject) deps.state.activeProjectId = activeProject.id;

    const connections = await listConnections();
    const stitchAccounts = await listStitchAccounts().catch(() => []);
    const stitchOAuthApp = await getStitchOAuthAppInfo().catch(() => null);
    const teamSummary = computeTeamBoardSummary(connections);

    if (!activeProject) {
      return {
        database: dbStatus,
        settings,
        discovered,
        teamServer: deps.teamServer.getStatus(),
        projects,
        activeProject: null,
        attachments: [],
        inspection: null,
        readiness: null,
        connections,
        stitchAccounts,
        stitchOAuthApp,
        teamSummary,
        runs: [],
        activeRun: null,
        tasks: [],
        approvals: [],
        events: [],
        audits: []
      };
    }

    const [attachments, inspection, runs, audits] = await Promise.all([
      listAttachments(activeProject.id),
      inspectProjectWorkspace(activeProject.rootPath, discovered.git ?? 'git').catch(() => null),
      listRunsByProject(activeProject.id),
      listAuditsForProject(activeProject.id)
    ]);

    const activeRun =
      (deps.state.activeRunId ? runs.find((r) => r.id === deps.state.activeRunId) : null) ??
      runs[0] ??
      null;
    if (activeRun) deps.state.activeRunId = activeRun.id;

    const [tasks, approvals, events] = activeRun
      ? await Promise.all([
          listTasksForRun(activeRun.id),
          listApprovalsForRun(activeRun.id),
          listRunEvents(activeRun.id)
        ])
      : [[], [], []];

    const readiness = computeProjectReadiness(activeProject, inspection, connections);

    return {
      localMachine: defaultTeamOwner(),
      database: dbStatus,
      settings,
      discovered,
      teamServer: deps.teamServer.getStatus(),
      projects,
      activeProject,
      attachments,
      inspection,
      readiness,
      connections,
      stitchAccounts,
      stitchOAuthApp,
      teamSummary,
      runs,
      activeRun,
      tasks,
      approvals,
      events,
      audits
    };
  };

  const broadcast = () => {
    const win = deps.getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('sudhi:state-changed');
    }
  };

  deps.providerManager.on('connections-updated', broadcast);
  deps.runEngine.on('run-updated', broadcast);
  deps.runEngine.on('approval-resolved', broadcast);

  handle('sudhi:get-snapshot', () => buildSnapshot());

  handle('sudhi:configure-database', async (_evt, databaseUrl: string) => {
    const pool = await connectDatabasePool(databaseUrl);
    await runMigrations(pool);
    await saveDesktopDatabase(databaseUrl, deps.state.envDir);
    await deps.providerManager.resetStaleSessionCounts();
    await deps.runEngine.recoverOnStartup();
    broadcast();
    return buildSnapshot();
  });

  handle('sudhi:update-settings', async (_evt, patch: Partial<AppSettings>) => {
    await updateAppSettings(patch);
    broadcast();
    return buildSnapshot();
  });

  handle('sudhi:pick-folder', async () => {
    const win = deps.getWindow();
    const res = await dialog.showOpenDialog(win ?? undefined!, {
      properties: ['openDirectory']
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0]!;
  });

  handle('sudhi:pick-file', async (_evt, filters?: Array<{ name: string; extensions: string[] }>) => {
    const win = deps.getWindow();
    const res = await dialog.showOpenDialog(win ?? undefined!, {
      properties: ['openFile'],
      filters
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0]!;
  });

  handle(
    'sudhi:init-git-repo',
    async (
      _evt,
      input: { projectId: string; initRepo?: boolean; createInitialCommit?: boolean }
    ) => {
      const project = await getProjectById(input.projectId);
      if (!project) throw new Error('Project not found.');
      const settings = await getOrCreateAppSettings();
      const binaries = await discoverBinaries(settings);
      const gitBin = binaries.git ?? 'git';
      const status = await initializeGitRepository(project.rootPath, {
        initRepo: input.initRepo ?? true,
        createInitialCommit: input.createInitialCommit ?? true,
        authorName: settings.teamOwnerName,
        gitBin
      });
      if (status.branch && status.branch !== project.defaultBranch) {
        await updateProjectConfig(project.id, { defaultBranch: status.branch });
      }
      broadcast();
      return buildSnapshot();
    }
  );

  handle('sudhi:open-project', async (_evt, rootPath: string) => {
    if (!fs.existsSync(rootPath) || !fs.statSync(rootPath).isDirectory()) {
      throw new Error(`Directory does not exist: "${rootPath}"`);
    }
    const settings = await getOrCreateAppSettings();
    const binaries = await discoverBinaries(settings);
    const gitInfo = await inspectGitRepository(rootPath, binaries.git ?? 'git');
    const project = await upsertProject({
      name: path.basename(rootPath),
      rootPath,
      defaultBranch: gitInfo.branch ?? 'main'
    });
    deps.state.activeProjectId = project.id;
    deps.state.activeRunId = null;
    broadcast();
    return buildSnapshot();
  });

  handle('sudhi:select-project', async (_evt, projectId: string) => {
    deps.state.activeProjectId = projectId;
    deps.state.activeRunId = null;
    broadcast();
    return buildSnapshot();
  });

  handle(
    'sudhi:update-project-config',
    async (
      _evt,
      input: {
        projectId: string;
        allowedProviders?: ProviderType[];
        acceptanceConfig?: ProjectAcceptanceConfig;
        defaultBranch?: string;
      }
    ) => {
      await updateProjectConfig(input.projectId, input);
      broadcast();
      return buildSnapshot();
    }
  );

  handle(
    'sudhi:attach-file',
    async (_evt, input: { projectId: string; filePath: string }) => {
      const project = await getProjectById(input.projectId);
      if (!project) throw new Error('Project not found.');
      if (!fs.existsSync(input.filePath) || !fs.statSync(input.filePath).isFile()) {
        throw new Error(`Attachment file does not exist: "${input.filePath}"`);
      }
      const check = assertAttachmentOutsideOrReadOnly(input.filePath, project.rootPath);
      const stat = fs.statSync(check.resolvedAttachment);
      await addAttachment({
        projectId: project.id,
        filePath: check.resolvedAttachment,
        label: path.basename(check.resolvedAttachment),
        mediaType: inferMediaType(check.resolvedAttachment),
        byteSize: stat.size
      });
      broadcast();
      return buildSnapshot();
    }
  );

  handle('sudhi:remove-attachment', async (_evt, attachmentId: string) => {
    await removeAttachment(attachmentId);
    broadcast();
    return buildSnapshot();
  });

  handle('sudhi:read-attachment-preview', async (_evt, filePath: string) => {
    const projectId = deps.state.activeProjectId;
    if (!projectId || typeof filePath !== 'string') throw new Error('Select an attached design first.');
    const attached = (await listAttachments(projectId)).find(file => file.filePath === filePath);
    if (!attached) throw new Error('This file is not attached to the selected project.');
    const canonical = fs.realpathSync(attached.filePath);
    if (path.relative(canonical, attached.filePath) !== '' || !fs.statSync(canonical).isFile() ||
        fs.statSync(canonical).size > 16 * 1024 * 1024) throw new Error('This attachment cannot be previewed.');
    const mediaType = inferMediaType(filePath);
    if (mediaType.startsWith('image/')) {
      const b64 = fs.readFileSync(filePath).toString('base64');
      return { mediaType, dataUrl: `data:${mediaType};base64,${b64}`, text: null };
    }
    const text = fs.readFileSync(filePath, 'utf8');
    return { mediaType, dataUrl: null, text };
  });

  handle('sudhi:refresh-connections', async () => {
    await deps.providerManager.refreshAllConnections();
    return buildSnapshot();
  });

  handle(
    'sudhi:connect-antigravity',
    async (
      _evt,
      input: {
        connectionId?: string;
        authMode: Extract<
          AuthMode,
          'oauth-personal' | 'oauth-business' | 'gemini-api-key' | 'agent-platform'
        >;
        displayLabel?: string;
        triggerInteractiveLogin: boolean;
      }
    ) => {
      const conn = await deps.providerManager.connectAntigravity(input);
      return { snapshot: await buildSnapshot(), connection: conn };
    }
  );

  handle(
    'sudhi:connect-codex',
    async (
      _evt,
      input: {
        connectionId?: string;
        authMode: Extract<AuthMode, 'chatgpt' | 'chatgptDeviceCode' | 'apiKey'>;
        apiKey?: string;
        displayLabel?: string;
        triggerInteractiveLogin: boolean;
      }
    ) => {
      const res = await deps.providerManager.connectCodex(input);
      return { snapshot: await buildSnapshot(), ...res };
    }
  );

  handle(
    'sudhi:connect-managed',
    async (
      _evt,
      input: {
        id?: string;
        authMode: Extract<AuthMode, 'openai-api' | 'gemini-api' | 'google-adc'>;
        displayLabel: string;
        apiKey?: string;
        gcpProjectId?: string;
        spendingLimitUsd: number;
        maxConcurrency?: number;
        permittedProjectIds: string[];
        selectedModel?: string | null;
      }
    ) => {
      const conn = await deps.providerManager.connectManagedCapacity(input);
      return { snapshot: await buildSnapshot(), connection: conn };
    }
  );

  handle(
    'sudhi:update-connection-meta',
    async (
      _evt,
      input: {
        connectionId: string;
        selectedModel?: string | null;
        maxConcurrency?: number;
        permittedProjectIds?: string[] | null;
        spendingLimitUsd?: number | null;
      }
    ) => {
      const conn = await getConnectionById(input.connectionId);
      if (!conn) throw new Error('Connection not found.');
      await upsertConnection({
        ...conn,
        selectedModel:
          input.selectedModel !== undefined ? input.selectedModel : conn.selectedModel,
        maxConcurrency:
          input.maxConcurrency !== undefined
            ? Math.max(1, Math.min(10, Math.round(input.maxConcurrency)))
            : conn.maxConcurrency,
        permittedProjectIds:
          input.permittedProjectIds !== undefined
            ? input.permittedProjectIds
            : conn.permittedProjectIds,
        spendingLimitUsd:
          input.spendingLimitUsd !== undefined ? input.spendingLimitUsd : conn.spendingLimitUsd
      });
      broadcast();
      return buildSnapshot();
    }
  );

  handle('sudhi:cancel-login', async (_evt, connectionId: string) => {
    await deps.providerManager.cancelPendingLogin(connectionId);
    return buildSnapshot();
  });

  handle('sudhi:signout-connection', async (_evt, connectionId: string) => {
    await deps.providerManager.signOutConnection(connectionId);
    return buildSnapshot();
  });

  handle(
    'sudhi:start-run',
    async (
      _evt,
      input: { projectId: string; prompt: string; plannerConnectionId: string | null }
    ) => {
      const run = await deps.runEngine.startNewRun(input);
      deps.state.activeRunId = run.id;
      broadcast();
      return buildSnapshot();
    }
  );

  handle('sudhi:select-run', async (_evt, runId: string) => {
    deps.state.activeRunId = runId;
    broadcast();
    return buildSnapshot();
  });

  handle('sudhi:pause-run', async (_evt, runId: string) => {
    await deps.runEngine.pauseRun(runId);
    return buildSnapshot();
  });

  handle('sudhi:resume-run', async (_evt, runId: string) => {
    await deps.runEngine.resumeRun(runId);
    return buildSnapshot();
  });

  handle('sudhi:cancel-run', async (_evt, runId: string) => {
    await deps.runEngine.cancelRun(runId);
    return buildSnapshot();
  });

  handle('sudhi:retry-task', async (_evt, input: { runId: string; taskId: string }) => {
    await deps.runEngine.retryTask(input.runId, input.taskId);
    broadcast();
    return buildSnapshot();
  });

  handle(
    'sudhi:steer-run',
    async (_evt, input: { runId: string; message: string }) => {
      await deps.runEngine.steerRun(input.runId, input.message);
      return buildSnapshot();
    }
  );

  handle(
    'sudhi:start-team-server',
    async (_evt, input?: { port?: number; host?: string }) => {
      await deps.teamServer.start(input);
      broadcast();
      return buildSnapshot();
    }
  );

  handle('sudhi:stop-team-server', async () => {
    await deps.teamServer.stop();
    broadcast();
    return buildSnapshot();
  });

  handle(
    'sudhi:resolve-approval',
    async (
      _evt,
      input: { approvalId: string; approved: boolean; payload?: Record<string, unknown> }
    ) => {
      await deps.runEngine.resolveApproval(input.approvalId, input.approved, input.payload);
      return buildSnapshot();
    }
  );

  handle('sudhi:accept-run', async (_evt, runId: string) => {
    const run = await getRunById(runId);
    if (!run || run.status !== 'ready_for_review' || !run.integrationBranch || !run.baseCommit ||
        !run.verificationSummary?.passed || !run.verificationSummary.reviewedCommit) {
      throw new Error('Run has no integrated branch ready to accept.');
    }
    if (run.ownerMachine !== defaultTeamOwner()) throw new Error('Accept changes on the machine that ran the task.');
    const project = await getProjectById(run.projectId);
    if (!project) throw new Error('Project not found.');
    const settings = await getOrCreateAppSettings();
    const binaries = await discoverBinaries(settings);
    const gitBin = binaries.git ?? 'git';

    const diffScan = run.secretScanSummary ?? scanUnifiedDiffForSecrets(run.combinedDiff ?? '');
    if (!diffScan.clean) {
      throw new Error(
        `Outgoing diff contains ${diffScan.findings.length} flagged secret(s). Clean them before accepting.`
      );
    }

    const accepted = await acceptIntegrationBranch({
      repoPath: project.rootPath,
      baseCommit: run.baseCommit,
      integrationBranch: run.integrationBranch,
      targetBranch: run.baseBranch ?? project.defaultBranch,
      reviewedCommit: run.verificationSummary.reviewedCommit,
      gitBin
    });

    await createAuditRecord({
      projectId: project.id,
      runId: run.id,
      commitSha: accepted.commitSha,
      acceptedBy: settings.teamOwnerName,
      diffScan,
      verificationEvidence: run.verificationSummary
    });

    const tasks = await listTasksForRun(run.id);
    for (const t of tasks) {
      await removeWorktreeAndBranch(project.rootPath, t.worktreePath, t.branchName, gitBin);
    }
    await removeWorktreeAndBranch(
      project.rootPath,
      run.integrationWorktreePath,
      run.integrationBranch,
      gitBin
    );

    await updateRun(run.id, {
      status: 'accepted',
      finishedAt: new Date().toISOString()
    });
    broadcast();
    return buildSnapshot();
  });

  handle(
    'sudhi:push-run',
    async (_evt, input: { runId: string; remote?: string }) => {
      const run = await getRunById(input.runId);
      if (!run || run.status !== 'accepted') {
        throw new Error('Accept the reviewed changes locally before pushing to a remote.');
      }
      if (run.ownerMachine !== defaultTeamOwner()) throw new Error('Push from the machine that accepted the run.');
      const project = await getProjectById(run.projectId);
      if (!project) throw new Error('Project not found.');
      const settings = await getOrCreateAppSettings();
      const binaries = await discoverBinaries(settings);
      const gitBin = binaries.git ?? 'git';

      const inspection = await inspectGitRepository(project.rootPath, gitBin);
      const remote = input.remote || inspection.remotes[0];
      if (!remote || !inspection.remotes.includes(remote)) {
        throw new Error('Select a configured Git remote.');
      }
      const audit = (await listAuditsForProject(project.id, run.id))[0];
      if (!audit) throw new Error('The accepted run has no audited commit.');
      const branch = run.baseBranch ?? project.defaultBranch;
      try {
        const res = await pushProjectBranch(project.rootPath, remote, branch, gitBin, audit.commitSha);
        await markAuditPushed(run.id, remote);
        broadcast();
        return { snapshot: await buildSnapshot(), pushOutput: res.output };
      } catch (err) {
        throw new Error(redactSecrets(err instanceof Error ? err.message : String(err)));
      }
    }
  );
}
