import { contextBridge, ipcRenderer } from 'electron';
import type {
  AppSettings,
  AuthMode,
  ProjectAcceptanceConfig,
  ProviderConnection,
  ProviderType,
  StitchAccountRecord,
  WorkspaceSnapshot
} from '../shared/types';

import type { DesignDecision, Designer, DesignReview } from '../shared/design';

export interface SudhiBridgeApi {
  hasStitchKey: () => Promise<boolean>;
  setStitchKey: (key: string | null) => Promise<void>;
  saveStitchOAuthApp: (input: {
    clientId: string;
    clientSecret?: string | null;
  }) => Promise<WorkspaceSnapshot>;
  connectStitchOAuth: (input: {
    accountId?: string;
    gcpProjectId?: string;
    displayLabel?: string;
    loginHint?: string | null;
  }) => Promise<{ snapshot: WorkspaceSnapshot; account: StitchAccountRecord }>;
  cancelStitchOAuth: () => Promise<WorkspaceSnapshot>;
  connectStitchApiKey: (input: {
    id?: string;
    displayLabel: string;
    apiKey: string;
    gcpProjectId?: string | null;
  }) => Promise<{ snapshot: WorkspaceSnapshot; account: StitchAccountRecord }>;
  removeStitchAccount: (accountId: string) => Promise<WorkspaceSnapshot>;
  getDesignReview: (runId: string) => Promise<DesignReview | null>;
  chooseDesign: (runId: string, winner: Designer) => Promise<DesignDecision>;
  getSnapshot: () => Promise<WorkspaceSnapshot>;
  configureDatabase: (databaseUrl: string) => Promise<WorkspaceSnapshot>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<WorkspaceSnapshot>;
  pickFolder: () => Promise<string | null>;
  pickFile: (
    filters?: Array<{ name: string; extensions: string[] }>
  ) => Promise<string | null>;
  openProject: (rootPath: string) => Promise<WorkspaceSnapshot>;
  initGitRepo: (input: {
    projectId: string;
    initRepo?: boolean;
    createInitialCommit?: boolean;
  }) => Promise<WorkspaceSnapshot>;
  selectProject: (projectId: string) => Promise<WorkspaceSnapshot>;
  updateProjectConfig: (input: {
    projectId: string;
    allowedProviders?: ProviderType[];
    acceptanceConfig?: ProjectAcceptanceConfig;
    defaultBranch?: string;
  }) => Promise<WorkspaceSnapshot>;
  attachFile: (input: { projectId: string; filePath: string }) => Promise<WorkspaceSnapshot>;
  removeAttachment: (attachmentId: string) => Promise<WorkspaceSnapshot>;
  readAttachmentPreview: (
    filePath: string
  ) => Promise<{ mediaType: string; dataUrl: string | null; text: string | null }>;
  refreshConnections: () => Promise<WorkspaceSnapshot>;
  connectAntigravity: (input: {
    connectionId?: string;
    authMode: Extract<
      AuthMode,
      'oauth-personal' | 'oauth-business' | 'gemini-api-key' | 'agent-platform'
    >;
    displayLabel?: string;
    triggerInteractiveLogin: boolean;
  }) => Promise<{ snapshot: WorkspaceSnapshot; connection: ProviderConnection }>;
  connectCodex: (input: {
    connectionId?: string;
    authMode: Extract<AuthMode, 'chatgpt' | 'chatgptDeviceCode' | 'apiKey'>;
    apiKey?: string;
    displayLabel?: string;
    triggerInteractiveLogin: boolean;
  }) => Promise<{
    snapshot: WorkspaceSnapshot;
    connection: ProviderConnection;
    loginChallenge?: { authUrl?: string; verificationUrl?: string; userCode?: string };
  }>;
  connectManaged: (input: {
    id?: string;
    authMode: Extract<AuthMode, 'openai-api' | 'gemini-api' | 'google-adc'>;
    displayLabel: string;
    apiKey?: string;
    gcpProjectId?: string;
    spendingLimitUsd: number;
    maxConcurrency?: number;
    permittedProjectIds: string[];
    selectedModel?: string | null;
  }) => Promise<{ snapshot: WorkspaceSnapshot; connection: ProviderConnection }>;
  updateConnectionMeta: (input: {
    connectionId: string;
    selectedModel?: string | null;
    maxConcurrency?: number;
    permittedProjectIds?: string[] | null;
    spendingLimitUsd?: number | null;
  }) => Promise<WorkspaceSnapshot>;
  cancelLogin: (connectionId: string) => Promise<WorkspaceSnapshot>;
  signOutConnection: (connectionId: string) => Promise<WorkspaceSnapshot>;
  startRun: (input: {
    projectId: string;
    prompt: string;
    plannerConnectionId: string | null;
  }) => Promise<WorkspaceSnapshot>;
  selectRun: (runId: string) => Promise<WorkspaceSnapshot>;
  pauseRun: (runId: string) => Promise<WorkspaceSnapshot>;
  resumeRun: (runId: string) => Promise<WorkspaceSnapshot>;
  cancelRun: (runId: string) => Promise<WorkspaceSnapshot>;
  retryTask: (input: { runId: string; taskId: string }) => Promise<WorkspaceSnapshot>;
  steerRun: (input: { runId: string; message: string }) => Promise<WorkspaceSnapshot>;
  startTeamServer: (input?: { port?: number; host?: string }) => Promise<WorkspaceSnapshot>;
  stopTeamServer: () => Promise<WorkspaceSnapshot>;
  resolveApproval: (input: {
    approvalId: string;
    approved: boolean;
    payload?: Record<string, unknown>;
  }) => Promise<WorkspaceSnapshot>;
  acceptRun: (runId: string) => Promise<WorkspaceSnapshot>;
  pushRun: (input: {
    runId: string;
    remote?: string;
  }) => Promise<{ snapshot: WorkspaceSnapshot; pushOutput: string }>;
  onStateChanged: (listener: () => void) => () => void;
}

