import { safeStorage } from 'electron';

export function encryptSecretPayload(payload: Record<string, string>): string {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error(
      'OS credential encryption (Electron safeStorage) is unavailable. Refusing to store secrets in plaintext.'
    );
  }
  const json = JSON.stringify(payload);
  return safeStorage.encryptString(json).toString('base64');
}

export function decryptSecretPayload(encoded: string): Record<string, string> {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error(
      'OS credential encryption (Electron safeStorage) is unavailable. Cannot decrypt stored credentials.'
    );
  }
  const buf = Buffer.from(encoded, 'base64');
  const json = safeStorage.decryptString(buf);
  return JSON.parse(json) as Record<string, string>;
}
