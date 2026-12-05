import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { shell } from 'electron';
import { localProviderCredentials } from '../security/policy';
import { EventEmitter } from 'node:events';
import type {
  AuthMode,
  TaskRouting,
  ProjectRecord,
  ProviderConnection,
  ProviderType
} from '../../shared/types';
import { redactSecrets } from '../../shared/redactor';
import {
  changeConnectionSessions,
  defaultTeamOwner,
  deleteConnection,
  getConnectionById,
  getOrCreateAppSettings,
  listConnections,
  resetConnectionSessions,
  reserveWorkerSlot,
  upsertConnection
} from '../db/repositories';
import {
  inspectAntigravityConnection,
  logoutAntigravity,
  runAntigravityTask,
  startAntigravityLogin
} from './antigravity-acp';
import {
  inspectCodexConnection,
  logoutCodex,
  runCodexTask,
  startCodexLogin
} from './codex-app-server';
import { discoverBinaries } from './discovery';
import {
  loadManagedCapacityEnv,
  validateAndSaveManagedCapacity,
  type ManagedCapacityConfigInput
} from './managed-api';

interface ActiveLoginSession {
  cancel: () => Promise<void> | void;
}

export interface RunWorkerInput {
  routing?: TaskRouting;
  slotAlreadyReserved?: boolean;
  worktreePath: string;
  prompt: string;
  requiresEdit: boolean;
  ownedFiles: string[];
  readOnlyAttachments: string[];
  outputSchema?: Record<string, unknown> | null;
  images?: string[];
  onLog: (level: 'info' | 'warn' | 'error', message: string) => void;
  onApprovalRequired: (req: {
    externalRequestId: string;
    kind: 'command' | 'file_change' | 'permissions' | 'user_input' | 'decision';
    title: string;
    details: Record<string, unknown>;
  }) => Promise<Record<string, unknown>>;
  onSteerReady?: (steerFn: (text: string) => Promise<void>) => void;
  abortSignal: AbortSignal;
}

export class ProviderManager extends EventEmitter {
  private pendingLogins = new Map<string, ActiveLoginSession>();

  async resetStaleSessionCounts(): Promise<void> {
    await resetConnectionSessions(defaultTeamOwner());
  }

  async refreshAllConnections(): Promise<ProviderConnection[]> {
    const settings = await getOrCreateAppSettings();
    const binaries = await discoverBinaries(settings);
    const existing = await listConnections();
    const refreshed: ProviderConnection[] = [];

    for (const conn of existing) {
      if (conn.ownerMachine !== defaultTeamOwner() || this.pendingLogins.has(conn.id)) {
        refreshed.push(conn);
        continue;
      }
      if (conn.provider === 'antigravity') {
        const bin = conn.binaryPath ?? binaries.antigravity ?? '';
        const updated = await inspectAntigravityConnection(bin, conn);
        refreshed.push(await upsertConnection(updated));
      } else if (conn.provider === 'codex') {
        const bin = conn.binaryPath ?? binaries.codex ?? '';
        const updated = await inspectCodexConnection(bin, conn);
        refreshed.push(await upsertConnection(updated));
      } else {
        refreshed.push(conn);
      }
    }
    this.emit('connections-updated');
    return refreshed;
  }

  async connectAntigravity(input: {
    connectionId?: string;
    authMode: Extract<AuthMode, 'oauth-personal' | 'oauth-business' | 'gemini-api-key' | 'agent-platform'>;
    displayLabel?: string;
    triggerInteractiveLogin: boolean;
  }): Promise<ProviderConnection> {
    const settings = await getOrCreateAppSettings();
    const binaries = await discoverBinaries(settings);
    const existing = (await listConnections()).find(
      (conn) => conn.provider === 'antigravity' && conn.ownerMachine === defaultTeamOwner()
    );
    const id = input.connectionId ?? existing?.id ?? crypto.randomUUID();
    if (existing && this.pendingLogins.has(id)) return existing;
    const binaryPath = binaries.antigravity ?? '';

    const initialCheck = await inspectAntigravityConnection(binaryPath, {
      ...existing,
      id,
      authMode: input.authMode,
      displayLabel: input.displayLabel || 'Google Antigravity',
      ownerMachine: defaultTeamOwner()
    });

    if (initialCheck.status === 'cli_missing') {
      const saved = await upsertConnection(initialCheck);
      this.emit('connections-updated');
      return saved;
    }

    if (!input.triggerInteractiveLogin || initialCheck.status === 'connected') {
      const saved = await upsertConnection(initialCheck);
      this.emit('connections-updated');
      return saved;
    }

    const connecting = await upsertConnection({
      ...initialCheck,
      status: 'connecting',
      lastError: null
    });
    this.emit('connections-updated');

    const loginHandle = startAntigravityLogin(binaryPath, input.authMode, (url) => {
      shell.openExternal(url).catch(() => undefined);
    });
    this.pendingLogins.set(id, { cancel: loginHandle.cancel });

    loginHandle.completion
      .then(async (res) => {
        this.pendingLogins.delete(id);
        const rechecked = await inspectAntigravityConnection(binaryPath, {
          ...connecting,
          lastError: res.error
        });
        if (!res.success && rechecked.status !== 'cli_missing') {
          rechecked.status = 'needs_auth';
          rechecked.lastError = res.error ?? 'Antigravity login did not complete.';
        }
        await upsertConnection(rechecked);
        this.emit('connections-updated');
      })
      .catch(async (err) => {
        this.pendingLogins.delete(id);
        await upsertConnection({
          ...connecting,
          status: 'error',
          lastError: redactSecrets(err instanceof Error ? err.message : String(err))
        });
        this.emit('connections-updated');
      });

    return connecting;
  }

