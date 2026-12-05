import fs from 'node:fs';
import type {
  AppSettings,
  AuthMode,
  ProviderConnection,
  ProviderModelInfo,
  QuotaBucket,
  QuotaSnapshot,
  TaskRouting
} from '../../shared/types';
import { redactSecrets } from '../../shared/redactor';
import { evaluateCommandSafety, localProviderCredentials } from '../security/policy';
import { JsonRpcClient } from './jsonrpc';

export interface CodexApprovalCallback {
  (req: {
    externalRequestId: string;
    kind: 'command' | 'file_change' | 'permissions' | 'user_input';
    title: string;
    details: Record<string, unknown>;
  }): Promise<{
    approved: boolean;
    answers?: Record<string, { answers: string[] }>;
  }>;
}

export interface CodexTaskExecutionInput {
  binaryPath: string;
  worktreePath: string;
  prompt: string;
  model: string | null;
  effort?: TaskRouting['effort'] | null;
  readOnlyTask?: boolean;
  outputSchema?: Record<string, unknown> | null;
  images?: string[];
  resumeThreadId?: string | null;
  settings: AppSettings;
  envOverrides?: NodeJS.ProcessEnv;
  onStreamChunk: (chunk: string) => void;
  onApproval: CodexApprovalCallback;
}

export interface CodexTaskHandle {
  sessionIdPromise: Promise<string>;
  resultPromise: Promise<{
    sessionId: string;
    outputText: string;
    acceptedModel?: string | null;
    acceptedEffort?: string | null;
  }>;
  cancel: () => Promise<void>;
  steer: (text: string) => Promise<void>;
}

