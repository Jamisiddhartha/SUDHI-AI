import type { JsonRpcClient } from './jsonrpc';
import type { TaskRouting } from '../../shared/types';

interface Option {
  id: string;
  category?: string;
  currentValue?: string;
  options?: Array<{ value?: string; name?: string; options?: Array<{ value: string; name?: string }> }>;
}
export interface AcpSession {
  sessionId: string;
  configOptions?: Option[];
  models?: { currentModelId?: string; availableModels?: Array<{ modelId: string; name: string }> };
  _meta?: { antigravity?: { tier?: { name?: string; id?: string } } };
}

function choices(option: Option): string[] {
  return (option.options ?? []).flatMap(item => item.value ? [item.value] : (item.options ?? []).map(o => o.value));
}

export async function resolveAcpSessionSelection(client: Pick<JsonRpcClient, 'request'>, session: AcpSession,
  configuredModel: string | null, route?: TaskRouting): Promise<{ summary: string; acceptedModel: string; acceptedEffort: string | null }> {
  let options = session.configOptions ?? [];
  const find = (category: string) => options.find(option => option.category === category || option.id === category);
  const set = async (category: string, value: string) => {
    const option = find(category);
    if (!option || !choices(option).includes(value)) throw new Error(`Antigravity does not offer ${category} "${value}" for this session.`);
    if (option.currentValue === value) return;
    const reply = await client.request<{ configOptions: Option[] }>('session/set_config_option',
      { sessionId: session.sessionId, configId: option.id, value });
    options = reply.configOptions ?? [];
    if (find(category)?.currentValue !== value) throw new Error(`Antigravity did not confirm ${category} "${value}".`);
  };
  const model = route?.modelId ?? configuredModel;
  if (model && find('model') && choices(find('model')!).includes(model)) {
    await set('model', model);
  } else if (model) {
    if (!session.models?.availableModels?.some(item => item.modelId === model)) {
      throw new Error(`Antigravity does not advertise the requested model "${model}". Refresh Connections and replan.`);
    }
    // Legacy ACP model IDs can encode both family and effort. The server acknowledges the full ID.
    await client.request('session/set_model', { sessionId: session.sessionId, modelId: model });
    if (route) {
      const effortOption = find('thought_level');
      if (effortOption) effortOption.currentValue = undefined;
    }
  }
  if (route) await set('thought_level', route.effort);
  const family = find('model')?.currentValue || model || session.models?.currentModelId;
  if (!family) throw new Error('Antigravity did not report an active model.');
  const acceptedEffort = find('thought_level')?.currentValue ?? route?.effort ?? null;
  const summary = `Antigravity model ${family}, reasoning ${acceptedEffort ?? 'provider selected'}${route ? '. ' + route.reason : ''}`;
  return { summary, acceptedModel: family, acceptedEffort };
}

export async function configureAcpSession(client: Pick<JsonRpcClient, 'request'>, session: AcpSession,
  configuredModel: string | null, route?: TaskRouting): Promise<string> {
  const res = await resolveAcpSessionSelection(client, session, configuredModel, route);
  return res.summary;
}
