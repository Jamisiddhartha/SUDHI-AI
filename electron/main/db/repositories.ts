import crypto from 'node:crypto';
import os from 'node:os';
import type { PoolClient } from 'pg';
import type {
  AppSettings,
  ApprovalRequestRecord,
  AuditRecord,
  ProjectAcceptanceConfig,
  ProjectAttachment,
  ProjectInspection,
  ProjectRecord,
  ProviderConnection,
  ProviderType,
  RunEventRecord,
  RunPlan,
  RunRecord,
  RunStatus,
  SecretScanResult,
  TaskAttemptRecord,
  TaskRecord,
  TaskRouting,
  TaskStatus,
  TeamBoardSummary,
  VerificationResult
} from '../../shared/types';
import { hasOwnedFileOverlap } from '../git/git-service';
import { redactRecord, redactSecrets } from '../../shared/redactor';
import { getPool } from './pool';

function iso(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  return String(val ?? new Date().toISOString());
}

function optIso(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

export function defaultTeamOwner(): string {
  try {
    return `${os.userInfo().username}@${os.hostname()}`;
  } catch {
    return os.hostname() || 'local-user';
  }
}

export const INITIAL_COMMAND_DENYLIST: string[] = [
  'format ',
  'diskpart',
  'bcdedit',
  'reg delete',
  'shutdown',
  'rm -rf /',
  'Remove-Item -Recurse -Force C:\\'
];

export async function getOrCreateAppSettings(): Promise<AppSettings> {
  const pool = getPool();
  const machine = defaultTeamOwner();
  const settingsId = `machine:${machine}`;
  const res = await pool.query(
    "SELECT * FROM app_settings WHERE id = $1 OR (id = 'default' AND team_owner_name = $2) ORDER BY (id = $1) DESC LIMIT 1",
    [settingsId, machine]
  );
  if (res.rows.length > 0) {
    const r = res.rows[0];
    const saved = {
      antigravityCliPath: r.antigravity_cli_path ?? null,
      codexCliPath: r.codex_cli_path ?? null,
      browserExecutablePath: r.browser_executable_path ?? null,
      maxParallelTasks: Number(r.max_parallel_tasks),
      maxTaskAttempts: Number(r.max_task_attempts),
      teamOwnerName: r.team_owner_name,
      requireCommandApproval: Boolean(r.require_command_approval),
      commandDenylist: Array.isArray(r.command_denylist) ? r.command_denylist : []
    };
    if (r.id === 'default') {
      await pool.query(
        `INSERT INTO app_settings (
           id, antigravity_cli_path, codex_cli_path, browser_executable_path, max_parallel_tasks,
           max_task_attempts, team_owner_name, require_command_approval, command_denylist
         ) SELECT $1, antigravity_cli_path, codex_cli_path, browser_executable_path, max_parallel_tasks,
           max_task_attempts, team_owner_name, require_command_approval, command_denylist
         FROM app_settings WHERE id = 'default' AND team_owner_name = $2
         ON CONFLICT (id) DO NOTHING`,
        [settingsId, machine]
      );
    }
    return saved;
  }

  const initial: AppSettings = {
    antigravityCliPath: null,
    codexCliPath: null,
    browserExecutablePath: null,
    maxParallelTasks: 3,
    maxTaskAttempts: 3,
    teamOwnerName: machine,
    requireCommandApproval: true,
    commandDenylist: INITIAL_COMMAND_DENYLIST
  };

  await pool.query(
    `INSERT INTO app_settings (
       id, antigravity_cli_path, codex_cli_path, browser_executable_path,
       max_parallel_tasks, max_task_attempts, team_owner_name,
       require_command_approval, command_denylist
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
     ON CONFLICT (id) DO NOTHING`,
    [
      settingsId,
      initial.antigravityCliPath,
      initial.codexCliPath,
      initial.browserExecutablePath,
      initial.maxParallelTasks,
      initial.maxTaskAttempts,
      initial.teamOwnerName,
      initial.requireCommandApproval,
      JSON.stringify(initial.commandDenylist)
    ]
  );

  return initial;
}

export async function updateAppSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  const current = await getOrCreateAppSettings();
  const next: AppSettings = { ...current, ...patch };
  await getPool().query(
    `UPDATE app_settings SET
       antigravity_cli_path = $1,
       codex_cli_path = $2,
       browser_executable_path = $3,
       max_parallel_tasks = $4,
       max_task_attempts = $5,
       team_owner_name = $6,
       require_command_approval = $7,
       command_denylist = $8::jsonb,
       updated_at = NOW()
     WHERE id = $9`,
    [
      next.antigravityCliPath,
      next.codexCliPath,
      next.browserExecutablePath,
      next.maxParallelTasks,
      next.maxTaskAttempts,
      next.teamOwnerName,
      next.requireCommandApproval,
      JSON.stringify(next.commandDenylist),
      `machine:${defaultTeamOwner()}`
    ]
  );
  return next;
}

function mapProject(r: Record<string, unknown>): ProjectRecord {
  return {
    id: String(r.id),
    name: String(r.name),
    rootPath: String(r.root_path),
    defaultBranch: String(r.default_branch),
    allowedProviders: Array.isArray(r.allowed_providers)
      ? (r.allowed_providers as ProviderType[]).filter(provider => provider !== 'codex')
      : [],
    acceptanceConfig: (r.acceptance_config as ProjectAcceptanceConfig) ?? {},
    createdAt: iso(r.created_at),
    lastOpenedAt: iso(r.last_opened_at)
  };
}

export async function listProjects(): Promise<ProjectRecord[]> {
  const res = await getPool().query('SELECT * FROM projects ORDER BY last_opened_at DESC');
  return res.rows.map(mapProject);
}

export async function getProjectById(id: string): Promise<ProjectRecord | null> {
  const res = await getPool().query('SELECT * FROM projects WHERE id = $1', [id]);
  return res.rows[0] ? mapProject(res.rows[0]) : null;
}

