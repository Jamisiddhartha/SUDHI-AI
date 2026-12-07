import { safeStorage } from 'electron';

export async function encryptSecretPayload(payload: Record<string, string>): Promise<string> {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    throw new Error(
      'OS credential encryption (Electron safeStorage) is unavailable. Refusing to store secrets in plaintext.'
    );
  }
  const json = JSON.stringify(payload);
  return (await safeStorage.encryptStringAsync(json)).toString('base64');
}

export async function decryptSecretPayload(encoded: string): Promise<Record<string, string>> {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    throw new Error(
      'OS credential encryption (Electron safeStorage) is unavailable. Cannot decrypt stored credentials.'
    );
  }
  const buf = Buffer.from(encoded, 'base64');
  const { result } = await safeStorage.decryptStringAsync(buf);
  return JSON.parse(result) as Record<string, string>;
}
