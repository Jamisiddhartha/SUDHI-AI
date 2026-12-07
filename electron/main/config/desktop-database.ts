import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { app } from 'electron';
import dotenv from 'dotenv';
import { DatabaseUrlSchema, loadDatabaseEnv, persistDatabaseUrl, type EnvConfigResult } from './env';
import { decryptSecretPayload, encryptSecretPayload } from '../security/vault';

export async function saveDesktopDatabase(url: string, dir: string): Promise<void> {
  if (!app.isPackaged) { persistDatabaseUrl(url, dir); return; }
  const value = DatabaseUrlSchema.parse(url);
  const target = path.join(dir, 'database.vault');
  const tmp = target + '.' + crypto.randomUUID();
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(tmp, await encryptSecretPayload({ databaseUrl: value }), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, target);
  } finally { fs.rmSync(tmp, { force: true }); }
}

export async function loadDesktopDatabase(dir: string): Promise<EnvConfigResult> {
  if (!app.isPackaged) return loadDatabaseEnv(dir);
  const file = path.join(dir, 'database.vault');
  try {
    let value: string | undefined;
    if (fs.existsSync(file)) {
      value = (await decryptSecretPayload(fs.readFileSync(file, 'utf8'))).databaseUrl;
    } else {
      const previous = path.join(dir, '.env');
      value = process.env.DATABASE_URL || (fs.existsSync(previous) ? dotenv.parse(fs.readFileSync(previous)).DATABASE_URL : undefined);
      if (value) await saveDesktopDatabase(value, dir);
    }
    const parsed = DatabaseUrlSchema.safeParse(value);
    if (parsed.success) return { configured: true, databaseUrl: parsed.data, envFilePath: file, error: null };
  } catch { /* The setup screen allows replacing an unreadable per-user credential. */ }
  return { configured: false, databaseUrl: null, envFilePath: file, error: 'Configure the PostgreSQL connection for this Windows user.' };
}