export async function upsertProject(input: {
  name: string;
  rootPath: string;
  defaultBranch: string;
  allowedProviders?: ProviderType[];
}): Promise<ProjectRecord> {
  const pool = getPool();
  const existing = await pool.query('SELECT * FROM projects WHERE root_path = $1', [input.rootPath]);
  if (existing.rows[0]) {
    const res = await pool.query(
      `UPDATE projects SET name = $1, default_branch = $2, last_opened_at = NOW()
       WHERE id = $3 RETURNING *`,
      [input.name, input.defaultBranch, existing.rows[0].id]
    );
    return mapProject(res.rows[0]);
  }

  const id = crypto.randomUUID();
  const allowed = input.allowedProviders?.filter(provider => provider !== 'codex') ?? [];
  const res = await pool.query(
    `INSERT INTO projects (id, name, root_path, default_branch, allowed_providers)
     VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING *`,
    [id, input.name, input.rootPath, input.defaultBranch, JSON.stringify(allowed)]
  );
  return mapProject(res.rows[0]);
}

export async function updateProjectConfig(
  projectId: string,
  patch: {
    allowedProviders?: ProviderType[];
    acceptanceConfig?: ProjectAcceptanceConfig;
    defaultBranch?: string;
  }
): Promise<ProjectRecord> {
  const current = await getProjectById(projectId);
  if (!current) throw new Error(`Project ${projectId} not found.`);
  const allowed = patch.allowedProviders?.filter(provider => provider !== 'codex') ?? current.allowedProviders;
  const acceptance = patch.acceptanceConfig ?? current.acceptanceConfig;
  const branch = patch.defaultBranch ?? current.defaultBranch;

  const res = await getPool().query(
    `UPDATE projects SET allowed_providers = $1::jsonb, acceptance_config = $2::jsonb, default_branch = $3
     WHERE id = $4 RETURNING *`,
    [JSON.stringify(allowed), JSON.stringify(acceptance), branch, projectId]
  );
  return mapProject(res.rows[0]);
}

export async function listAttachments(projectId: string): Promise<ProjectAttachment[]> {
  const res = await getPool().query(
    'SELECT * FROM project_attachments WHERE project_id = $1 ORDER BY created_at DESC',
    [projectId]
  );
  return res.rows.map((r) => ({
    id: String(r.id),
    projectId: String(r.project_id),
    filePath: String(r.file_path),
    label: String(r.label),
    mediaType: String(r.media_type),
    readOnly: true,
    byteSize: Number(r.byte_size),
    createdAt: iso(r.created_at)
  }));
}

export async function addAttachment(input: {
  projectId: string;
  filePath: string;
  label: string;
  mediaType: string;
  byteSize: number;
}): Promise<ProjectAttachment> {
  const id = crypto.randomUUID();
  const res = await getPool().query(
    `INSERT INTO project_attachments (id, project_id, file_path, label, media_type, read_only, byte_size)
     VALUES ($1,$2,$3,$4,$5,TRUE,$6)
     ON CONFLICT (project_id, file_path) DO UPDATE SET
       label = EXCLUDED.label,
       media_type = EXCLUDED.media_type,
       byte_size = EXCLUDED.byte_size
     RETURNING *`,
    [id, input.projectId, input.filePath, input.label, input.mediaType, input.byteSize]
  );
  const r = res.rows[0];
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    filePath: String(r.file_path),
    label: String(r.label),
    mediaType: String(r.media_type),
    readOnly: true,
    byteSize: Number(r.byte_size),
    createdAt: iso(r.created_at)
  };
}

export async function removeAttachment(id: string): Promise<void> {
  await getPool().query('DELETE FROM project_attachments WHERE id = $1', [id]);
}

function mapConnection(r: Record<string, unknown>): ProviderConnection {
  return {
    id: String(r.id),
    provider: r.provider as ProviderType,
    authMode: r.auth_mode as ProviderConnection['authMode'],
    accountIdentity: r.account_identity ? String(r.account_identity) : null,
    displayLabel: String(r.display_label),
    ownerMachine: String(r.owner_machine),
    planTier: r.plan_tier ? String(r.plan_tier) : null,
    status: r.status as ProviderConnection['status'],
    activeSessions: Number(r.active_sessions ?? 0),
    maxConcurrency: Math.max(1, Math.min(10, Number(r.max_concurrency ?? 1))),
    quota: (r.quota_json as ProviderConnection['quota']) ?? null,
    rateLimitResetAt: optIso(r.rate_limit_reset_at),
    permittedProjectIds: Array.isArray(r.permitted_project_ids)
      ? (r.permitted_project_ids as string[])
      : null,
    spendingLimitUsd: r.spending_limit_usd !== null && r.spending_limit_usd !== undefined
      ? Number(r.spending_limit_usd)
      : null,
    spentUsd: Number(r.spent_usd ?? 0),
    binaryPath: r.binary_path ? String(r.binary_path) : null,
    availableModels: Array.isArray(r.available_models)
      ? (r.available_models as ProviderConnection['availableModels'])
      : [],
    selectedModel: r.selected_model ? String(r.selected_model) : null,
    lastCheckedAt: optIso(r.last_checked_at),
    lastError: r.last_error ? String(r.last_error) : null
  };
}

export async function listConnections(): Promise<ProviderConnection[]> {
  const res = await getPool().query(
    'SELECT * FROM provider_connections ORDER BY provider ASC, created_at ASC'
  );
  return res.rows.map(mapConnection);
}

export async function getConnectionById(id: string): Promise<ProviderConnection | null> {
  const res = await getPool().query('SELECT * FROM provider_connections WHERE id = $1', [id]);
  return res.rows[0] ? mapConnection(res.rows[0]) : null;
}

