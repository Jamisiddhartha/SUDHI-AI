import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import type {
  AppSettings,
  AuthMode,
  ProviderConnection,
  ProviderModelInfo,
  QuotaBucket,
  QuotaSnapshot
} from '../../shared/types';
import { redactSecrets } from '../../shared/redactor';
import { isFileOwned } from '../git/git-service';
import { assertPathInsideRoot, evaluateCommandSafety, localProviderCredentials, workerEnvironment } from '../security/policy';
import { resolveAcpSessionSelection, type AcpSession } from './antigravity-routing';
import type { TaskRouting } from '../../shared/types';
import { JsonRpcClient } from './jsonrpc';

const execFileAsync = promisify(execFile);

export interface AcpApprovalCallback {
  (req: {
    externalRequestId: string;
    kind: 'command' | 'file_change' | 'permissions' | 'decision';
    title: string;
    details: Record<string, unknown>;
  }): Promise<{ approved: boolean; optionId?: string; reason?: string }>;
}

export interface AcpTaskExecutionInput {
  binaryPath: string;
  worktreePath: string;
  ownedFiles: string[];
  readOnlyAttachments: string[];
  prompt: string;
  model: string | null;
  routing?: TaskRouting;
  authentication?: 'gemini-api-key' | 'agent-platform';
  mode?: 'default' | 'accept-edits' | 'auto' | 'plan';
  readOnlyTask?: boolean;
  images?: string[];
  resumeSessionId?: string | null;
  settings: AppSettings;
  envOverrides?: NodeJS.ProcessEnv;
  onStreamChunk: (chunk: string) => void;
  onApproval: AcpApprovalCallback;
}

export interface AcpTaskHandle {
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

export async function getAcpSessionDetails(
  binary: string,
  env?: NodeJS.ProcessEnv,
  method?: string
): Promise<{
  models: ProviderModelInfo[];
  tierName: string | null;
  agentInfo?: { name?: string; version?: string };
}> {
  const client = new JsonRpcClient(binary, ['acp', '--sandbox'], { cwd: os.tmpdir(), env });
  try {
    client.start();
    const init = await client.request<{ agentInfo?: { name?: string; version?: string } }>(
      'initialize',
      { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'sudhi-ai', version: '0.1.0' } },
      30000
    );
    if (method) await client.request('authenticate', { methodId: method });
    const session = await client.request<AcpSession>(
      'session/new',
      { cwd: os.tmpdir(), mcpServers: [] },
      30000
    );
    const tierObj = session._meta?.antigravity?.tier;
    const tierName =
      typeof tierObj?.name === 'string' && tierObj.name.trim()
        ? tierObj.name.trim()
        : typeof tierObj?.id === 'string' && tierObj.id.trim()
          ? tierObj.id.trim()
          : null;
    const model = session.configOptions?.find((opt) => opt.category === 'model');
    const models = model
      ? (model.options ?? []).flatMap((opt) =>
          opt.value
            ? [{ id: opt.value, displayName: opt.name ?? opt.value, isDefault: opt.value === model.currentValue }]
            : (opt.options ?? []).map((value) => ({ id: value.value, displayName: value.name ?? value.value }))
        )
      : (session.models?.availableModels ?? []).map((item) => ({ id: item.modelId, displayName: item.name }));
    return { models, tierName, agentInfo: init.agentInfo };
  } finally {
    client.close();
  }
}

export async function getAcpModelCatalog(binary: string, env?: NodeJS.ProcessEnv, method?: string): Promise<ProviderModelInfo[]> {
  return (await getAcpSessionDetails(binary, env, method)).models;
}

