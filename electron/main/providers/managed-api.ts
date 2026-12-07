import crypto from 'node:crypto';
import { localProviderCredentials } from '../security/policy';
import type { AuthMode, ProviderConnection } from '../../shared/types';
import { getAcpModelCatalog } from './antigravity-acp';
import { discoverBinaries } from './discovery';
import { getOrCreateAppSettings, loadConnectionSecret, storeManagedConnection } from '../db/repositories';
import { decryptSecretPayload, encryptSecretPayload } from '../security/vault';
import { redactSecrets } from '../../shared/redactor';

export interface ManagedCapacityConfigInput {
  id?: string;
  authMode: Extract<AuthMode, 'openai-api' | 'gemini-api' | 'google-adc'>;
  displayLabel: string;
  ownerMachine: string;
  apiKey?: string;
  gcpProjectId?: string;
  spendingLimitUsd: number;
  maxConcurrency?: number;
  permittedProjectIds: string[];
  selectedModel?: string | null;
}

export async function validateAndSaveManagedCapacity(
  input: ManagedCapacityConfigInput
): Promise<ProviderConnection> {
  if (input.spendingLimitUsd <= 0) {
    throw new Error('Spending limit must be greater than $0.00 for organization capacity.');
  }

  const now = new Date().toISOString();
  const id = input.id ?? crypto.randomUUID();
  let encrypted: string;
  let availableModels: ProviderConnection['availableModels'] = [];

  if (input.authMode === 'openai-api') {
    if (!input.apiKey?.trim()) {
      throw new Error('An OpenAI API key is required for openai-api organization capacity.');
    }
    const res = await fetch('https://api.openai.com/v1/models', {
      headers: { Authorization: `Bearer ${input.apiKey.trim()}` }
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`OpenAI API verification failed (${res.status}): ${redactSecrets(txt)}`);
    }
    const json = (await res.json()) as { data?: Array<{ id: string }> };
    availableModels = (json.data ?? [])
      .slice(0, 25)
      .map((m) => ({ id: m.id, displayName: m.id }));
    encrypted = await encryptSecretPayload({ apiKey: input.apiKey.trim() });
  } else if (input.authMode === 'gemini-api') {
    if (!input.apiKey?.trim()) {
      throw new Error('A Gemini API key is required for gemini-api organization capacity.');
    }
    const res = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models',
      { headers: { 'x-goog-api-key': input.apiKey.trim() } }
    );
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Gemini API verification failed (${res.status}): ${redactSecrets(txt)}`);
    }
    await res.body?.cancel();
    const binary = (await discoverBinaries(await getOrCreateAppSettings())).antigravity;
    if (!binary) throw new Error('Install the Antigravity CLI before connecting Gemini workers.');
    availableModels = await getAcpModelCatalog(binary, { GEMINI_API_KEY: input.apiKey.trim(), AGY_ADC_AUTH: undefined, GOOGLE_API_KEY: undefined }, 'gemini-api-key');
    if (!availableModels.length) throw new Error('This credential did not advertise any Antigravity models.');
    encrypted = await encryptSecretPayload({ apiKey: input.apiKey.trim() });
  } else {
    // google-adc
    if (!input.gcpProjectId?.trim()) {
      throw new Error('A Google Cloud project ID is required for google-adc capacity.');
    }
    encrypted = await encryptSecretPayload({ gcpProjectId: input.gcpProjectId.trim() });
  }

  const conn: ProviderConnection = {
    id,
    provider: 'managed_api',
    authMode: input.authMode,
    accountIdentity:
      input.authMode === 'google-adc'
        ? `gcp:${input.gcpProjectId}`
        : input.authMode === 'gemini-api' ? 'gemini-key:' + crypto.createHash('sha256').update(input.apiKey!.trim()).digest('hex') : `org:${input.displayLabel}`,
    displayLabel: input.displayLabel,
    ownerMachine: input.ownerMachine,
    planTier: 'Organization Billed',
    status: 'connected',
    activeSessions: 0,
    maxConcurrency: Math.max(1, Math.min(10, Math.round(input.maxConcurrency ?? 1))),
    quota: null,
    rateLimitResetAt: null,
    permittedProjectIds: input.permittedProjectIds,
    spendingLimitUsd: input.spendingLimitUsd,
    spentUsd: 0,
    binaryPath: null,
    availableModels,
    selectedModel: input.selectedModel ?? null,
    lastCheckedAt: now,
    lastError: null
  };

  return storeManagedConnection(conn, encrypted);
}

export async function loadManagedCapacityEnv(
  connection: ProviderConnection
): Promise<NodeJS.ProcessEnv> {
  if (connection.spendingLimitUsd !== null && connection.spentUsd >= connection.spendingLimitUsd) {
    throw new Error(
      `Managed capacity "${connection.displayLabel}" reached spending limit ($${connection.spentUsd.toFixed(2)} / $${connection.spendingLimitUsd.toFixed(2)}).`
    );
  }

  const encoded = await loadConnectionSecret(connection.id);
  if (!encoded) {
    throw new Error(`No stored credentials found for organization connection "${connection.displayLabel}".`);
  }
  const secret = await decryptSecretPayload(encoded);
  if (connection.authMode === 'openai-api' && secret.apiKey) {
    return { OPENAI_API_KEY: secret.apiKey };
  }
  if (connection.authMode === 'gemini-api' && secret.apiKey) {
    return { GEMINI_API_KEY: secret.apiKey, GOOGLE_API_KEY: undefined, AGY_ADC_AUTH: undefined, GOOGLE_APPLICATION_CREDENTIALS: undefined };
  }
  if (connection.authMode === 'google-adc' && secret.gcpProjectId) {
    return { ...localProviderCredentials('google-adc'), GOOGLE_CLOUD_PROJECT: secret.gcpProjectId };
  }
  throw new Error(`Invalid stored credential payload for "${connection.displayLabel}".`);
}