export async function upsertConnection(conn: ProviderConnection, client?: PoolClient): Promise<ProviderConnection> {
  const maxConc =
    conn.maxConcurrency !== undefined
      ? Math.max(1, Math.min(10, Math.round(conn.maxConcurrency)))
      : null;
  const res = await (client ?? getPool()).query(
    `INSERT INTO provider_connections (
       id, provider, auth_mode, account_identity, display_label, owner_machine,
       plan_tier, status, active_sessions, max_concurrency, quota_json, rate_limit_reset_at,
       permitted_project_ids, spending_limit_usd, spent_usd, binary_path,
       available_models, selected_model, last_checked_at, last_error, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($20, 1),$10::jsonb,$11,$12::jsonb,$13,$14,$15,$16::jsonb,$17,$18,$19,NOW())
     ON CONFLICT (id) DO UPDATE SET
       auth_mode = EXCLUDED.auth_mode,
       account_identity = EXCLUDED.account_identity,
       display_label = EXCLUDED.display_label,
       owner_machine = EXCLUDED.owner_machine,
       plan_tier = EXCLUDED.plan_tier,
       status = EXCLUDED.status,
       max_concurrency = COALESCE($20, provider_connections.max_concurrency),
       quota_json = EXCLUDED.quota_json,
       rate_limit_reset_at = EXCLUDED.rate_limit_reset_at,
       permitted_project_ids = EXCLUDED.permitted_project_ids,
       spending_limit_usd = EXCLUDED.spending_limit_usd,
       binary_path = EXCLUDED.binary_path,
       available_models = EXCLUDED.available_models,
       selected_model = EXCLUDED.selected_model,
       last_checked_at = EXCLUDED.last_checked_at,
       last_error = EXCLUDED.last_error,
       updated_at = NOW()
     RETURNING *`,
    [
      conn.id,
      conn.provider,
      conn.authMode,
      conn.accountIdentity,
      conn.displayLabel,
      conn.ownerMachine,
      conn.planTier,
      conn.status,
      conn.activeSessions,
      conn.quota ? JSON.stringify(conn.quota) : null,
      conn.rateLimitResetAt,
      conn.permittedProjectIds ? JSON.stringify(conn.permittedProjectIds) : null,
      conn.spendingLimitUsd,
      conn.spentUsd,
      conn.binaryPath,
      JSON.stringify(conn.availableModels),
      conn.selectedModel,
      conn.lastCheckedAt,
      conn.lastError ? redactSecrets(conn.lastError) : null,
      maxConc
    ]
  );
  return mapConnection(res.rows[0]);
}

export async function deleteConnection(id: string): Promise<void> {
  await getPool().query('DELETE FROM provider_connections WHERE id = $1', [id]);
}

export async function saveConnectionSecret(connectionId: string, encryptedPayload: string, client?: PoolClient): Promise<void> {
  await (client ?? getPool()).query(
    `INSERT INTO provider_secrets (connection_id, encrypted_payload, updated_at)
     VALUES ($1,$2,NOW())
     ON CONFLICT (connection_id) DO UPDATE SET encrypted_payload = EXCLUDED.encrypted_payload, updated_at = NOW()`,
    [connectionId, encryptedPayload]
  );
}