export async function inspectAntigravityConnection(
  binaryPath: string,
  existing: Partial<ProviderConnection> & { id: string; ownerMachine: string }
): Promise<ProviderConnection> {
  const now = new Date().toISOString();
  if (!binaryPath || !fs.existsSync(binaryPath)) {
    return {
      id: existing.id,
      provider: 'antigravity',
      authMode: existing.authMode ?? 'oauth-personal',
      accountIdentity: existing.accountIdentity ?? null,
      displayLabel: existing.displayLabel ?? 'Google Antigravity',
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
        ? `Antigravity CLI not found at "${binaryPath}"`
        : 'Antigravity CLI (agy) was not found. Install it or set its path in Connections.'
    };
  }

  try {
    // Check real quota/auth status via `agy usage --json`
    let quota: QuotaSnapshot | null = null;
    let status: ProviderConnection['status'] = 'connected';
    let lastError: string | null = null;
    let rateLimitResetAt: string | null = null;

    try {
      const usageRes = await execFileAsync(binaryPath, ['usage', '--json'], {
        env: workerEnvironment(localProviderCredentials(existing.authMode)),
        windowsHide: true,
        timeout: 35000,
        encoding: 'utf8'
      });
      const parsed = JSON.parse(usageRes.stdout) as {
        status?: string;
        error?: string;
        command?: {
          data?: {
            groups?: Array<{
              name: string;
              buckets?: Array<{
                id: string;
                name: string;
                remaining_fraction?: number;
                reset_time?: string;
              }>;
            }>;
          };
        };
      };

      const buckets: QuotaBucket[] = [];
      for (const group of parsed.command?.data?.groups ?? []) {
        for (const b of group.buckets ?? []) {
          const rem =
            typeof b.remaining_fraction === 'number'
              ? Math.round(b.remaining_fraction * 100)
              : null;
          buckets.push({
            id: b.id,
            label: `${group.name}: ${b.name}`,
            remainingPercent: rem,
            usedPercent: rem !== null ? Math.max(0, 100 - rem) : null,
            resetAt: b.reset_time ?? null
          });
          if (rem === 0 && b.reset_time) {
            status = 'rate_limited';
            rateLimitResetAt = b.reset_time;
          }
        }
      }
      quota = {
        ordinaryUsageAllowed: status !== 'rate_limited',
        buckets,
        fetchedAt: now
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (/login|auth|unauthenticated|sign in|credential/i.test(errMsg)) {
        status = 'needs_auth';
        lastError = redactSecrets(errMsg);
      } else {
        // Usage command failed for a non-auth reason; verify session/new or models to distinguish auth from unknown quota.
        lastError = `Quota unknown: ${redactSecrets(errMsg)}`;
      }
    }

    let availableModels: ProviderModelInfo[] = existing.availableModels ?? [];
    let planTier: string | null = existing.planTier ?? null;
    let agentLabel: string | null = null;
    try {
      const details = await getAcpSessionDetails(binaryPath, localProviderCredentials(existing.authMode));
      availableModels = details.models;
      if (details.tierName) planTier = details.tierName;
      if (details.agentInfo?.name) {
        agentLabel = `${details.agentInfo.name} (${details.agentInfo.version ?? 'unknown'})`;
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (/login|auth|unauthenticated|sign in/i.test(errMsg)) {
        status = 'needs_auth';
        lastError = redactSecrets(errMsg);
      } else if (!availableModels.length) {
        throw err;
      }
    }

    return {
      id: existing.id,
      provider: 'antigravity',
      authMode: existing.authMode ?? 'oauth-personal',
      accountIdentity: existing.accountIdentity ?? null,
      displayLabel: existing.displayLabel ?? agentLabel ?? 'Google Antigravity',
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
      selectedModel: existing.selectedModel ?? null,
      lastCheckedAt: now,
      lastError
    };
  } catch (err) {
    return {
      id: existing.id,
      provider: 'antigravity',
      authMode: existing.authMode ?? 'oauth-personal',
      accountIdentity: existing.accountIdentity ?? null,
      displayLabel: existing.displayLabel ?? 'Google Antigravity',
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
  }
}

export interface PendingLoginHandle {
  cancel: () => void;
  completion: Promise<{ success: boolean; error: string | null }>;
  authUrl: string | null;
}

export function startAntigravityLogin(
  binaryPath: string,
  authMode: AuthMode,
  onUrlDiscovered: (url: string) => void
): PendingLoginHandle {
  const client = new JsonRpcClient(binaryPath, ['acp'], { env: localProviderCredentials(authMode) });
  let cancelled = false;
  const completion = (async () => {
    try {
      client.start();
      const init = await client.request<{ authMethods?: Array<{ id: string }> }>('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'sudhi-ai', version: '0.1.0' }
      });
      if (!init.authMethods?.some((method) => method.id === authMode)) {
        throw new Error(`The installed Antigravity CLI does not offer ${authMode} sign-in.`);
      }
      const response = await client.request<{ authUrl?: string } | null>(
        'authenticate', { methodId: authMode }, 180000
      );
      if (response?.authUrl && new URL(response.authUrl).protocol === 'https:') {
        onUrlDiscovered(response.authUrl);
      }
      return { success: true, error: null };
    } catch (error) {
      return {
        success: false,
        error: cancelled ? 'Login cancelled by user.' : redactSecrets(error instanceof Error ? error.message : String(error))
      };
    } finally {
      client.close();
    }
  })();

  return {
    authUrl: null,
    cancel: () => {
      cancelled = true;
      client.close();
    },
    completion
  };
}

export async function logoutAntigravity(binaryPath: string): Promise<void> {
  const client = new JsonRpcClient(binaryPath, ['acp']);
  try {
    client.start();
    await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'sudhi-ai', version: '0.1.0' }
    });
    await client.request('auth/logout', {});
  } finally {
    client.close();
  }
}