const api: SudhiBridgeApi = {
  hasStitchKey: () => ipcRenderer.invoke('sudhi:stitch-status'),
  setStitchKey: key => ipcRenderer.invoke('sudhi:stitch-key', key),
  saveStitchOAuthApp: input => ipcRenderer.invoke('sudhi:stitch-oauth-app', input),
  connectStitchOAuth: input => ipcRenderer.invoke('sudhi:stitch-connect-oauth', input),
  cancelStitchOAuth: () => ipcRenderer.invoke('sudhi:stitch-cancel-oauth'),
  connectStitchApiKey: input => ipcRenderer.invoke('sudhi:stitch-connect-apikey', input),
  removeStitchAccount: accountId => ipcRenderer.invoke('sudhi:stitch-remove-account', accountId),
  getDesignReview: runId => ipcRenderer.invoke('sudhi:design-review', runId),
  chooseDesign: (runId, winner) => ipcRenderer.invoke('sudhi:choose-design', runId, winner),
  getSnapshot: () => ipcRenderer.invoke('sudhi:get-snapshot'),
  configureDatabase: (databaseUrl) => ipcRenderer.invoke('sudhi:configure-database', databaseUrl),
  updateSettings: (patch) => ipcRenderer.invoke('sudhi:update-settings', patch),
  pickFolder: () => ipcRenderer.invoke('sudhi:pick-folder'),
  pickFile: (filters) => ipcRenderer.invoke('sudhi:pick-file', filters),
  openProject: (rootPath) => ipcRenderer.invoke('sudhi:open-project', rootPath),
  initGitRepo: (input) => ipcRenderer.invoke('sudhi:init-git-repo', input),
  selectProject: (projectId) => ipcRenderer.invoke('sudhi:select-project', projectId),
  updateProjectConfig: (input) => ipcRenderer.invoke('sudhi:update-project-config', input),
  attachFile: (input) => ipcRenderer.invoke('sudhi:attach-file', input),
  removeAttachment: (attachmentId) => ipcRenderer.invoke('sudhi:remove-attachment', attachmentId),
  readAttachmentPreview: (filePath) =>
    ipcRenderer.invoke('sudhi:read-attachment-preview', filePath),
  refreshConnections: () => ipcRenderer.invoke('sudhi:refresh-connections'),
  connectAntigravity: (input) => ipcRenderer.invoke('sudhi:connect-antigravity', input),
  connectCodex: (input) => ipcRenderer.invoke('sudhi:connect-codex', input),
  connectManaged: (input) => ipcRenderer.invoke('sudhi:connect-managed', input),
  updateConnectionMeta: (input) => ipcRenderer.invoke('sudhi:update-connection-meta', input),
  cancelLogin: (connectionId) => ipcRenderer.invoke('sudhi:cancel-login', connectionId),
  signOutConnection: (connectionId) => ipcRenderer.invoke('sudhi:signout-connection', connectionId),
  startRun: (input) => ipcRenderer.invoke('sudhi:start-run', input),
  selectRun: (runId) => ipcRenderer.invoke('sudhi:select-run', runId),
  pauseRun: (runId) => ipcRenderer.invoke('sudhi:pause-run', runId),
  resumeRun: (runId) => ipcRenderer.invoke('sudhi:resume-run', runId),
  cancelRun: (runId) => ipcRenderer.invoke('sudhi:cancel-run', runId),
  retryTask: (input) => ipcRenderer.invoke('sudhi:retry-task', input),
  steerRun: (input) => ipcRenderer.invoke('sudhi:steer-run', input),
  startTeamServer: (input) => ipcRenderer.invoke('sudhi:start-team-server', input),
  stopTeamServer: () => ipcRenderer.invoke('sudhi:stop-team-server'),
  resolveApproval: (input) => ipcRenderer.invoke('sudhi:resolve-approval', input),
  acceptRun: (runId) => ipcRenderer.invoke('sudhi:accept-run', runId),
  pushRun: (input) => ipcRenderer.invoke('sudhi:push-run', input),
  onStateChanged: (listener) => {
    const handler = () => listener();
    ipcRenderer.on('sudhi:state-changed', handler);
    return () => ipcRenderer.removeListener('sudhi:state-changed', handler);
  }
};

contextBridge.exposeInMainWorld('sudhi', api);