  async connectCodex(input: {
    connectionId?: string;
    authMode: Extract<AuthMode, 'chatgpt' | 'chatgptDeviceCode' | 'apiKey'>;
    apiKey?: string;
    displayLabel?: string;
    triggerInteractiveLogin: boolean;
  }): Promise<{ connection: ProviderConnection; loginChallenge?: { authUrl?: string; verificationUrl?: string; userCode?: string } }> {
    const settings = await getOrCreateAppSettings();
    const binaries = await discoverBinaries(settings);
    const existing = (await listConnections()).find(
      (conn) => conn.provider === 'codex' && conn.ownerMachine === defaultTeamOwner()
    );
    const id = input.connectionId ?? existing?.id ?? crypto.randomUUID();
    if (existing && this.pendingLogins.has(id)) return { connection: existing };
    const binaryPath = binaries.codex ?? '';

    const initialCheck = await inspectCodexConnection(binaryPath, {
      ...existing,
      id,
      authMode: input.authMode,
      displayLabel: input.displayLabel || 'ChatGPT / Codex',
      ownerMachine: defaultTeamOwner()
    });

    if (initialCheck.status === 'cli_missing') {
      const saved = await upsertConnection(initialCheck);
      this.emit('connections-updated');
      return { connection: saved };
    }

    if (!input.triggerInteractiveLogin || (initialCheck.status === 'connected' && input.authMode !== 'apiKey')) {
      const saved = await upsertConnection(initialCheck);
      this.emit('connections-updated');
      return { connection: saved };
    }

    const connecting = await upsertConnection({
      ...initialCheck,
      status: 'connecting',
      lastError: null
    });
    this.emit('connections-updated');

    let resolvedChallenge: { authUrl?: string; verificationUrl?: string; userCode?: string } | undefined;
    let notifyChallenge!: () => void;
    const challengeWaiter = new Promise<void>((r) => {
      notifyChallenge = r;
    });

    const handle = await startCodexLogin(
      binaryPath,
      input.authMode,
      { apiKey: input.apiKey },
      (info) => {
        resolvedChallenge = info;
        if (info.authUrl) shell.openExternal(info.authUrl).catch(() => undefined);
        if (info.verificationUrl) shell.openExternal(info.verificationUrl).catch(() => undefined);
        notifyChallenge();
      }
    );

    this.pendingLogins.set(id, { cancel: handle.cancel });

    handle.completion
      .then(async (res) => {
        this.pendingLogins.delete(id);
        notifyChallenge();
        const rechecked = await inspectCodexConnection(binaryPath, connecting);
        if (!res.success) {
          rechecked.status = 'needs_auth';
          rechecked.lastError = res.error ?? 'Codex login failed or was cancelled.';
        }
        await upsertConnection(rechecked);
        this.emit('connections-updated');
      })
      .catch(async (err) => {
        this.pendingLogins.delete(id);
        notifyChallenge();
        await upsertConnection({
          ...connecting,
          status: 'error',
          lastError: redactSecrets(err instanceof Error ? err.message : String(err))
        });
        this.emit('connections-updated');
      });

    await Promise.race([challengeWaiter, new Promise((r) => setTimeout(r, 3000))]);
    const latest = (await getConnectionById(id)) ?? connecting;
    return { connection: latest, loginChallenge: resolvedChallenge };
  }