export async function storeManagedConnection(conn: ProviderConnection, encryptedPayload: string): Promise<ProviderConnection> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const saved = await upsertConnection(conn, client);
    await saveConnectionSecret(saved.id, encryptedPayload, client);
    await client.query('COMMIT');
    return saved;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function reserveWorkerSlot(connectionId: string, owner: string, limit: number): Promise<boolean> {
  const cappedLimit = Math.max(1, Math.min(10, limit));
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(547321,hashtext($1))', [owner]);
    const current = await client.query('SELECT status, max_concurrency, active_sessions FROM provider_connections WHERE id=$1 AND owner_machine=$2 FOR UPDATE', [connectionId,owner]);
    if (current.rows[0]?.status !== 'connected') throw new Error('The selected worker is no longer connected.');
    const result = await client.query(`UPDATE provider_connections SET active_sessions=active_sessions+1 WHERE id=$1
      AND active_sessions < LEAST(10, COALESCE(max_concurrency, 1))
      AND (SELECT COALESCE(SUM(active_sessions),0) FROM provider_connections WHERE owner_machine=$2)<$3`, [connectionId,owner,cappedLimit]);
    await client.query('COMMIT');
    return result.rowCount === 1;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

export async function changeConnectionSessions(id: string, change: 1 | -1): Promise<void> {
  await getPool().query(
    'UPDATE provider_connections SET active_sessions = GREATEST(0, active_sessions + $2) WHERE id = $1',
    [id, change]
  );
}

export async function resetConnectionSessions(ownerMachine: string): Promise<void> {
  await getPool().query(
    'UPDATE provider_connections SET active_sessions = 0 WHERE owner_machine = $1',
    [ownerMachine]
  );
}

export async function loadConnectionSecret(connectionId: string): Promise<string | null> {
  const res = await getPool().query(
    'SELECT encrypted_payload FROM provider_secrets WHERE connection_id = $1',
    [connectionId]
  );
  return res.rows[0]?.encrypted_payload ?? null;
}

export function computeTeamBoardSummary(connections: ProviderConnection[]): TeamBoardSummary[] {
  const providers: ProviderType[] = ['antigravity', 'codex', 'managed_api'];
  return providers.map((provider) => {
    const group = connections.filter((c) => c.provider === provider);
    const verifiedIdentities = new Set(
      group
        .filter((c) => c.status === 'connected' || c.status === 'rate_limited')
        .map((c) => c.accountIdentity)
        .filter(Boolean)
    );
    const workingSessions = group.reduce((acc, c) => acc + Math.max(0, c.activeSessions), 0);
    const readyConnections = group.filter(
      (c) => c.status === 'connected' && c.activeSessions === 0
    ).length;
    const needsAttention = group.filter((c) =>
      ['needs_auth', 'rate_limited', 'error', 'cli_missing'].includes(c.status)
    ).length;

    return {
      provider,
      distinctAccounts: verifiedIdentities.size,
      totalConnections: group.length,
      workingSessions,
      readyConnections,
      needsAttention
    };
  });
}

function mapRun(r: Record<string, unknown>): RunRecord {
  return {
    ownerMachine: r.owner_machine ? String(r.owner_machine) : null,
    id: String(r.id),
    projectId: String(r.project_id),
    prompt: String(r.prompt),
    plannerConnectionId: r.planner_connection_id ? String(r.planner_connection_id) : null,
    status: r.status as RunStatus,
    baseCommit: r.base_commit ? String(r.base_commit) : null,
    baseBranch: r.base_branch ? String(r.base_branch) : null,
    integrationBranch: r.integration_branch ? String(r.integration_branch) : null,
    integrationWorktreePath: r.integration_worktree_path ? String(r.integration_worktree_path) : null,
    combinedDiff:
      r.combined_diff !== null && r.combined_diff !== undefined ? String(r.combined_diff) : null,
    inspection: (r.inspection_json as ProjectInspection) ?? null,
    plan: (r.plan_json as RunPlan) ?? null,
    verificationSummary: (r.verification_json as VerificationResult) ?? null,
    secretScanSummary: (r.secret_scan_json as SecretScanResult) ?? null,
    errorMessage: r.error_message ? String(r.error_message) : null,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    finishedAt: optIso(r.finished_at)
  };
}

export async function createRun(input: {
  projectId: string;
  prompt: string;
  plannerConnectionId: string | null;
}): Promise<RunRecord> {
  const id = crypto.randomUUID();
  const res = await getPool().query(
    `INSERT INTO runs (id, project_id, prompt, planner_connection_id, status, owner_machine)
     VALUES ($1,$2,$3,$4,'inspecting',$5) RETURNING *`,
    [id, input.projectId, input.prompt, input.plannerConnectionId, defaultTeamOwner()]
  );
  return mapRun(res.rows[0]);
}

export async function getRunById(id: string): Promise<RunRecord | null> {
  const res = await getPool().query('SELECT * FROM runs WHERE id = $1', [id]);
  return res.rows[0] ? mapRun(res.rows[0]) : null;
}

export async function listRunsByProject(projectId: string): Promise<RunRecord[]> {
  const res = await getPool().query(
    'SELECT * FROM runs WHERE project_id = $1 ORDER BY created_at DESC LIMIT 30',
    [projectId]
  );
  return res.rows.map(mapRun);
}

export async function listIncompleteRuns(): Promise<RunRecord[]> {
  const res = await getPool().query(
    `SELECT * FROM runs WHERE status IN ('inspecting','planning','running','waiting','integrating','verifying')
     AND owner_machine = $1 ORDER BY created_at ASC`,
    [defaultTeamOwner()]
  );
  return res.rows.map(mapRun);
}

export async function updateRun(
  runId: string,
  patch: Partial<{
    prompt: string;
    status: RunStatus;
    plannerConnectionId: string | null;
    baseCommit: string | null;
    baseBranch: string | null;
    integrationBranch: string | null;
    integrationWorktreePath: string | null;
    combinedDiff: string | null;
    inspection: ProjectInspection | null;
    plan: RunPlan | null;
    verificationSummary: VerificationResult | null;
    secretScanSummary: SecretScanResult | null;
    errorMessage: string | null;
    finishedAt: string | null;
  }>
): Promise<RunRecord> {
  const cur = await getRunById(runId);
  if (!cur) throw new Error(`Run ${runId} not found.`);
  const res = await getPool().query(
    `UPDATE runs SET
       prompt = $1,
       status = $2,
       planner_connection_id = $3,
       base_commit = $4,
       base_branch = $5,
       integration_branch = $6,
       integration_worktree_path = $7,
       combined_diff = $8,
       inspection_json = $9::jsonb,
       plan_json = $10::jsonb,
       verification_json = $11::jsonb,
       secret_scan_json = $12::jsonb,
       error_message = $13,
       finished_at = $14,
       updated_at = NOW()
     WHERE id = $15 RETURNING *`,
    [
      patch.prompt ?? cur.prompt,
      patch.status ?? cur.status,
      patch.plannerConnectionId !== undefined ? patch.plannerConnectionId : cur.plannerConnectionId,
      patch.baseCommit !== undefined ? patch.baseCommit : cur.baseCommit,
      patch.baseBranch !== undefined ? patch.baseBranch : cur.baseBranch,
      patch.integrationBranch !== undefined ? patch.integrationBranch : cur.integrationBranch,
      patch.integrationWorktreePath !== undefined
        ? patch.integrationWorktreePath
        : cur.integrationWorktreePath,
      patch.combinedDiff !== undefined ? patch.combinedDiff : cur.combinedDiff,
      JSON.stringify(patch.inspection !== undefined ? patch.inspection : cur.inspection),
      JSON.stringify(patch.plan !== undefined ? patch.plan : cur.plan),
      JSON.stringify(
        patch.verificationSummary !== undefined
          ? patch.verificationSummary
          : cur.verificationSummary
      ),
      JSON.stringify(
        patch.secretScanSummary !== undefined ? patch.secretScanSummary : cur.secretScanSummary
      ),
      patch.errorMessage !== undefined
        ? patch.errorMessage
          ? redactSecrets(patch.errorMessage)
          : null
        : cur.errorMessage,
      patch.finishedAt !== undefined ? patch.finishedAt : cur.finishedAt,
      runId
    ]
  );
  return mapRun(res.rows[0]);
}

function mapTask(r: Record<string, unknown>): TaskRecord {
  return {
    id: String(r.id),
    runId: String(r.run_id),
    taskKey: String(r.task_key),
    title: String(r.title),
    description: String(r.description),
    kind: r.kind as TaskRecord['kind'],
    status: r.status as TaskStatus,
    preferredProvider: (r.preferred_provider as ProviderType | null) ?? null,
    assignedConnectionId: r.assigned_connection_id ? String(r.assigned_connection_id) : null,
    assignedLabel: r.assigned_label ? String(r.assigned_label) : null,
    sessionId: r.session_id ? String(r.session_id) : null,
    worktreePath: r.worktree_path ? String(r.worktree_path) : null,
    branchName: r.branch_name ? String(r.branch_name) : null,
    requiresEdit: Boolean(r.requires_edit),
    ownedFiles: Array.isArray(r.owned_files) ? (r.owned_files as string[]) : [],
    dependencies: Array.isArray(r.dependencies) ? (r.dependencies as string[]) : [],
    apiContract: (r.api_contract as TaskRecord['apiContract']) ?? null,
    acceptanceChecks: Array.isArray(r.acceptance_checks) ? (r.acceptance_checks as string[]) : [],
    routing: (r.routing_json as TaskRouting | null) ?? null,
    acceptedModel: r.accepted_model ? String(r.accepted_model) : null,
    acceptedEffort: r.accepted_effort ? String(r.accepted_effort) : null,
    attemptCount: Number(r.attempt_count ?? 0),
    maxAttempts: Number(r.max_attempts ?? 3),
    lastErrorSignature: r.last_error_signature ? String(r.last_error_signature) : null,
    waitingReason: r.waiting_reason ? String(r.waiting_reason) : null,
    outputSummary: r.output_summary ? String(r.output_summary) : null,
    errorMessage: r.error_message ? String(r.error_message) : null,
    checkpoint: (r.checkpoint_json as Record<string, unknown> | null) ?? null,
    startedAt: optIso(r.started_at),
    finishedAt: optIso(r.finished_at)
  };
}

export async function createTasksForRun(
  runId: string,
  tasks: Array<Omit<TaskRecord, 'id' | 'runId' | 'startedAt' | 'finishedAt'>>
): Promise<TaskRecord[]> {
  const created: TaskRecord[] = [];
  for (const t of tasks) {
    const id = crypto.randomUUID();
    const res = await getPool().query(
      `INSERT INTO tasks (
         id, run_id, task_key, title, description, kind, status, preferred_provider,
         assigned_connection_id, assigned_label, session_id, worktree_path, branch_name,
         requires_edit, owned_files, dependencies, api_contract, acceptance_checks,
         routing_json, accepted_model, accepted_effort,
         attempt_count, max_attempts, last_error_signature, waiting_reason,
         output_summary, error_message, checkpoint_json
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,$17::jsonb,$18::jsonb,$19::jsonb,$20,$21,$22,$23,$24,$25,$26,$27,$28::jsonb
       ) RETURNING *`,
      [
        id,
        runId,
        t.taskKey,
        t.title,
        t.description,
        t.kind,
        t.status,
        t.preferredProvider,
        t.assignedConnectionId,
        t.assignedLabel,
        t.sessionId,
        t.worktreePath,
        t.branchName,
        t.requiresEdit,
        JSON.stringify(t.ownedFiles),
        JSON.stringify(t.dependencies),
        t.apiContract ? JSON.stringify(t.apiContract) : null,
        JSON.stringify(t.acceptanceChecks),
        t.routing ? JSON.stringify(t.routing) : null,
        t.acceptedModel ?? null,
        t.acceptedEffort ?? null,
        t.attemptCount,
        t.maxAttempts,
        t.lastErrorSignature,
        t.waitingReason,
        t.outputSummary,
        t.errorMessage,
        t.checkpoint ? JSON.stringify(t.checkpoint) : null
      ]
    );
    created.push(mapTask(res.rows[0]));
  }
  return created;
}

export async function listTasksForRun(runId: string): Promise<TaskRecord[]> {
  const res = await getPool().query(
    'SELECT * FROM tasks WHERE run_id = $1 ORDER BY started_at ASC NULLS LAST, task_key ASC',
    [runId]
  );
  return res.rows.map(mapTask);
}

export async function updateTask(
  taskId: string,
  patch: Partial<Omit<TaskRecord, 'id' | 'runId' | 'taskKey'>>
): Promise<TaskRecord> {
  const existing = await getPool().query('SELECT * FROM tasks WHERE id = $1', [taskId]);
  if (!existing.rows[0]) throw new Error(`Task ${taskId} not found.`);
  const cur = mapTask(existing.rows[0]);

  const res = await getPool().query(
    `UPDATE tasks SET
       title = $1,
       description = $2,
       kind = $3,
       status = $4,
       preferred_provider = $5,
       assigned_connection_id = $6,
       assigned_label = $7,
       session_id = $8,
       worktree_path = $9,
       branch_name = $10,
       requires_edit = $11,
       owned_files = $12::jsonb,
       dependencies = $13::jsonb,
       api_contract = $14::jsonb,
       acceptance_checks = $15::jsonb,
       routing_json = $16::jsonb,
       accepted_model = $17,
       accepted_effort = $18,
       attempt_count = $19,
       max_attempts = $20,
       last_error_signature = $21,
       waiting_reason = $22,
       output_summary = $23,
       error_message = $24,
       checkpoint_json = $25::jsonb,
       started_at = $26,
       finished_at = $27
     WHERE id = $28 RETURNING *`,
    [
      patch.title ?? cur.title,
      patch.description ?? cur.description,
      patch.kind ?? cur.kind,
      patch.status ?? cur.status,
      patch.preferredProvider !== undefined ? patch.preferredProvider : cur.preferredProvider,
      patch.assignedConnectionId !== undefined
        ? patch.assignedConnectionId
        : cur.assignedConnectionId,
      patch.assignedLabel !== undefined ? patch.assignedLabel : cur.assignedLabel,
      patch.sessionId !== undefined ? patch.sessionId : cur.sessionId,
      patch.worktreePath !== undefined ? patch.worktreePath : cur.worktreePath,
      patch.branchName !== undefined ? patch.branchName : cur.branchName,
      patch.requiresEdit !== undefined ? patch.requiresEdit : cur.requiresEdit,
      JSON.stringify(patch.ownedFiles ?? cur.ownedFiles),
      JSON.stringify(patch.dependencies ?? cur.dependencies),
      JSON.stringify(patch.apiContract !== undefined ? patch.apiContract : cur.apiContract),
      JSON.stringify(patch.acceptanceChecks ?? cur.acceptanceChecks),
      JSON.stringify(patch.routing !== undefined ? patch.routing : cur.routing ?? null),
      patch.acceptedModel !== undefined ? patch.acceptedModel : cur.acceptedModel ?? null,
      patch.acceptedEffort !== undefined ? patch.acceptedEffort : cur.acceptedEffort ?? null,
      patch.attemptCount !== undefined ? patch.attemptCount : cur.attemptCount,
      patch.maxAttempts !== undefined ? patch.maxAttempts : cur.maxAttempts,
      patch.lastErrorSignature !== undefined ? patch.lastErrorSignature : cur.lastErrorSignature,
      patch.waitingReason !== undefined ? patch.waitingReason : cur.waitingReason,
      patch.outputSummary !== undefined
        ? patch.outputSummary
          ? redactSecrets(patch.outputSummary)
          : null
        : cur.outputSummary,
      patch.errorMessage !== undefined
        ? patch.errorMessage
          ? redactSecrets(patch.errorMessage)
          : null
        : cur.errorMessage,
      JSON.stringify(patch.checkpoint !== undefined ? patch.checkpoint : cur.checkpoint),
      patch.startedAt !== undefined ? patch.startedAt : cur.startedAt,
      patch.finishedAt !== undefined ? patch.finishedAt : cur.finishedAt,
      taskId
    ]
  );
  return mapTask(res.rows[0]);
}

export async function createTaskAttempt(input: {
  taskId: string;
  attemptNumber: number;
  connectionId: string | null;
  sessionId: string | null;
}): Promise<TaskAttemptRecord> {
  const id = crypto.randomUUID();
  const res = await getPool().query(
    `INSERT INTO task_attempts (id, task_id, attempt_number, connection_id, session_id, status)
     VALUES ($1,$2,$3,$4,$5,'running') RETURNING *`,
    [id, input.taskId, input.attemptNumber, input.connectionId, input.sessionId]
  );
  const r = res.rows[0];
  return {
    id: String(r.id),
    taskId: String(r.task_id),
    attemptNumber: Number(r.attempt_number),
    connectionId: r.connection_id ? String(r.connection_id) : null,
    sessionId: r.session_id ? String(r.session_id) : null,
    status: r.status,
    errorMessage: null,
    startedAt: iso(r.started_at),
    finishedAt: null
  };
}

export async function finishTaskAttempt(
  attemptId: string,
  status: 'completed' | 'failed' | 'cancelled',
  errorMessage?: string | null
): Promise<void> {
  await getPool().query(
    `UPDATE task_attempts SET status = $1, error_message = $2, finished_at = NOW() WHERE id = $3`,
    [status, errorMessage ? redactSecrets(errorMessage) : null, attemptId]
  );
}

export async function appendRunEvent(input: {
  runId: string;
  taskId?: string | null;
  level: 'info' | 'warn' | 'error';
  category: string;
  message: string;
  metadata?: Record<string, unknown> | null;
}): Promise<RunEventRecord> {
  const id = crypto.randomUUID();
  const safeMessage = redactSecrets(input.message);
  const safeMeta = redactRecord(input.metadata ?? null);
  const res = await getPool().query(
    `INSERT INTO run_events (id, run_id, task_id, level, category, message, metadata_json)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) RETURNING *`,
    [id, input.runId, input.taskId ?? null, input.level, input.category, safeMessage, safeMeta ? JSON.stringify(safeMeta) : null]
  );
  const r = res.rows[0];
  return {
    id: String(r.id),
    runId: String(r.run_id),
    taskId: r.task_id ? String(r.task_id) : null,
    level: r.level,
    category: String(r.category),
    message: String(r.message),
    metadata: (r.metadata_json as Record<string, unknown> | null) ?? null,
    createdAt: iso(r.created_at)
  };
}

export async function listRunEvents(runId: string): Promise<RunEventRecord[]> {
  const res = await getPool().query(
    'SELECT * FROM (SELECT * FROM run_events WHERE run_id = $1 ORDER BY created_at DESC, id DESC LIMIT 400) recent ORDER BY created_at ASC, id ASC',
    [runId]
  );
  return res.rows.map((r) => ({
    id: String(r.id),
    runId: String(r.run_id),
    taskId: r.task_id ? String(r.task_id) : null,
    level: r.level,
    category: String(r.category),
    message: String(r.message),
    metadata: (r.metadata_json as Record<string, unknown> | null) ?? null,
    createdAt: iso(r.created_at)
  }));
}

export async function createApprovalRequest(input: {
  runId: string;
  taskId: string | null;
  provider: ProviderType;
  externalRequestId: string;
  kind: ApprovalRequestRecord['kind'];
  title: string;
  details: Record<string, unknown>;
}): Promise<ApprovalRequestRecord> {
  const id = crypto.randomUUID();
  const safeTitle = redactSecrets(input.title);
  const safeDetails = redactRecord(input.details) ?? {};
  const res = await getPool().query(
    `INSERT INTO approval_requests (id, run_id, task_id, provider, external_request_id, kind, title, details_json, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'pending') RETURNING *`,
    [
      id,
      input.runId,
      input.taskId,
      input.provider,
      input.externalRequestId,
      input.kind,
      safeTitle,
      JSON.stringify(safeDetails)
    ]
  );
  const r = res.rows[0];
  return {
    id: String(r.id),
    runId: String(r.run_id),
    taskId: r.task_id ? String(r.task_id) : null,
    provider: r.provider,
    externalRequestId: String(r.external_request_id),
    kind: r.kind,
    title: String(r.title),
    details: (r.details_json as Record<string, unknown>) ?? {},
    status: r.status,
    decision: null,
    createdAt: iso(r.created_at),
    resolvedAt: null
  };
}

export async function listApprovalsForRun(runId: string): Promise<ApprovalRequestRecord[]> {
  const res = await getPool().query(
    'SELECT * FROM approval_requests WHERE run_id = $1 ORDER BY created_at DESC',
    [runId]
  );
  return res.rows.map((r) => ({
    id: String(r.id),
    runId: String(r.run_id),
    taskId: r.task_id ? String(r.task_id) : null,
    provider: r.provider,
    externalRequestId: String(r.external_request_id),
    kind: r.kind,
    title: String(r.title),
    details: (r.details_json as Record<string, unknown>) ?? {},
    status: r.status,
    decision: (r.decision_json as Record<string, unknown> | null) ?? null,
    createdAt: iso(r.created_at),
    resolvedAt: optIso(r.resolved_at)
  }));
}

export async function resolveApprovalRequest(
  approvalId: string,
  status: 'approved' | 'denied' | 'cancelled',
  decision: Record<string, unknown>
): Promise<void> {
  await getPool().query(
    `UPDATE approval_requests SET status = $1, decision_json = $2::jsonb, resolved_at = NOW()
     WHERE id = $3 AND status = 'pending'`,
    [status, JSON.stringify(decision), approvalId]
  );
}

export async function cancelPendingApprovalsForRun(runId: string): Promise<void> {
  await getPool().query(
    `UPDATE approval_requests SET status = 'cancelled', decision_json = '{"cancelled":"startup_recovery"}'::jsonb, resolved_at = NOW()
     WHERE run_id = $1 AND status = 'pending'`,
    [runId]
  );
}

export async function createAuditRecord(input: {
  projectId: string;
  runId: string;
  commitSha: string;
  acceptedBy: string;
  diffScan: SecretScanResult;
  verificationEvidence: VerificationResult | null;
}): Promise<AuditRecord> {
  const id = crypto.randomUUID();
  const res = await getPool().query(
    `INSERT INTO audit_records (id, project_id, run_id, commit_sha, accepted_by, diff_scan_json, verification_evidence_json)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb) RETURNING *`,
    [
      id,
      input.projectId,
      input.runId,
      input.commitSha,
      input.acceptedBy,
      JSON.stringify(input.diffScan),
      input.verificationEvidence ? JSON.stringify(input.verificationEvidence) : null
    ]
  );
  const r = res.rows[0];
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    runId: String(r.run_id),
    commitSha: String(r.commit_sha),
    acceptedBy: String(r.accepted_by),
    diffScan: r.diff_scan_json as SecretScanResult,
    verificationEvidence: (r.verification_evidence_json as VerificationResult | null) ?? null,
    acceptedAt: iso(r.accepted_at),
    pushedRemote: r.pushed_remote ? String(r.pushed_remote) : null,
    pushedAt: optIso(r.pushed_at)
  };
}

