import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

export const DatabaseUrlSchema = z
  .string()
  .trim()
  .min(1, 'DATABASE_URL cannot be empty')
  .refine(
    (val) => val.startsWith('postgresql://') || val.startsWith('postgres://'),
    'DATABASE_URL must begin with postgresql:// or postgres://'
  );

export interface EnvConfigResult {
  configured: boolean;
  databaseUrl: string | null;
  envFilePath: string;
  error: string | null;
}

export function resolveEnvFilePath(customDir?: string): string {
  const baseDir = customDir ?? process.cwd();
  return path.join(baseDir, '.env');
}

export function loadDatabaseEnv(customDir?: string): EnvConfigResult {
  const envFilePath = resolveEnvFilePath(customDir);
  if (fs.existsSync(envFilePath)) {
    dotenv.config({ path: envFilePath, override: true });
  }

  const raw = process.env.DATABASE_URL;
  if (!raw) {
    return {
      configured: false,
      databaseUrl: null,
      envFilePath,
      error: `DATABASE_URL is not set. Add it to ${envFilePath} or configure it in Sudhi AI.`
    };
  }

  const parsed = DatabaseUrlSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      configured: false,
      databaseUrl: null,
      envFilePath,
      error: parsed.error.issues[0]?.message ?? 'Invalid DATABASE_URL'
    };
  }

  return {
    configured: true,
    databaseUrl: parsed.data,
    envFilePath,
    error: null
  };
}

export function persistDatabaseUrl(databaseUrl: string, customDir?: string): string {
  const validated = DatabaseUrlSchema.parse(databaseUrl);
  const envFilePath = resolveEnvFilePath(customDir);
  const lines = fs.existsSync(envFilePath)
    ? fs.readFileSync(envFilePath, 'utf8').split(/\r?\n/)
    : [];

  let updated = false;
  const nextLines = lines
    .filter((line, idx) => !(idx === lines.length - 1 && line === ''))
    .map((line) => {
      if (/^\s*DATABASE_URL\s*=/.test(line)) {
        updated = true;
        return `DATABASE_URL="${validated}"`;
      }
      return line;
    });

  if (!updated) {
    nextLines.push(`DATABASE_URL="${validated}"`);
  }

  fs.mkdirSync(path.dirname(envFilePath), { recursive: true });
  fs.writeFileSync(envFilePath, nextLines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
  process.env.DATABASE_URL = validated;
  return envFilePath;
}