  async connectManagedCapacity(
    input: Omit<ManagedCapacityConfigInput, 'ownerMachine'>
  ): Promise<ProviderConnection> {
    const conn = await validateAndSaveManagedCapacity({
      ...input,
      ownerMachine: defaultTeamOwner()
    });
    this.emit('connections-updated');
    return conn;
  }

  async cancelPendingLogin(connectionId: string): Promise<void> {
    const pending = this.pendingLogins.get(connectionId);
    if (pending) {
      await pending.cancel();
      this.pendingLogins.delete(connectionId);
    }
    const conn = await getConnectionById(connectionId);
    if (conn && conn.status === 'connecting') {
      await upsertConnection({
        ...conn,
        status: 'needs_auth',
        lastError: 'Login cancelled by user.'
      });
    }
    this.emit('connections-updated');
  }

  async signOutConnection(connectionId: string): Promise<void> {
    const conn = await getConnectionById(connectionId);
    if (!conn) return;
    if (conn.ownerMachine !== defaultTeamOwner()) {
      throw new Error('This connection is managed from another machine.');
    }
    if (conn.provider === 'antigravity' && conn.binaryPath) {
      await logoutAntigravity(conn.binaryPath).catch(() => undefined);
    } else if (conn.provider === 'codex' && conn.binaryPath) {
      await logoutCodex(conn.binaryPath).catch(() => undefined);
    }
    await deleteConnection(connectionId);
    this.emit('connections-updated');
  }

  async selectEligibleConnection(
    project: ProjectRecord,
    preferredProvider: ProviderType | null,
    explicitConnectionId?: string | null,
    dispatched: string[] = [],
    modelId?: string | null
  ): Promise<ProviderConnection | null> {
    const all = (await listConnections()).filter(
      (c) => c.ownerMachine === defaultTeamOwner()
    );
    if (explicitConnectionId) {
      const exact = all.find((c) => c.id === explicitConnectionId);
      if (!exact) return null;
      if (!this.isConnectionEligibleForProject(exact, project)) return null;
      return exact;
    }

    const eligible = all.filter((conn) => {
      if (!this.isConnectionEligibleForProject(conn, project)) return false;
      if (modelId && (conn.provider === 'antigravity' || conn.authMode === 'gemini-api') && !conn.availableModels.some(m => m.id === modelId)) return false;
      if (preferredProvider === 'antigravity' && project.acceptanceConfig.antigravityWorkers === 'managed_gemini') {
        return project.allowedProviders.includes('antigravity') && conn.provider === 'managed_api' && conn.authMode === 'gemini-api';
      }
      if (preferredProvider && conn.provider !== preferredProvider) return false;
      return true;
    });

    if (eligible.length === 0) return null;

    // Never silently failover between personal accounts of the same provider when one is rate-limited.
    const byProvider = new Map<ProviderType, ProviderConnection[]>();
    for (const c of all) {
      if (c.provider !== 'managed_api' && project.allowedProviders.includes(c.provider)) {
        const list = byProvider.get(c.provider) ?? [];
        list.push(c);
        byProvider.set(c.provider, list);
      }
    }

    const filtered = eligible.filter((c) => {
      if (c.provider === 'managed_api') return true;
      const peers = byProvider.get(c.provider) ?? [];
      const anyPeerRateLimitedSameOwner = peers.some(
        (p) => p.ownerMachine === c.ownerMachine && p.status === 'rate_limited'
      );
      if (anyPeerRateLimitedSameOwner && peers.length > 1) {
        return false;
      }
      return true;
    });

    if (filtered.length === 0) return null;
    const load = (conn: ProviderConnection) => Math.max(conn.activeSessions, dispatched.filter(id => id === conn.id).length);
    const available = filtered.filter((conn) => load(conn) < Math.max(1, Math.min(10, conn.maxConcurrency ?? 1)));
    if (available.length === 0) return null;
    available.sort((a, b) => load(a) - load(b) || a.id.localeCompare(b.id));
    return available[0] ?? null;
  }

  isConnectionEligibleForProject(conn: ProviderConnection, project: ProjectRecord): boolean {
    if (conn.status !== 'connected') return false;
    if (!project.allowedProviders.includes(conn.provider)) return false;

    if (conn.provider === 'managed_api') {
      if (!conn.permittedProjectIds || !conn.permittedProjectIds.includes(project.id)) {
        return false;
      }
      if (conn.spendingLimitUsd !== null && conn.spentUsd >= conn.spendingLimitUsd) {
        return false;
      }
    } else if (conn.permittedProjectIds !== null && !conn.permittedProjectIds.includes(project.id)) {
      return false;
    }

    return true;
  }

