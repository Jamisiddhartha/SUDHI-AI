import fs from 'node:fs';
import path from 'node:path';
import type { AppSettings, AuthMode } from '../../shared/types';

export function workerEnvironment(overrides?: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  const desktopOnly = new Set(['DATABASE_URL', 'PGPASSWORD', 'STITCH_API_KEY', 'STITCH_ACCESS_TOKEN']);
  const providerOnly = new Set(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
    'OPENAI_API_KEY', 'CODEX_API_KEY', 'AGY_ADC_AUTH', 'CLOUDSDK_AUTH_ACCESS_TOKEN']);
  for (const [key, value] of Object.entries(process.env)) {
    const name = key.toUpperCase();
    if (value !== undefined && !desktopOnly.has(name) && !providerOnly.has(name)) env[key] = value;
  }
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value !== undefined && !desktopOnly.has(key.toUpperCase())) env[key] = value;
  }
  return env;
}

export function localProviderCredentials(mode?: AuthMode): NodeJS.ProcessEnv {
  if (mode === 'agent-platform' || mode === 'google-adc') return {
    GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
    AGY_ADC_AUTH: process.env.AGY_ADC_AUTH,
    CLOUDSDK_AUTH_ACCESS_TOKEN: process.env.CLOUDSDK_AUTH_ACCESS_TOKEN
  };
  if (mode === 'gemini-api-key') return { GEMINI_API_KEY: process.env.GEMINI_API_KEY, GOOGLE_API_KEY: process.env.GOOGLE_API_KEY };
  if (mode === 'apiKey') return { OPENAI_API_KEY: process.env.OPENAI_API_KEY, CODEX_API_KEY: process.env.CODEX_API_KEY };
  return {};
}

export function assertPathInsideRoot(targetPath: string, allowedRoot: string): string {
  const resolvedRoot = fs.existsSync(allowedRoot)
    ? fs.realpathSync(allowedRoot)
    : path.resolve(allowedRoot);

  const candidate = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(resolvedRoot, targetPath);

  const missing: string[] = [];
  let ancestor = candidate;
  let resolvedAncestor: string;
  while (true) {
    try {
      resolvedAncestor = fs.realpathSync(ancestor);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      try {
        fs.lstatSync(ancestor);
        throw new Error(`Workspace path has an unresolved link: "${ancestor}"`);
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError;
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      missing.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
  const resolvedTarget = path.join(resolvedAncestor, ...missing);
  const rel = path.relative(resolvedRoot, resolvedTarget);

  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(
      `Security policy blocked access outside assigned workspace "${resolvedRoot}": "${targetPath}"`
    );
  }
  return resolvedTarget;
}

export function assertAttachmentOutsideOrReadOnly(
  attachmentPath: string,
  repoRoot: string
): { insideRepo: boolean; resolvedAttachment: string } {
  const resolvedRepo = fs.existsSync(repoRoot)
    ? fs.realpathSync(repoRoot)
    : path.resolve(repoRoot);
  const resolvedAttachment = fs.existsSync(attachmentPath)
    ? fs.realpathSync(attachmentPath)
    : path.resolve(attachmentPath);

  const rel = path.relative(resolvedRepo, resolvedAttachment);
  const insideRepo = !rel.startsWith('..') && !path.isAbsolute(rel);
  return { insideRepo, resolvedAttachment };
}

export function evaluateCommandSafety(
  command: string,
  settings: AppSettings
): { allowed: boolean; requiresApproval: boolean; matchedRule: string | null } {
  const normalized = command.trim().toLowerCase();
  for (const rule of settings.commandDenylist) {
    const pattern = rule.trim().toLowerCase();
    if (!pattern) continue;
    if (normalized.includes(pattern)) {
      return {
        allowed: false,
        requiresApproval: false,
        matchedRule: rule
      };
    }
  }
  return {
    allowed: true,
    requiresApproval: settings.requireCommandApproval,
    matchedRule: null
  };
}
