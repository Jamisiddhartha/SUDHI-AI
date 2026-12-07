import { z } from 'zod';

export type ProviderType = 'antigravity' | 'codex' | 'managed_api';

export type AuthMode =
  | 'oauth-personal'
  | 'oauth-business'
  | 'gemini-api-key'
  | 'agent-platform'
  | 'chatgpt'
  | 'chatgptDeviceCode'
  | 'apiKey'
  | 'openai-api'
  | 'gemini-api'
  | 'google-adc';

export type ConnectionStatus =
  | 'connected'
  | 'needs_auth'
  | 'connecting'
  | 'rate_limited'
  | 'error'
  | 'cli_missing'
  | 'disabled';

export interface ProviderModelInfo {
  id: string;
  displayName: string;
  isDefault?: boolean;
}

export interface QuotaBucket {
  id: string;
  label: string;
  remainingPercent: number | null;
  usedPercent: number | null;
  resetAt: string | null;
}

export interface QuotaSnapshot {
  ordinaryUsageAllowed: boolean | null;
  buckets: QuotaBucket[];
  fetchedAt: string;
}

export interface ProviderConnection {
  id: string;
  provider: ProviderType;
  authMode: AuthMode;
  accountIdentity: string | null;
  displayLabel: string;
  ownerMachine: string;
  planTier: string | null;
  status: ConnectionStatus;
  activeSessions: number;
  maxConcurrency?: number;
  quota: QuotaSnapshot | null;
  rateLimitResetAt: string | null;
  permittedProjectIds: string[] | null;
  spendingLimitUsd: number | null;
  spentUsd: number;
  binaryPath: string | null;
  availableModels: ProviderModelInfo[];
  selectedModel: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
}

export interface ProjectReadinessIssue {
  code: 'not_git_repo' | 'no_initial_commit' | 'no_authorized_worker' | 'dirty_working_tree';
  severity: 'blocker' | 'warning';
  title: string;
  detail: string;
  fixAction?: 'init_git' | 'commit_initial' | 'open_workers' | 'open_project_settings';
  fixLabel?: string;
}

export interface ProjectReadiness {
  canStart: boolean;
  issues: ProjectReadinessIssue[];
}

import type { DesignFallbackPolicy } from './design';

export type StitchAuthMode = 'oauth_pkce' | 'api_key';

export interface StitchAccountRecord {
  id: string;
  ownerMachine: string;
  authMode: StitchAuthMode;
  accountEmail: string | null;
  displayLabel: string;
  gcpProjectId: string | null;
  oauthClientId: string | null;
  status: 'connected' | 'needs_auth' | 'rate_limited' | 'error';
  rateLimitResetAt: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
}

export interface StitchOAuthAppInfo {
  configured: boolean;
  clientId: string | null;
  hasClientSecret: boolean;
}

export interface ProjectAcceptanceConfig {
  antigravityWorkers?: 'local' | 'managed_gemini' | 'managed_adc';
  stitchAccountId?: string | null;
  designComparison?: 'auto' | 'always' | 'off';
  designFallbackPolicy?: DesignFallbackPolicy;
  buildCommand?: string | null;
  testCommand?: string | null;
  devCommand?: string | null;
  previewUrl?: string | null;
  readinessTimeoutMs?: number | null;
}

export interface ProjectRecord {
  id: string;
  name: string;
  rootPath: string;
  defaultBranch: string;
  allowedProviders: ProviderType[];
  acceptanceConfig: ProjectAcceptanceConfig;
  createdAt: string;
  lastOpenedAt: string;
}

export interface ProjectAttachment {
  id: string;
  projectId: string;
  filePath: string;
  label: string;
  mediaType: string;
  readOnly: true;
  byteSize: number;
  createdAt: string;
}

export interface GitDirtyFile {
  path: string;
  status: string;
  staged: boolean;
  untracked: boolean;
}

export interface ProjectInspection {
  projectPath: string;
  isGitRepo: boolean;
  gitBranch: string | null;
  baseCommit: string | null;
  dirtyFiles: GitDirtyFile[];
  packageScripts: Record<string, string>;
  instructionSnippets: Array<{ path: string; excerpt: string }>;
  fileTreeSample: string[];
  inspectedAt: string;
}

export const BrowserStepSchema = z.object({
  action: z.enum(['goto', 'click', 'fill', 'select', 'waitForText', 'reload', 'screenshot']),
  selector: z.string().nullish(),
  value: z.string().nullish(),
  url: z.string().nullish(),
  description: z.string()
});

export type BrowserStep = z.infer<typeof BrowserStepSchema>;

export const TaskRoutingSchema = z.object({
  modelId: z.string().min(1).nullable(),
  effort: z.enum(['low','medium','high','xhigh','max']),
  reason: z.string().min(1).max(400)
});
export type TaskRouting = z.infer<typeof TaskRoutingSchema>;

export const PlannedTaskSchema = z.object({
  routing: TaskRoutingSchema.optional(),
  key: z
    .string()
    .min(2)
    .max(48)
    .regex(/^[a-z0-9-]+$/, 'Task key must be lowercase alphanumeric with hyphens'),
  title: z.string().min(3).max(120),
  description: z.string().min(10),
  kind: z.enum(['inspect', 'implement', 'backend', 'frontend', 'test', 'review', 'repair']),
  preferredProvider: z.enum(['antigravity', 'codex', 'managed_api']).nullable(),
  requiresEdit: z.boolean(),
  ownedFiles: z.array(z.string().min(1)),
  dependencies: z.array(z.string().min(1)),
  apiContract: z
    .object({
      summary: z.string(),
      endpointsOrTypes: z.array(z.string())
    })
    .nullable(),
  acceptanceChecks: z.array(z.string().min(1))
});

