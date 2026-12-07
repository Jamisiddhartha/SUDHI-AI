import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { configureAcpSession, type AcpSession } from '../electron/main/providers/antigravity-routing';
import type { JsonRpcClient } from '../electron/main/providers/jsonrpc';
import { ProviderManager } from '../electron/main/providers/manager';
import { connectDatabasePool, closeDatabasePool, getPool } from '../electron/main/db/pool';
import { runMigrations } from '../electron/main/db/migrate';
import { loadDatabaseEnv } from '../electron/main/config/env';
import { defaultTeamOwner, upsertConnection, reserveWorkerSlot, changeConnectionSessions } from '../electron/main/db/repositories';
import type { ProjectRecord, ProviderConnection } from '../electron/shared/types';
import type { RunWorkerInput } from '../electron/main/providers/manager';

it('excludes personal and managed OpenAI from automatic, pinned, and direct repository dispatch', async () => {
  const env = loadDatabaseEnv(process.cwd());
  await runMigrations(await connectDatabasePool(env.databaseUrl!));
  const project: ProjectRecord = { id: randomUUID(), name: 'Legacy authorization', rootPath: '', defaultBranch: 'main',
    createdAt: '', lastOpenedAt: '', allowedProviders: ['codex', 'managed_api'], acceptanceConfig: {} };
  const manager = new ProviderManager();
  const ids: string[] = [];
  const input: RunWorkerInput = {
    worktreePath: process.cwd(), prompt: 'Plan this task', requiresEdit: false, ownedFiles: [], readOnlyAttachments: [],
    abortSignal: new AbortController().signal, onLog: () => {}, onApprovalRequired: async () => ({ approved: false })
  };
  try {
    for (const provider of ['codex', 'managed_api'] as const) {
      const id = randomUUID();
      ids.push(id);
      const connection = await upsertConnection({
        id, provider, ownerMachine: defaultTeamOwner(), authMode: provider === 'codex' ? 'chatgpt' : 'openai-api',
        accountIdentity: id, displayLabel: id, status: 'connected', permittedProjectIds: [project.id],
        spendingLimitUsd: null, spentUsd: 0, planTier: null, activeSessions: 0, quota: null, rateLimitResetAt: null,
        binaryPath: null, availableModels: [], selectedModel: null, lastCheckedAt: null, lastError: null
      });
      expect(await manager.selectEligibleConnection(project, 'antigravity', id)).toBeNull();
      await expect(manager.runTaskWithConnection(connection, input)).rejects.toThrow('Only Antigravity');
      await expect(manager.runTaskWithConnection(connection, { ...input, requiresEdit: true })).rejects.toThrow('Only Antigravity');
      await expect(manager.runTaskWithConnection(connection, { ...input, purpose: 'design-preview', requiresEdit: true })).rejects.toThrow('read-only');
    }
    expect(await manager.selectEligibleConnection(project, null)).toBeNull();
  } finally {
    await getPool().query('DELETE FROM provider_connections WHERE id = ANY($1::text[])', [ids]);
    await closeDatabasePool();
  }
});

it('applies the planner effort, confirms provider acknowledgments, and stops on a rejected choice', async () => {
  const session: AcpSession = { sessionId: 'one', configOptions: [
    {id:'family', category:'model',currentValue:'large',options:[{value:'small'},{value:'large'}]},
    {id:'thinking',category:'thought_level',currentValue:'high',options:[{value:'low'},{value:'high'}]}
  ]};
  let options = session.configOptions!;
  const request = vi.fn(async (_method: string, args: { configId: string; value: string }) => {
    options = options.map(opt => opt.id === args.configId ? {...opt,currentValue:args.value} : opt);
    return { configOptions: options };
  });
  const client = {request} as unknown as Pick<JsonRpcClient,'request'>;
  const choice = {modelId:'small',effort:'low' as const,reason:'Single label change'};
  expect(await configureAcpSession(client,session,'large',choice)).toContain('small, reasoning low');
  expect(request).toHaveBeenCalledTimes(2);
  await expect(configureAcpSession(client,session,null,{...choice, modelId:'unlisted'})).rejects.toThrow(/advertise/);
  request.mockRejectedValueOnce(new Error('provider rejected choice'));
  await expect(configureAcpSession(client,session,null,choice)).rejects.toThrow(/provider rejected/);
});

it('assigns two independent tasks to separate authorized managed workers and atomically enforces the slot limit', async () => {
  const env=loadDatabaseEnv(process.cwd());
  await runMigrations(await connectDatabasePool(env.databaseUrl!));
  const owner=defaultTeamOwner(), projectId=randomUUID(), ids=[randomUUID(),randomUUID()];
  const project: ProjectRecord={id:projectId,name:'Pool fixture',rootPath:'',defaultBranch:'main',
    createdAt:'',lastOpenedAt:'',allowedProviders:['antigravity','managed_api'],acceptanceConfig:{antigravityWorkers:'managed_gemini'}};
  try {
    for(const id of ids){
      const conn:ProviderConnection={id,ownerMachine:owner,provider:'managed_api',authMode:'gemini-api',status:'connected',
        permittedProjectIds:[projectId],displayLabel:id,accountIdentity:id,planTier:null,activeSessions:0,quota:null,rateLimitResetAt:null,
        spendingLimitUsd:1,spentUsd:0,binaryPath:null,availableModels:[{id:'small',displayName:'Small'}],selectedModel:null,lastCheckedAt:null,lastError:null};
      await upsertConnection(conn);
    }
    const manager=new ProviderManager();
    const first=await manager.selectEligibleConnection(project,'antigravity',null,[],'small');
    expect(ids).toContain(first?.id);
    const second=await manager.selectEligibleConnection(project,'antigravity',null,[first!.id],'small');
    expect(ids).toContain(second?.id);
    expect(second?.id).not.toBe(first!.id);
    expect(await manager.selectEligibleConnection(project,'antigravity',null,[],'missing')).toBeNull();
    const reservations=await Promise.all(ids.map(id=>reserveWorkerSlot(id,owner,1)));
    expect(reservations.filter(Boolean)).toHaveLength(1);
    await changeConnectionSessions(ids[reservations.indexOf(true)]!,-1);
    expect(await reserveWorkerSlot(first!.id,owner,1)).toBe(true);
  } finally {
    await getPool().query('DELETE FROM provider_connections WHERE id = ANY($1::text[])',[ids]);
    await closeDatabasePool();
  }
});