export function runAntigravityTask(input: AcpTaskExecutionInput): AcpTaskHandle {
  const args = ['acp', '--sandbox'];
  const client = new JsonRpcClient(input.binaryPath, args, {
    cwd: input.worktreePath,
    env: input.envOverrides
  });

  const terminals = new Map<
    string,
    { proc: ChildProcess; output: string; exitCode: number | null; exited: Promise<number | null> }
  >();

  let activeSessionId = '';
  let resolveSessionId!: (id: string) => void;
  const sessionIdPromise = new Promise<string>((r) => {
    resolveSessionId = r;
  });

  client.onServerRequest(async (method, params, id) => {
    const p = (params ?? {}) as Record<string, unknown>;

    if (method === 'session/request_permission') {
      const options = Array.isArray(p.options)
        ? (p.options as Array<{ optionId: string; name?: string; kind?: string }>)
        : [];
      const toolCall = (p.toolCall ?? {}) as Record<string, unknown>;
      const decision = await input.onApproval({
        externalRequestId: String(id),
        kind: 'permissions',
        title: String(toolCall.title ?? 'Antigravity permission request'),
        details: { toolCall, options }
      });

      if (!decision.approved) {
        const rejectOpt = options.find((o) => o.kind === 'reject_once')?.optionId;
        return {
          outcome: rejectOpt ? { outcome: 'selected', optionId: rejectOpt } : { outcome: 'cancelled' }
        };
      }
      const allowOpt = options.find((o) =>
        o.kind === 'allow_once' && (!decision.optionId || o.optionId === decision.optionId)
      )?.optionId;
      return {
        outcome: allowOpt ? { outcome: 'selected', optionId: allowOpt } : { outcome: 'cancelled' }
      };
    }

    if (method === 'fs/read_text_file') {
      const requested = String(p.path ?? '');
      const allowedAttachment = input.readOnlyAttachments.some((a) => {
        try {
          return fs.realpathSync(a) === fs.realpathSync(requested);
        } catch {
          return false;
        }
      });
      const safePath = allowedAttachment
        ? fs.realpathSync(requested)
        : assertPathInsideRoot(requested, input.worktreePath);
      const content = fs.readFileSync(safePath, 'utf8');
      return { content };
    }

    if (method === 'fs/write_text_file') {
      if (input.readOnlyTask) {
        throw new Error('Write blocked: task is read-only.');
      }
      const requested = String(p.path ?? '');
      const safePath = assertPathInsideRoot(requested, input.worktreePath);
      if (!isFileOwned(path.relative(input.worktreePath, safePath), input.ownedFiles)) {
        throw new Error('Write blocked: file is outside the task ownership list.');
      }
      const content = String(p.content ?? '');
      fs.mkdirSync(path.dirname(safePath), { recursive: true });
      fs.writeFileSync(safePath, content, 'utf8');
      return {};
    }

    if (method === 'terminal/create') {
      if (input.readOnlyTask) {
        throw new Error('Terminal execution blocked for read-only inspection task.');
      }
      const command = String(p.command ?? '');
      const argsList = Array.isArray(p.args) ? p.args.map(String) : [];
      const fullCmd = [command, ...argsList].join(' ');
      const safety = evaluateCommandSafety(fullCmd, input.settings);
      if (!safety.allowed) {
        throw new Error(`Command blocked by security policy (${safety.matchedRule}): ${fullCmd}`);
      }
      if (safety.requiresApproval) {
        const res = await input.onApproval({
          externalRequestId: String(id),
          kind: 'command',
          title: `Run command in worktree: ${fullCmd}`,
          details: { command, args: argsList, cwd: input.worktreePath }
        });
        if (!res.approved) {
          throw new Error('Command execution denied by user.');
        }
      }
      const termId = crypto.randomUUID();
      const env = workerEnvironment();
      const child = spawn(command, argsList, {
        cwd: assertPathInsideRoot(String(p.cwd ?? input.worktreePath), input.worktreePath),
        env,
        windowsHide: true,
        shell: process.platform === 'win32'
      });
      const append = (chunk: string) => {
        const entry = terminals.get(termId);
        if (entry) entry.output = (entry.output + redactSecrets(chunk)).slice(-32000);
      };
      child.stdout?.on('data', (d: Buffer) => append(d.toString('utf8')));
      child.stderr?.on('data', (d: Buffer) => append(d.toString('utf8')));
      const exited = new Promise<number | null>((resolve) => {
        child.once('error', (error) => {
          append(error.message);
          const entry = terminals.get(termId);
          if (entry) entry.exitCode = 1;
          resolve(1);
        });
        child.on('exit', (code) => {
          const entry = terminals.get(termId);
          if (entry) entry.exitCode = code;
          resolve(code);
        });
      });
      terminals.set(termId, { proc: child, output: '', exitCode: null, exited });
      return { terminalId: termId };
    }

    if (method === 'terminal/output') {
      const entry = terminals.get(String(p.terminalId ?? ''));
      return {
        output: entry?.output ?? '',
        truncated: false,
        exitStatus: entry && entry.exitCode !== null ? { exitCode: entry.exitCode } : null
      };
    }

    if (method === 'terminal/wait_for_exit') {
      const entry = terminals.get(String(p.terminalId ?? ''));
      const code = entry ? await entry.exited : 1;
      return { exitCode: code ?? 0 };
    }

    if (method === 'terminal/kill' || method === 'terminal/release') {
      const termId = String(p.terminalId ?? '');
      const entry = terminals.get(termId);
      entry?.proc.kill();
      if (method === 'terminal/release') terminals.delete(termId);
      return {};
    }

    throw new Error(`Unsupported ACP client method: ${method}`);
  });

  let accumulatedText = '';
  client.on('notification', (method: string, params: unknown) => {
    if (method !== 'session/update' || !params || typeof params !== 'object') return;
    const p = params as Record<string, unknown>;
    const update = (p.update ?? p) as Record<string, unknown>;
    const updateType = String(update.sessionUpdate ?? update.type ?? '');
    if (updateType === 'agent_message_chunk') {
      const content = update.content as { type?: string; text?: string } | undefined;
      if (content?.text) {
        accumulatedText += content.text;
        input.onStreamChunk(content.text);
      }
    } else if (updateType === 'tool_call' || updateType === 'tool_call_update') {
      const title = String(update.title ?? update.toolCallId ?? 'Tool call');
      input.onStreamChunk(`\n[${title}]\n`);
    }
  });

  const resultPromise = (async () => {
    try {
      client.start();
      const init = await client.request<{ agentCapabilities?: { promptCapabilities?: { image?: boolean } } }>('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: !input.readOnlyTask },
          terminal: !input.readOnlyTask
        },
        clientInfo: { name: 'sudhi-ai', version: '0.1.0' }
      });

      if (input.readOnlyTask && input.images?.length && !init.agentCapabilities?.promptCapabilities?.image) {
        throw new Error('This Antigravity connection cannot review screenshots. Connect an image-capable Antigravity provider and resume the run.');
      }
      if (input.authentication) await client.request('authenticate', { methodId: input.authentication });
      let session: AcpSession;
      if (input.resumeSessionId) {
        const resumed = await client.request<AcpSession>('session/resume', {
          sessionId: input.resumeSessionId,
          cwd: input.worktreePath
        });
        session = resumed;
        activeSessionId = resumed.sessionId ?? input.resumeSessionId;
      } else {
        const created = await client.request<AcpSession>('session/new', {
          cwd: input.worktreePath,
          mcpServers: []
        });
        session = created;
        activeSessionId = created.sessionId;
      }
      resolveSessionId(activeSessionId);

      const selection = await resolveAcpSessionSelection(client, session, input.model, input.routing);
      input.onStreamChunk('\n' + selection.summary + '\n');

      if (input.mode) {
        await client.request('session/set_mode', { sessionId: activeSessionId, modeId: input.mode });
      }

      const promptRes = await client.request<{ stopReason?: string }>(
        'session/prompt',
        {
          sessionId: activeSessionId,
          prompt: [{ type: 'text', text: input.prompt }, ...(init.agentCapabilities?.promptCapabilities?.image ?
            (input.images ?? []).map(url => ({ type: 'image', mimeType: url.slice(5, url.indexOf(';')), data: url.slice(url.indexOf(',') + 1) })) : [])]
        },
        600000
      );

      if (promptRes.stopReason && promptRes.stopReason !== 'end_turn') {
        throw new Error(`Antigravity ACP turn stopped with reason: ${promptRes.stopReason}`);
      }

      return {
        sessionId: activeSessionId,
        outputText: accumulatedText.trim(),
        acceptedModel: selection.acceptedModel,
        acceptedEffort: selection.acceptedEffort
      };
    } finally {
      for (const [, t] of terminals) {
        try {
          t.proc.kill();
        } catch {
          // Ignore
        }
      }
      terminals.clear();
      client.close();
    }
  })();

  return {
    sessionIdPromise,
    resultPromise,
    cancel: async () => {
      if (activeSessionId) {
        try {
          client.notify('session/cancel', { sessionId: activeSessionId });
        } catch {
          // Ignore if already closed
        }
      }
      client.close();
    },
    steer: async (text: string) => {
      if (!activeSessionId) {
        throw new Error('Antigravity ACP session has not started yet.');
      }
      await client.request(
        'session/prompt',
        {
          sessionId: activeSessionId,
          prompt: [{ type: 'text', text }]
        },
        600000
      );
    }
  };
}
