import type { ProjectRecord, ProviderConnection } from './types';

export function usesAntigravityRuntime(connection: ProviderConnection): boolean {
  return connection.provider === 'antigravity' || (connection.provider === 'managed_api' &&
    (connection.authMode === 'gemini-api' || connection.authMode === 'google-adc'));
}

export function isRepositoryWorker(project: ProjectRecord, connection: ProviderConnection): boolean {
  if (!usesAntigravityRuntime(connection) || !project.allowedProviders.includes(connection.provider)) return false;
  const mode = project.acceptanceConfig.antigravityWorkers;
  if (mode === 'managed_gemini' || mode === 'managed_adc') {
    return project.allowedProviders.includes('antigravity') && connection.provider === 'managed_api' &&
      connection.authMode === (mode === 'managed_gemini' ? 'gemini-api' : 'google-adc');
  }
  // Projects predating the worker selector may authorize only organization capacity.
  if (mode === undefined && !project.allowedProviders.includes('antigravity')) return true;
  return connection.provider === 'antigravity';
}