  async runTaskWithConnection(
    conn: ProviderConnection,
    input: RunWorkerInput
  ): Promise<{
    sessionId: string;
    outputText: string;
    acceptedModel?: string | null;
    acceptedEffort?: string | null;
  }> {
    const settings = await getOrCreateAppSettings();
    const binaries = await discoverBinaries(settings);

    input.abortSignal.throwIfAborted();
    const freshConn = await getConnectionById(conn.id);
    if (!freshConn || freshConn.status !== 'connected') throw new Error('Provider connection is no longer ready.');
    if (!input.slotAlreadyReserved) {
      while (!(await reserveWorkerSlot(conn.id, defaultTeamOwner(), settings.maxParallelTasks))) {
        await delay(250, undefined, { signal: input.abortSignal });
      }
      this.emit('connections-updated');
    }

    let envOverrides = localProviderCredentials(freshConn.authMode);
    let targetRuntime: 'antigravity' | 'codex' =
      conn.provider === 'antigravity' ? 'antigravity' : 'codex';

    try {
      if (conn.provider === 'managed_api') {
        envOverrides = await loadManagedCapacityEnv(freshConn);
        targetRuntime = conn.authMode === 'openai-api' ? 'codex' : 'antigravity';
      }
      input.abortSignal.throwIfAborted();
      if (targetRuntime === 'antigravity') {
        const bin = conn.binaryPath || binaries.antigravity;
        if (!bin) {
          throw new Error('Antigravity CLI (agy) binary is missing or unconfigured.');
        }

        const handle = runAntigravityTask({
          binaryPath: bin,
          worktreePath: input.worktreePath,
          ownedFiles: input.ownedFiles,
          readOnlyAttachments: input.readOnlyAttachments,
          images: input.images,
          prompt: input.prompt,
          model: freshConn.selectedModel,
          routing: input.routing,
          authentication: conn.provider === 'managed_api' ? (conn.authMode === 'gemini-api' ? 'gemini-api-key' : 'agent-platform') : undefined,
          mode: input.requiresEdit ? 'accept-edits' : 'default',
          readOnlyTask: !input.requiresEdit,
          settings,
          envOverrides,
          onStreamChunk: (chunk) => input.onLog('info', chunk),
          onApproval: async (req) => {
            const decision = await input.onApprovalRequired({
              externalRequestId: req.externalRequestId,
              kind: req.kind,
              title: req.title,
              details: req.details
            });
            return {
              approved: Boolean(decision.approved),
              optionId: typeof decision.optionId === 'string' ? decision.optionId : undefined
            };
          }
        });

        const onAbort = () => {
          handle.cancel().catch(() => undefined);
        };
        input.onSteerReady?.(handle.steer);
        input.abortSignal.addEventListener('abort', onAbort, { once: true });
        if (input.abortSignal.aborted) onAbort();
        try {
          return await handle.resultPromise;
        } finally {
          input.abortSignal.removeEventListener('abort', onAbort);
        }
      } else {
        const bin = conn.binaryPath || binaries.codex;
        if (!bin) {
          throw new Error('Codex CLI (codex) binary is missing or unconfigured.');
        }

        const handle = runCodexTask({
          binaryPath: bin,
          worktreePath: input.worktreePath,
          prompt: input.prompt,
          model: conn.selectedModel,
          effort: input.routing?.effort ?? null,
          readOnlyTask: !input.requiresEdit,
          outputSchema: input.outputSchema,
          images: input.images,
          settings,
          envOverrides,
          onStreamChunk: (chunk) => input.onLog('info', chunk),
          onApproval: async (req) => {
            const decision = await input.onApprovalRequired({
              externalRequestId: req.externalRequestId,
              kind: req.kind,
              title: req.title,
              details: req.details
            });
            return {
              approved: Boolean(decision.approved),
              answers: decision.answers as Record<string, { answers: string[] }> | undefined
            };
          }
        });

        const onAbort = () => {
          handle.cancel().catch(() => undefined);
        };
        input.onSteerReady?.(handle.steer);
        input.abortSignal.addEventListener('abort', onAbort, { once: true });
        if (input.abortSignal.aborted) onAbort();
        try {
          return await handle.resultPromise;
        } finally {
          input.abortSignal.removeEventListener('abort', onAbort);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/rate.?limit|quota|429|usage limit/i.test(msg)) {
        const latest = (await getConnectionById(conn.id)) ?? freshConn;
        await upsertConnection({
          ...latest,
          status: 'rate_limited',
          lastError: redactSecrets(msg)
        });
      }
      throw err;
    } finally {
      if (!input.slotAlreadyReserved) {
        await changeConnectionSessions(conn.id, -1);
      }
      this.emit('connections-updated');
    }
  }
}