export async function markAuditPushed(runId: string, remote: string): Promise<void> {
  await getPool().query(
    `UPDATE audit_records SET pushed_remote = $1, pushed_at = NOW() WHERE run_id = $2`,
    [remote, runId]
  );
}

export async function listAuditsForProject(projectId: string, runId?: string): Promise<AuditRecord[]> {
  const res = await getPool().query(
    'SELECT * FROM audit_records WHERE project_id = $1 AND ($2::text IS NULL OR run_id = $2) ORDER BY accepted_at DESC LIMIT 20',
    [projectId, runId ?? null]
  );
  return res.rows.map((r) => ({
    id: String(r.id),
    projectId: String(r.project_id),
    runId: String(r.run_id),
    commitSha: String(r.commit_sha),
    acceptedBy: String(r.accepted_by),
    diffScan: r.diff_scan_json as SecretScanResult,
    verificationEvidence: (r.verification_evidence_json as VerificationResult | null) ?? null,
    acceptedAt: iso(r.accepted_at),
    pushedRemote: r.pushed_remote ? String(r.pushed_remote) : null,
    pushedAt: optIso(r.pushed_at)
  }));
}

export async function claimTaskWithLease(input: {
  taskId: string;
  runId: string;
  connectionId: string;
  assignedLabel: string;
  ownerMachine: string;
  globalMaxParallel: number;
  leaseTtlMs?: number;
}): Promise<{ claimed: boolean; leaseToken: string | null; reason?: string; task?: TaskRecord }> {
  const cappedLimit = Math.max(1, Math.min(10, Math.round(input.globalMaxParallel)));
  const leaseTtlMs = Math.max(5000, input.leaseTtlMs ?? 120_000);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(547321, hashtext($1))', [input.ownerMachine]);

    // Clean any expired lease on this exact task before attempting claim
    const expiredExisting = await client.query(
      'DELETE FROM worker_leases WHERE task_id = $1 AND expires_at <= NOW() RETURNING connection_id',
      [input.taskId]
    );
    if (expiredExisting.rowCount && expiredExisting.rows[0]?.connection_id) {
      await client.query(
        'UPDATE provider_connections SET active_sessions = GREATEST(0, active_sessions - 1) WHERE id = $1',
        [expiredExisting.rows[0].connection_id]
      );
    }

    const activeLease = await client.query(
      'SELECT lease_token FROM worker_leases WHERE task_id = $1 AND expires_at > NOW()',
      [input.taskId]
    );
    if ((activeLease.rowCount ?? 0) > 0) {
      await client.query('COMMIT');
      return { claimed: false, leaseToken: null, reason: 'Task is already leased by another worker' };
    }

    const taskRes = await client.query('SELECT * FROM tasks WHERE id = $1 AND run_id = $2 FOR UPDATE', [
      input.taskId,
      input.runId
    ]);
    if (!taskRes.rows[0]) {
      await client.query('COMMIT');
      return { claimed: false, leaseToken: null, reason: 'Task not found' };
    }
    const target = mapTask(taskRes.rows[0]);
    if (!['pending', 'ready', 'paused'].includes(target.status)) {
      await client.query('COMMIT');
      return { claimed: false, leaseToken: null, reason: `Task status is "${target.status}"` };
    }

    const runTasksRes = await client.query('SELECT * FROM tasks WHERE run_id = $1', [input.runId]);
    const runTasks = runTasksRes.rows.map(mapTask);
    const byKey = new Map(runTasks.map((t) => [t.taskKey, t]));
    const blockingDeps = target.dependencies
      .map((k) => byKey.get(k))
      .filter((d): d is TaskRecord => Boolean(d && d.status !== 'completed'));
    if (blockingDeps.length > 0) {
      await client.query('COMMIT');
      return {
        claimed: false,
        leaseToken: null,
        reason: `Waiting for dependencies: ${blockingDeps.map((d) => d.taskKey).join(', ')}`
      };
    }

    if (target.requiresEdit) {
      const conflict = runTasks.find(
        (other) =>
          other.id !== target.id &&
          other.status === 'running' &&
          other.requiresEdit &&
          hasOwnedFileOverlap(target.ownedFiles, other.ownedFiles)
      );
      if (conflict) {
        await client.query('COMMIT');
        return {
          claimed: false,
          leaseToken: null,
          reason: `Waiting for file ownership lock held by "${conflict.taskKey}"`
        };
      }
    }

    const connRes = await client.query(
      'SELECT status, active_sessions, max_concurrency FROM provider_connections WHERE id = $1 AND owner_machine = $2 FOR UPDATE',
      [input.connectionId, input.ownerMachine]
    );
    const connRow = connRes.rows[0];
    if (!connRow || connRow.status !== 'connected') {
      await client.query('COMMIT');
      return { claimed: false, leaseToken: null, reason: 'Selected worker connection is not available' };
    }

    const slotRes = await client.query(
      `UPDATE provider_connections
       SET active_sessions = active_sessions + 1
       WHERE id = $1
         AND active_sessions < LEAST(10, COALESCE(max_concurrency, 1))
         AND (SELECT COALESCE(SUM(active_sessions), 0) FROM provider_connections WHERE owner_machine = $2) < $3
       RETURNING active_sessions`,
      [input.connectionId, input.ownerMachine, cappedLimit]
    );
    if (slotRes.rowCount !== 1) {
      await client.query('COMMIT');
      return { claimed: false, leaseToken: null, reason: 'Worker capacity limit reached; waiting for next slot' };
    }

    const leaseToken = crypto.randomUUID();
    await client.query(
      `INSERT INTO worker_leases (task_id, run_id, connection_id, owner_machine, lease_token, expires_at)
       VALUES ($1,$2,$3,$4,$5,NOW() + make_interval(secs => $6))`,
      [input.taskId, input.runId, input.connectionId, input.ownerMachine, leaseToken, leaseTtlMs / 1000]
    );

    const updated = await client.query(
      `UPDATE tasks
       SET status = 'running',
           assigned_connection_id = $2,
           assigned_label = $3,
           waiting_reason = NULL,
           started_at = COALESCE(started_at, NOW())
       WHERE id = $1
       RETURNING *`,
      [input.taskId, input.connectionId, input.assignedLabel]
    );

    await client.query('COMMIT');
    return { claimed: true, leaseToken, task: mapTask(updated.rows[0]) };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function renewWorkerLease(
  taskId: string,
  leaseToken: string,
  leaseTtlMs = 120_000
): Promise<boolean> {
  const res = await getPool().query(
    `UPDATE worker_leases
     SET expires_at = NOW() + make_interval(secs => $3),
         updated_at = NOW()
     WHERE task_id = $1 AND lease_token = $2`,
    [taskId, leaseToken, Math.max(5, leaseTtlMs / 1000)]
  );
  return res.rowCount === 1;
}

export async function releaseWorkerLease(
  taskId: string,
  ownerMachine: string,
  leaseToken?: string | null
): Promise<boolean> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(547321, hashtext($1))', [ownerMachine]);
    const deleted = await client.query<{ connection_id: string }>(
      `DELETE FROM worker_leases
       WHERE task_id = $1 AND ($2::text IS NULL OR lease_token = $2)
       RETURNING connection_id`,
      [taskId, leaseToken ?? null]
    );
    if ((deleted.rowCount ?? 0) > 0) {
      for (const row of deleted.rows) {
        await client.query(
          'UPDATE provider_connections SET active_sessions = GREATEST(0, active_sessions - 1) WHERE id = $1',
          [row.connection_id]
        );
      }
      await client.query('COMMIT');
      return true;
    }
    await client.query('COMMIT');
    return false;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function recoverExpiredWorkerLeases(
  ownerMachine?: string
): Promise<Array<{ runId: string; taskId: string; taskKey: string; connectionId: string }>> {
  const owner = ownerMachine ?? defaultTeamOwner();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(547321, hashtext($1))', [owner]);
    const expired = await client.query<{ task_id: string; run_id: string; connection_id: string }>(
      `DELETE FROM worker_leases
       WHERE expires_at <= NOW() AND owner_machine = $1
       RETURNING task_id, run_id, connection_id`,
      [owner]
    );
    const recovered: Array<{ runId: string; taskId: string; taskKey: string; connectionId: string }> = [];
    for (const row of expired.rows) {
      await client.query(
        'UPDATE provider_connections SET active_sessions = GREATEST(0, active_sessions - 1) WHERE id = $1',
        [row.connection_id]
      );
      const tRes = await client.query<{ task_key: string }>(
        `UPDATE tasks
         SET status = CASE WHEN status = 'running' THEN 'ready' ELSE status END,
             waiting_reason = CASE WHEN status = 'running' THEN 'Worker lease expired; queued for automatic retry' ELSE waiting_reason END
         WHERE id = $1
         RETURNING task_key`,
        [row.task_id]
      );
      recovered.push({
        runId: row.run_id,
        taskId: row.task_id,
        taskKey: tRes.rows[0]?.task_key ?? row.task_id,
        connectionId: row.connection_id
      });
    }
    await client.query('COMMIT');
    return recovered;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