async function initCodexClient(
  binaryPath: string,
  cwd?: string,
  envOverrides?: NodeJS.ProcessEnv
): Promise<JsonRpcClient> {
  const client = new JsonRpcClient(binaryPath, ['app-server', '--stdio'], {
    cwd,
    env: envOverrides
  });
  client.start();
  try {
    await client.request(
    'initialize',
    {
      clientInfo: { name: 'sudhi_ai', title: 'Sudhi AI', version: '0.1.0' },
      capabilities: { experimentalApi: true }
    },
    15000
    );
    client.notify('initialized');
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}

export async function inspectCodexConnection(
  binaryPath: string,
  existing: Partial<ProviderConnection> & { id: string; ownerMachine: string },
  envOverrides?: NodeJS.ProcessEnv
): Promise<ProviderConnection> {
  const now = new Date().toISOString();
  if (!binaryPath || !fs.existsSync(binaryPath)) {
    return {
      id: existing.id,
      provider: 'codex',
      authMode: existing.authMode ?? 'chatgpt',
      accountIdentity: existing.accountIdentity ?? null,
      displayLabel: existing.displayLabel ?? 'ChatGPT / Codex',
      ownerMachine: existing.ownerMachine,
      planTier: null,
      status: 'cli_missing',
      activeSessions: existing.activeSessions ?? 0,
      maxConcurrency: existing.maxConcurrency ?? 1,
      quota: null,
      rateLimitResetAt: null,
      permittedProjectIds: existing.permittedProjectIds ?? null,
      spendingLimitUsd: null,
      spentUsd: 0,
      binaryPath: binaryPath || null,
      availableModels: [],
      selectedModel: existing.selectedModel ?? null,
      lastCheckedAt: now,
      lastError: binaryPath
        ? `Codex CLI not found at "${binaryPath}"`
        : 'Codex CLI was not found. Install Codex or set its executable path in Connections.'
    };
  }

  let client: JsonRpcClient | null = null;
  try {
    client = await initCodexClient(binaryPath, undefined, envOverrides ?? localProviderCredentials(existing.authMode));
    const accRes = await client.request<{
      account:
        | { type: 'apiKey' }
        | { type: 'chatgpt'; email: string | null; planType: string; workspaceName: string | null }
        | { type: 'amazonBedrock' | 'gcp' }
        | null;
      userId: string | null;
      requiresOpenaiAuth: boolean;
    }>('account/read', { refreshToken: false }, 15000);

    if (!accRes.account) {
      return {
        id: existing.id,
        provider: 'codex',
        authMode: existing.authMode ?? 'chatgpt',
        accountIdentity: null,
        displayLabel: existing.displayLabel ?? 'ChatGPT / Codex',
        ownerMachine: existing.ownerMachine,
        planTier: null,
        status: 'needs_auth',
        activeSessions: existing.activeSessions ?? 0,
        maxConcurrency: existing.maxConcurrency ?? 1,
        quota: null,
        rateLimitResetAt: null,
        permittedProjectIds: existing.permittedProjectIds ?? null,
        spendingLimitUsd: null,
        spentUsd: 0,
        binaryPath,
        availableModels: [],
        selectedModel: existing.selectedModel ?? null,
        lastCheckedAt: now,
        lastError: 'Not signed in. Start ChatGPT / Codex login.'
      };
    }

    const accountIdentity =
      accRes.account.type === 'chatgpt'
        ? accRes.account.email || accRes.userId || null
        : accRes.userId || null;

    const planTier =
      accRes.account.type === 'chatgpt' ? accRes.account.planType : accRes.account.type;

    let quota: QuotaSnapshot | null = null;
    let status: ProviderConnection['status'] = 'connected';
    let rateLimitResetAt: string | null = null;

    try {
      const rl = await client.request<{
        ordinaryUsageAllowed: boolean | null;
        rateLimits: {
          primary: { usedPercent: number; windowDurationMins: number; resetsAt: number } | null;
          secondary: { usedPercent: number; windowDurationMins: number; resetsAt: number } | null;
        };
      }>('account/rateLimits/read', undefined, 15000);

      const buckets: QuotaBucket[] = [];
      if (rl.rateLimits?.primary) {
        const resetIso = new Date(rl.rateLimits.primary.resetsAt * 1000).toISOString();
        buckets.push({
          id: 'primary',
          label: `Primary (${rl.rateLimits.primary.windowDurationMins}m window)`,
          usedPercent: rl.rateLimits.primary.usedPercent,
          remainingPercent: Math.max(0, 100 - rl.rateLimits.primary.usedPercent),
          resetAt: resetIso
        });
        if (rl.ordinaryUsageAllowed === false) {
          rateLimitResetAt = resetIso;
        }
      }
      if (rl.rateLimits?.secondary) {
        buckets.push({
          id: 'secondary',
          label: `Weekly (${Math.round(rl.rateLimits.secondary.windowDurationMins / 60)}h window)`,
          usedPercent: rl.rateLimits.secondary.usedPercent,
          remainingPercent: Math.max(0, 100 - rl.rateLimits.secondary.usedPercent),
          resetAt: new Date(rl.rateLimits.secondary.resetsAt * 1000).toISOString()
        });
      }
      if (rl.ordinaryUsageAllowed === false) {
        status = 'rate_limited';
      }
      quota = {
        ordinaryUsageAllowed: rl.ordinaryUsageAllowed,
        buckets,
        fetchedAt: now
      };
    } catch {
      quota = null;
    }

    let availableModels: ProviderModelInfo[] = existing.availableModels ?? [];
    try {
      const mRes = await client.request<{
        data: Array<{ id: string; displayName: string; isDefault: boolean; hidden?: boolean }>;
      }>('model/list', {}, 15000);
      availableModels = (mRes.data ?? [])
        .filter((m) => !m.hidden)
        .map((m) => ({
          id: m.id,
          displayName: m.displayName || m.id,
          isDefault: m.isDefault
        }));
    } catch {
      // Keep existing or empty
    }

    const defaultModel = availableModels.find((model) => model.isDefault)?.id ?? null;

    return {
      id: existing.id,
      provider: 'codex',
      authMode:
        accRes.account.type === 'apiKey'
          ? 'apiKey'
          : (existing.authMode ?? 'chatgpt'),
      accountIdentity,
      displayLabel:
        accRes.account.type === 'chatgpt'
          ? accRes.account.email || accRes.account.workspaceName || 'ChatGPT / Codex'
          : 'OpenAI Codex (API Key)',
      ownerMachine: existing.ownerMachine,
      planTier,
      status,
      activeSessions: existing.activeSessions ?? 0,
      maxConcurrency: existing.maxConcurrency ?? 1,
      quota,
      rateLimitResetAt,
      permittedProjectIds: existing.permittedProjectIds ?? null,
      spendingLimitUsd: null,
      spentUsd: 0,
      binaryPath,
      availableModels,
      selectedModel: existing.selectedModel ?? defaultModel,
      lastCheckedAt: now,
      lastError: null
    };
  } catch (err) {
    return {
      id: existing.id,
      provider: 'codex',
      authMode: existing.authMode ?? 'chatgpt',
      accountIdentity: existing.accountIdentity ?? null,
      displayLabel: existing.displayLabel ?? 'ChatGPT / Codex',
      ownerMachine: existing.ownerMachine,
      planTier: null,
      status: 'error',
      activeSessions: existing.activeSessions ?? 0,
      maxConcurrency: existing.maxConcurrency ?? 1,
      quota: null,
      rateLimitResetAt: null,
      permittedProjectIds: existing.permittedProjectIds ?? null,
      spendingLimitUsd: null,
      spentUsd: 0,
      binaryPath,
      availableModels: existing.availableModels ?? [],
      selectedModel: existing.selectedModel ?? null,
      lastCheckedAt: now,
      lastError: redactSecrets(err instanceof Error ? err.message : String(err))
    };
  } finally {
    client?.close();
  }
}

export async function startCodexLogin(
  binaryPath: string,
  mode: Extract<AuthMode, 'chatgpt' | 'chatgptDeviceCode' | 'apiKey'>,
  options: { apiKey?: string },
  onChallenge: (info: {
    loginId: string;
    authUrl?: string;
    verificationUrl?: string;
    userCode?: string;
  }) => void
): Promise<{
  cancel: () => Promise<void>;
  completion: Promise<{ success: boolean; error: string | null }>;
}> {
  const client = await initCodexClient(binaryPath);
  let activeLoginId: string | null = null;
  let settled = false;

  const completion = new Promise<{ success: boolean; error: string | null }>((resolve) => {
    const finish = (res: { success: boolean; error: string | null }) => {
      if (settled) return;
      settled = true;
      client.close();
      resolve(res);
    };

    client.on('notification', (method: string, params: unknown) => {
      if (method === 'account/login/completed' && params && typeof params === 'object') {
        const p = params as { loginId?: string | null; success: boolean; error: string | null };
        if (!activeLoginId || !p.loginId || p.loginId === activeLoginId) {
          finish({ success: Boolean(p.success), error: p.error ?? null });
        }
      }
    });

    client.on('exit', () => {
      finish({ success: false, error: 'Codex app-server exited before login completed.' });
    });

    const loginParams =
      mode === 'apiKey'
        ? { type: 'apiKey', apiKey: options.apiKey ?? '' }
        : mode === 'chatgptDeviceCode'
          ? { type: 'chatgptDeviceCode' }
          : { type: 'chatgpt' };

    client
      .request<
        | { type: 'apiKey' }
        | { type: 'chatgpt'; loginId: string; authUrl: string }
        | { type: 'chatgptDeviceCode'; loginId: string; verificationUrl: string; userCode: string }
      >('account/login/start', loginParams, 30000)
      .then((res) => {
        if (res.type === 'apiKey') {
          finish({ success: true, error: null });
          return;
        }
        activeLoginId = res.loginId;
        if (res.type === 'chatgpt') {
          onChallenge({ loginId: res.loginId, authUrl: res.authUrl });
        } else {
          onChallenge({
            loginId: res.loginId,
            verificationUrl: res.verificationUrl,
            userCode: res.userCode
          });
        }
      })
      .catch((err) => {
        finish({
          success: false,
          error: redactSecrets(err instanceof Error ? err.message : String(err))
        });
      });
  });

  return {
    cancel: async () => {
      if (activeLoginId) {
        await client
          .request('account/login/cancel', { loginId: activeLoginId }, 5000)
          .catch(() => undefined);
      }
      client.close();
    },
    completion
  };
}

export async function logoutCodex(binaryPath: string): Promise<void> {
  const client = await initCodexClient(binaryPath);
  try {
    await client.request('account/logout', undefined, 10000);
  } finally {
    client.close();
  }
}

export function runCodexTask(input: CodexTaskExecutionInput): CodexTaskHandle {
  let client: JsonRpcClient | null = null;
  let cancelled = false;
  let turnTimeout: NodeJS.Timeout | undefined;
  let threadId = '';
  let turnId = '';
  let resolveSessionId!: (id: string) => void;
  const sessionIdPromise = new Promise<string>((r) => {
    resolveSessionId = r;
  });

  const resultPromise = (async () => {
    try {
      client = await initCodexClient(input.binaryPath, input.worktreePath, input.envOverrides);
      if (cancelled) throw new Error('Codex task was cancelled.');

      client.onServerRequest(async (method, params, id) => {
        const p = (params ?? {}) as Record<string, unknown>;

        if (method === 'item/commandExecution/requestApproval') {
          const command = String(p.command ?? '');
          const safety = evaluateCommandSafety(command, input.settings);
          if (!safety.allowed) {
            return { decision: 'decline' };
          }
          if (input.readOnlyTask) {
            return { decision: 'decline' };
          }
          const res = await input.onApproval({
            externalRequestId: String(id),
            kind: 'command',
            title: `Codex command approval: ${command}`,
            details: p
          });
          return { decision: res.approved ? 'accept' : 'decline' };
        }

        if (method === 'item/fileChange/requestApproval') {
          if (input.readOnlyTask) {
            return { decision: 'decline' };
          }
          const res = await input.onApproval({
            externalRequestId: String(id),
            kind: 'file_change',
            title: `Codex file change approval${p.grantRoot ? `: ${String(p.grantRoot)}` : ''}`,
            details: p
          });
          return { decision: res.approved ? 'accept' : 'decline' };
        }

        if (method === 'item/permissions/requestApproval') {
          const res = await input.onApproval({
            externalRequestId: String(id),
            kind: 'permissions',
            title: 'Codex additional permissions request',
            details: p
          });
          return { permissions: res.approved ? p.permissions ?? {} : {} };
        }

        if (method === 'item/tool/requestUserInput') {
          const res = await input.onApproval({
            externalRequestId: String(id),
            kind: 'user_input',
            title: 'Codex requested user input',
            details: p
          });
          return { answers: res.answers ?? {} };
        }

        throw new Error(`Unsupported Codex server request: ${method}`);
      });

      let outputText = '';
      let completedAnswer = '';
      let turnDoneResolve!: () => void;
      let turnDoneReject!: (err: Error) => void;
      const turnDone = new Promise<void>((res, rej) => {
        turnDoneResolve = res;
        turnDoneReject = rej;
      });
      void turnDone.catch(() => undefined);

      client.on('notification', (method: string, params: unknown) => {
        const p = (params ?? {}) as Record<string, unknown>;
        if (method === 'item/agentMessage/delta') {
          const delta = String(p.delta ?? '');
          if (delta) {
            outputText += delta;
            input.onStreamChunk(delta);
          }
        } else if (method === 'item/completed' && input.outputSchema) {
          const item = p.item as { type?: string; phase?: string; text?: string } | undefined;
          if (item?.type === 'agentMessage' && item.phase !== 'commentary' && item.text) completedAnswer = item.text;
        } else if (method === 'turn/completed') {
          const turn = (p.turn ?? {}) as {
            status?: string;
            error?: { message?: string } | null;
            items?: Array<{ type?: string; text?: string }>;
          };
          if (!outputText && Array.isArray(turn.items)) {
            const finalMsgs = turn.items
              .filter((it) => it.type === 'agentMessage' && typeof it.text === 'string')
              .map((it) => it.text!);
            if (finalMsgs.length > 0) {
              outputText = finalMsgs.join('\n');
            }
          }
          if (turn.status === 'failed' || turn.status === 'interrupted') {
            turnDoneReject(
              new Error(turn.error?.message || `Codex turn ended with status: ${turn.status}`)
            );
          } else {
            turnDoneResolve();
          }
        } else if (method === 'error') {
          const errObj = (p.error ?? p) as { message?: string };
          if (errObj.message) {
            input.onStreamChunk(`\n[Codex Error] ${redactSecrets(errObj.message)}\n`);
          }
        }
      });

      client.on('exit', ({ code }: { code: number | null }) => {
        turnDoneReject(new Error(`Codex app-server exited unexpectedly (code=${code})`));
      });

      const threadRes = input.resumeThreadId
        ? await client.request<{ thread: { id: string } }>('thread/resume', {
            threadId: input.resumeThreadId
          })
        : await client.request<{ thread: { id: string } }>('thread/start', {
            model: input.model,
            cwd: input.worktreePath,
            approvalPolicy: input.settings.requireCommandApproval ? 'on-request' : 'never',
            sandbox: input.readOnlyTask ? 'read-only' : 'workspace-write',
            serviceName: 'sudhi_ai'
          });

      threadId = threadRes.thread.id;
      resolveSessionId(threadId);

      const codexEffort = input.effort === 'max' ? 'xhigh' : input.effort ?? null;
      const turnRes = await client.request<{ turn: { id: string } }>('turn/start', {
        threadId,
        cwd: input.worktreePath,
        input: [{ type: 'text', text: input.prompt }, ...(input.images ?? []).map(url => ({ type: 'image', url }))],
        model: input.model,
        ...(codexEffort ? { effort: codexEffort } : {}),
        outputSchema: input.outputSchema ?? null
      });
      turnId = turnRes.turn.id;

      turnTimeout = setTimeout(() => {
        turnDoneReject(new Error('Codex turn timed out after five minutes.'));
      }, 300000);
      await turnDone;
      return {
        sessionId: threadId,
        outputText: (completedAnswer || outputText).trim(),
        acceptedModel: input.model ?? null,
        acceptedEffort: codexEffort
      };
    } finally {
      if (turnTimeout) clearTimeout(turnTimeout);
      client?.close();
    }
  })();

  return {
    sessionIdPromise,
    resultPromise,
    cancel: async () => {
      cancelled = true;
      if (client && threadId && turnId) {
        await client
          .request('turn/interrupt', { threadId, turnId }, 5000)
          .catch(() => undefined);
      }
      client?.close();
    },
    steer: async (text: string) => {
      if (!client || !threadId || !turnId) {
        throw new Error('Codex turn is not currently active.');
      }
      await client.request(
        'turn/steer',
        {
          threadId,
          expectedTurnId: turnId,
          input: [{ type: 'text', text }]
        },
        30000
      );
    }
  };
}