export type PlannedTask = z.infer<typeof PlannedTaskSchema>;

export const RunPlanSchema = z.object({
  compareDesigns: z.boolean().optional(),
  rationale: z.string().min(10),
  droppedTasks: z.array(
    z.object({
      title: z.string(),
      reason: z.string()
    })
  ),
  tasks: z.array(PlannedTaskSchema).min(1),
  verificationCommands: z.array(z.string().min(1)),
  browserChecks: z.array(
    z.object({
      title: z.string(),
      url: z.string().nullish(),
      steps: z.array(BrowserStepSchema)
    })
  )
});

export type RunPlan = z.infer<typeof RunPlanSchema>;

export type RunStatus =
  | 'inspecting'
  | 'planning'
  | 'running'
  | 'waiting'
  | 'paused'
  | 'integrating'
  | 'verifying'
  | 'ready_for_review'
  | 'accepted'
  | 'failed'
  | 'cancelled';

export type TaskStatus =
  | 'pending'
  | 'ready'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'dropped';

export interface RunRecord {
  ownerMachine?: string | null;
  id: string;
  projectId: string;
  prompt: string;
  plannerConnectionId: string | null;
  status: RunStatus;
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
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface TaskRecord {
  id: string;
  runId: string;
  taskKey: string;
  title: string;
  description: string;
  kind: PlannedTask['kind'];
  status: TaskStatus;
  preferredProvider: ProviderType | null;
  assignedConnectionId: string | null;
  assignedLabel: string | null;
  sessionId: string | null;
  worktreePath: string | null;
  branchName: string | null;
  requiresEdit: boolean;
  ownedFiles: string[];
  dependencies: string[];
  apiContract: PlannedTask['apiContract'];
  acceptanceChecks: string[];
  routing?: TaskRouting | null;
  acceptedModel?: string | null;
  acceptedEffort?: string | null;
  attemptCount: number;
  maxAttempts: number;
  lastErrorSignature: string | null;
  waitingReason: string | null;
  outputSummary: string | null;
  errorMessage: string | null;
  checkpoint: Record<string, unknown> | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface TaskAttemptRecord {
  id: string;
  taskId: string;
  attemptNumber: number;
  connectionId: string | null;
  sessionId: string | null;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface ApprovalRequestRecord {
  id: string;
  runId: string;
  taskId: string | null;
  provider: ProviderType;
  externalRequestId: string;
  kind: 'command' | 'file_change' | 'permissions' | 'user_input' | 'decision';
  title: string;
  details: Record<string, unknown>;
  status: 'pending' | 'approved' | 'denied' | 'cancelled';
  decision: Record<string, unknown> | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface RunEventRecord {
  id: string;
  runId: string;
  taskId: string | null;
  level: 'info' | 'warn' | 'error';
  category: string;
  message: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface VerificationCommandResult {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  passed: boolean;
}

export interface BrowserCheckResult {
  title: string;
  url: string;
  passed: boolean;
  error: string | null;
  screenshotDataUrl: string | null;
  mobileScreenshotDataUrl?: string | null;
  consoleErrors: string[];
  pageErrors: string[];
  stepResults: Array<{ description: string; passed: boolean; error: string | null }>;
}

export interface VerificationResult {
  reviewedCommit?: string;
  passed: boolean;
  commands: VerificationCommandResult[];
  browserChecks: BrowserCheckResult[];
  verifiedAt: string;
}

export interface SecretFinding {
  file: string;
  line: number;
  rule: string;
  excerpt: string;
}

export interface SecretScanResult {
  clean: boolean;
  findings: SecretFinding[];
  scannedAt: string;
}

export interface AuditRecord {
  id: string;
  projectId: string;
  runId: string;
  commitSha: string;
  acceptedBy: string;
  diffScan: SecretScanResult;
  verificationEvidence: VerificationResult | null;
  acceptedAt: string;
  pushedRemote: string | null;
  pushedAt: string | null;
}

export interface DiscoveredBinaries {
  git: string | null;
  antigravity: string | null;
  codex: string | null;
  browser: string | null;
}

export interface AppSettings {
  antigravityCliPath: string | null;
  codexCliPath: string | null;
  browserExecutablePath: string | null;
  maxParallelTasks: number;
  maxTaskAttempts: number;
  teamOwnerName: string;
  requireCommandApproval: boolean;
  commandDenylist: string[];
}

export interface TeamBoardSummary {
  provider: ProviderType;
  distinctAccounts: number;
  totalConnections: number;
  workingSessions: number;
  readyConnections: number;
  needsAttention: number;
}

export interface DatabaseStatus {
  configured: boolean;
  connected: boolean;
  databaseName: string | null;
  error: string | null;
}

export interface TeamServerStatus {
  running: boolean;
  url: string | null;
  authToken: string | null;
}

export interface WorkspaceSnapshot {
  localMachine?: string;
  database: DatabaseStatus;
  teamServer: TeamServerStatus;
  settings: AppSettings;
  discovered: DiscoveredBinaries;
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  attachments: ProjectAttachment[];
  inspection: ProjectInspection | null;
  readiness?: ProjectReadiness | null;
  connections: ProviderConnection[];
  stitchAccounts?: StitchAccountRecord[];
  stitchOAuthApp?: StitchOAuthAppInfo | null;
  teamSummary: TeamBoardSummary[];
  runs: RunRecord[];
  activeRun: RunRecord | null;
  tasks: TaskRecord[];
  approvals: ApprovalRequestRecord[];
  events: RunEventRecord[];
  audits: AuditRecord[];
}
