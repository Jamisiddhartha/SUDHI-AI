import crypto from 'node:crypto';
import http from 'node:http';
import { shell } from 'electron';
import { getPool } from '../db/pool';
import { defaultTeamOwner } from '../db/repositories';
import { decryptSecretPayload, encryptSecretPayload } from '../security/vault';
import type { StitchAccountRecord, StitchAuthMode, StitchOAuthAppInfo } from '../../shared/types';
import { redactSecrets } from '../../shared/redactor';

export interface StitchAuthCredential {
  accountId: string | null;
  authMode: StitchAuthMode;
  apiKey?: string;
  accessToken?: string;
  projectId?: string | null;
}

export class StitchOAuthError extends Error {
  readonly kind: 'invalid_key' | 'network' | 'permission_denied';
  readonly httpStatus: number | null;

  constructor(params: {
    kind: 'invalid_key' | 'network' | 'permission_denied';
    message: string;
    httpStatus?: number | null;
  }) {
    super(params.message);
    this.name = 'StitchOAuthError';
    this.kind = params.kind;
    this.httpStatus = params.httpStatus ?? null;
  }
}

interface StitchAccountRow {
  id: string;
  owner_machine: string;
  auth_mode: StitchAuthMode;
  account_email: string | null;
  display_label: string;
  gcp_project_id: string | null;
  oauth_client_id: string | null;
  status: StitchAccountRecord['status'];
  rate_limit_reset_at: Date | string | null;
  last_checked_at: Date | string | null;
  last_error: string | null;
  encrypted_payload: string;
}

function toOptIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapStitchAccount(row: StitchAccountRow): StitchAccountRecord {
  return {
    id: String(row.id),
    ownerMachine: String(row.owner_machine),
    authMode: row.auth_mode,
    accountEmail: row.account_email ?? null,
    displayLabel: String(row.display_label),
    gcpProjectId: row.gcp_project_id ?? null,
    oauthClientId: row.oauth_client_id ?? null,
    status: row.status,
    rateLimitResetAt: toOptIso(row.rate_limit_reset_at),
    lastCheckedAt: toOptIso(row.last_checked_at),
    lastError: row.last_error ?? null
  };
}

export async function getStitchOAuthAppInfo(owner = defaultTeamOwner()): Promise<StitchOAuthAppInfo> {
  const res = await getPool().query<{ client_id: string; encrypted_payload: string | null }>(
    'SELECT client_id, encrypted_payload FROM stitch_oauth_app_config WHERE owner_machine = $1',
    [owner]
  );
  const row = res.rows[0];
  if (row?.client_id) {
    return {
      configured: true,
      clientId: row.client_id,
      hasClientSecret: Boolean(row.encrypted_payload)
    };
  }
  const envClient = process.env.SUDHI_STITCH_OAUTH_CLIENT_ID?.trim() || null;
  return {
    configured: Boolean(envClient),
    clientId: envClient,
    hasClientSecret: Boolean(process.env.SUDHI_STITCH_OAUTH_CLIENT_SECRET?.trim())
  };
}

async function loadStitchOAuthClientCreds(owner = defaultTeamOwner()): Promise<{
  clientId: string;
  clientSecret?: string;
} | null> {
  const res = await getPool().query<{ client_id: string; encrypted_payload: string | null }>(
    'SELECT client_id, encrypted_payload FROM stitch_oauth_app_config WHERE owner_machine = $1',
    [owner]
  );
  const row = res.rows[0];
  if (row?.client_id) {
    let clientSecret: string | undefined;
    if (row.encrypted_payload) {
      const dec = await decryptSecretPayload(row.encrypted_payload);
      if (dec.clientSecret) clientSecret = dec.clientSecret;
    }
    return { clientId: row.client_id, clientSecret };
  }
  const envId = process.env.SUDHI_STITCH_OAUTH_CLIENT_ID?.trim();
  if (envId) {
    return {
      clientId: envId,
      clientSecret: process.env.SUDHI_STITCH_OAUTH_CLIENT_SECRET?.trim() || undefined
    };
  }
  return null;
}

export async function saveStitchOAuthAppConfig(input: {
  clientId: string;
  clientSecret?: string | null;
}): Promise<StitchOAuthAppInfo> {
  const trimmedId = input.clientId.trim();
  if (!trimmedId) {
    throw new Error('Enter a valid Google Desktop OAuth Client ID.');
  }
  const owner = defaultTeamOwner();
  const trimmedSecret = input.clientSecret?.trim() || '';
  const encrypted = trimmedSecret ? await encryptSecretPayload({ clientSecret: trimmedSecret }) : null;
  await getPool().query(
    `INSERT INTO stitch_oauth_app_config (owner_machine, client_id, encrypted_payload, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (owner_machine) DO UPDATE SET
       client_id = EXCLUDED.client_id,
       encrypted_payload = COALESCE(EXCLUDED.encrypted_payload, stitch_oauth_app_config.encrypted_payload),
       updated_at = NOW()`,
    [owner, trimmedId, encrypted]
  );
  return getStitchOAuthAppInfo(owner);
}

export async function listStitchAccounts(owner = defaultTeamOwner()): Promise<StitchAccountRecord[]> {
  const res = await getPool().query<StitchAccountRow>(
    `SELECT id, owner_machine, auth_mode, account_email, display_label, gcp_project_id,
            oauth_client_id, status, rate_limit_reset_at, last_checked_at, last_error
     FROM stitch_accounts
     WHERE owner_machine = $1
     ORDER BY created_at ASC`,
    [owner]
  );
  return res.rows.map(mapStitchAccount);
}

export async function getStitchAccountById(
  accountId: string,
  owner = defaultTeamOwner()
): Promise<StitchAccountRecord | null> {
  const res = await getPool().query<StitchAccountRow>(
    `SELECT id, owner_machine, auth_mode, account_email, display_label, gcp_project_id,
            oauth_client_id, status, rate_limit_reset_at, last_checked_at, last_error
     FROM stitch_accounts
     WHERE id = $1 AND owner_machine = $2`,
    [accountId, owner]
  );
  return res.rows[0] ? mapStitchAccount(res.rows[0]) : null;
}

export async function deleteStitchAccount(
  accountId: string,
  owner = defaultTeamOwner()
): Promise<void> {
  await getPool().query('DELETE FROM stitch_accounts WHERE id = $1 AND owner_machine = $2', [
    accountId,
    owner
  ]);
}

export async function updateStitchAccountStatus(
  accountId: string,
  patch: {
    status: StitchAccountRecord['status'];
    lastError?: string | null;
    rateLimitResetAt?: string | null;
  }
): Promise<void> {
  await getPool().query(
    `UPDATE stitch_accounts
     SET status = $2,
         last_error = $3,
         rate_limit_reset_at = $4,
         last_checked_at = NOW(),
         updated_at = NOW()
     WHERE id = $1`,
    [
      accountId,
      patch.status,
      patch.lastError ? redactSecrets(patch.lastError) : null,
      patch.rateLimitResetAt ?? null
    ]
  );
}

async function verifyStitchConnection(credential: StitchAuthCredential): Promise<void> {
  const { Stitch, StitchToolClient } = await import('@google/stitch-sdk');
  const client =
    credential.authMode === 'oauth_pkce'
      ? new StitchToolClient({
          accessToken: credential.accessToken,
          projectId: credential.projectId ?? undefined,
          baseUrl: 'https://stitch.googleapis.com/mcp',
          timeout: 20000
        })
      : new StitchToolClient({
          apiKey: credential.apiKey,
          baseUrl: 'https://stitch.googleapis.com/mcp',
          timeout: 20000
        });
  try {
    await new Stitch(client).projects();
  } finally {
    await client.close().catch(() => undefined);
  }
}

export async function saveStitchApiKeyAccount(input: {
  id?: string;
  displayLabel: string;
  apiKey: string;
  gcpProjectId?: string | null;
}): Promise<StitchAccountRecord> {
  const key = input.apiKey.trim();
  if (!key || key.length > 4096) {
    throw new Error('Enter a valid Google Stitch API key.');
  }
  const label = input.displayLabel.trim() || 'Google Stitch (API Key)';
  const gcpProjectId = input.gcpProjectId?.trim() || null;

  try {
    await verifyStitchConnection({ accountId: null, authMode: 'api_key', apiKey: key });
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    throw new Error(`Stitch API key verification failed: ${redactSecrets(raw)}`);
  }

  const owner = defaultTeamOwner();
  const id = input.id ?? crypto.randomUUID();
  const encrypted = await encryptSecretPayload({ apiKey: key });

  const res = await getPool().query<StitchAccountRow>(
    `INSERT INTO stitch_accounts (
       id, owner_machine, auth_mode, account_email, display_label, gcp_project_id,
       oauth_client_id, status, rate_limit_reset_at, last_checked_at, last_error, encrypted_payload
     ) VALUES ($1,$2,'api_key',NULL,$3,$4,NULL,'connected',NULL,NOW(),NULL,$5)
     ON CONFLICT (id) DO UPDATE SET
       auth_mode = 'api_key',
       display_label = EXCLUDED.display_label,
       gcp_project_id = EXCLUDED.gcp_project_id,
       status = 'connected',
       rate_limit_reset_at = NULL,
       last_checked_at = NOW(),
       last_error = NULL,
       encrypted_payload = EXCLUDED.encrypted_payload,
       updated_at = NOW()
     RETURNING *`,
    [id, owner, label, gcpProjectId, encrypted]
  );
  return mapStitchAccount(res.rows[0]!);
}

function decodeJwtEmail(idToken: string | undefined): string | null {
  if (!idToken) return null;
  const parts = idToken.split('.');
  if (parts.length < 2) return null;
  try {
    const json = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as {
      email?: string;
    };
    return typeof json.email === 'string' && json.email.includes('@') ? json.email : null;
  } catch {
    return null;
  }
}

async function fetchGoogleUserEmail(accessToken: string): Promise<string | null> {
  try {
    const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { email?: string };
    return typeof data.email === 'string' && data.email.includes('@') ? data.email : null;
  } catch {
    return null;
  }
}

const pendingOAuthFlows = new Map<string, () => void>();

export function cancelPendingStitchLogin(flowId = 'default'): void {
  const cancel = pendingOAuthFlows.get(flowId);
  if (cancel) {
    pendingOAuthFlows.delete(flowId);
    cancel();
  }
}

export async function connectStitchWithOAuth(input: {
  accountId?: string;
  gcpProjectId?: string;
  displayLabel?: string;
  loginHint?: string | null;
  flowKey?: string;
  openExternalUrl?: (url: string) => Promise<void> | void;
}): Promise<StitchAccountRecord> {
  const owner = defaultTeamOwner();
  let existingEmail: string | null = input.loginHint ?? null;
  let gcpProjectId = (input.gcpProjectId ?? '').trim();
  if (input.accountId) {
    const cur = await getStitchAccountById(input.accountId, owner);
    if (!existingEmail) existingEmail = cur?.accountEmail ?? null;
    if (!gcpProjectId && cur?.gcpProjectId) gcpProjectId = cur.gcpProjectId;
  }
  if (!gcpProjectId) {
    throw new Error('Enter a Google Cloud Project ID (with Stitch API enabled) before connecting.');
  }

  const appCreds = await loadStitchOAuthClientCreds(owner);
  if (!appCreds?.clientId) {
    throw new Error(
      'Configure your Google Desktop OAuth Client ID in Workers -> Google Stitch first.'
    );
  }

  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const expectedState = crypto.randomBytes(16).toString('hex');

  const flowKey = input.flowKey ?? input.accountId ?? 'new-stitch-oauth';
  cancelPendingStitchLogin(flowKey);

  const { code, redirectUri } = await new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
    let settled = false;
    let boundRedirectUri = '';
    const server = http.createServer((req, res) => {
      if (!req.url) {
        res.writeHead(400);
        res.end('Bad request');
        return;
      }
      const reqUrl = new URL(req.url, 'http://127.0.0.1');
      if (reqUrl.pathname !== '/callback') {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const returnedState = reqUrl.searchParams.get('state');
      const authError = reqUrl.searchParams.get('error');
      const authCode = reqUrl.searchParams.get('code');

      if (returnedState !== expectedState) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h2>Invalid OAuth state.</h2><p>Return to Sudhi AI and try again.</p>');
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error('Google sign-in returned an invalid state token.'));
        }
        return;
      }
      if (authError || !authCode) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          `<h2>Google authorization was not completed.</h2><p>${authError ? redactSecrets(authError) : 'Missing code.'}</p>`
        );
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(`Google sign-in cancelled or failed (${authError || 'missing code'}).`));
        }
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><body style="font-family:system-ui;padding:32px;background:#0f172a;color:#e2e8f0"><h2>Google Stitch connected</h2><p>You can close this tab and return to Sudhi AI.</p></body></html>'
      );
      if (!settled) {
        settled = true;
        cleanup();
        resolve({ code: authCode, redirectUri: boundRedirectUri });
      }
    });

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error('Google Stitch sign-in timed out after 3 minutes.'));
      }
    }, 180_000);

    const cleanup = () => {
      clearTimeout(timeout);
      pendingOAuthFlows.delete(flowKey);
      try {
        server.close();
      } catch {
        // Ignore close race
      }
    };

    pendingOAuthFlows.set(flowKey, () => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error('Google Stitch sign-in was cancelled.'));
      }
    });

    server.listen(0, '127.0.0.1', async () => {
      try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          throw new Error('Could not bind local OAuth callback port.');
        }
        boundRedirectUri = `http://127.0.0.1:${addr.port}/callback`;
        const params = new URLSearchParams({
          client_id: appCreds.clientId,
          redirect_uri: boundRedirectUri,
          response_type: 'code',
          scope: 'https://www.googleapis.com/auth/cloud-platform openid email profile',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          access_type: 'offline',
          prompt: 'consent select_account',
          state: expectedState
        });
        if (existingEmail) {
          params.set('login_hint', existingEmail);
        }
        const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
        if (input.openExternalUrl) {
          await input.openExternalUrl(authUrl);
        } else {
          await shell.openExternal(authUrl);
        }
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });

    server.on('error', (err) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    });
  });

  const tokenParams = new URLSearchParams({
    client_id: appCreds.clientId,
    code,
    code_verifier: verifier,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri
  });
  if (appCreds.clientSecret) {
    tokenParams.set('client_secret', appCreds.clientSecret);
  }

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: tokenParams.toString(),
    signal: AbortSignal.timeout(20000)
  });

  const tokenJson = (await tokenRes.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    id_token?: string;
    error?: string;
    error_description?: string;
  };
  if (!tokenRes.ok || !tokenJson.access_token) {
    throw new Error(
      `Google OAuth token exchange failed: ${redactSecrets(tokenJson.error_description || tokenJson.error || `HTTP ${tokenRes.status}`)}`
    );
  }

  const accessToken = tokenJson.access_token;
  let refreshToken = tokenJson.refresh_token ?? '';
  if (!refreshToken && input.accountId) {
    const prev = await getPool().query<{ encrypted_payload: string }>(
      'SELECT encrypted_payload FROM stitch_accounts WHERE id = $1 AND owner_machine = $2',
      [input.accountId, owner]
    );
    if (prev.rows[0]?.encrypted_payload) {
      refreshToken = (await decryptSecretPayload(prev.rows[0].encrypted_payload)).refreshToken ?? '';
    }
  }
  if (!refreshToken) {
    throw new Error(
      'Google did not return an offline refresh token. Remove app consent in Google Account Security and sign in again.'
    );
  }

  const expiresAt = Date.now() + Math.max(60, Number(tokenJson.expires_in ?? 3600)) * 1000;
  const email =
    decodeJwtEmail(tokenJson.id_token) ??
    (await fetchGoogleUserEmail(accessToken)) ??
    existingEmail;

  try {
    await verifyStitchConnection({
      accountId: null,
      authMode: 'oauth_pkce',
      accessToken,
      projectId: gcpProjectId
    });
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Signed into Google (${email ?? 'account'}), but Google Stitch verification failed for project "${gcpProjectId}": ${redactSecrets(raw)}`
    );
  }

  let targetId = input.accountId;
  if (!targetId && email) {
    const match = await getPool().query<{ id: string }>(
      'SELECT id FROM stitch_accounts WHERE owner_machine = $1 AND account_email = $2 AND gcp_project_id = $3 LIMIT 1',
      [owner, email, gcpProjectId]
    );
    targetId = match.rows[0]?.id;
  }
  targetId = targetId ?? crypto.randomUUID();

  const label = input.displayLabel?.trim() || email || `Google Stitch (${gcpProjectId})`;
  const encryptedPayload = await encryptSecretPayload({
    refreshToken,
    accessToken,
    expiresAt: String(expiresAt),
    ...(appCreds.clientSecret ? { clientSecret: appCreds.clientSecret } : {})
  });

  const saved = await getPool().query<StitchAccountRow>(
    `INSERT INTO stitch_accounts (
       id, owner_machine, auth_mode, account_email, display_label, gcp_project_id,
       oauth_client_id, status, rate_limit_reset_at, last_checked_at, last_error, encrypted_payload
     ) VALUES ($1,$2,'oauth_pkce',$3,$4,$5,$6,'connected',NULL,NOW(),NULL,$7)
     ON CONFLICT (id) DO UPDATE SET
       auth_mode = 'oauth_pkce',
       account_email = COALESCE(EXCLUDED.account_email, stitch_accounts.account_email),
       display_label = EXCLUDED.display_label,
       gcp_project_id = EXCLUDED.gcp_project_id,
       oauth_client_id = EXCLUDED.oauth_client_id,
       status = 'connected',
       rate_limit_reset_at = NULL,
       last_checked_at = NOW(),
       last_error = NULL,
       encrypted_payload = EXCLUDED.encrypted_payload,
       updated_at = NOW()
     RETURNING *`,
    [targetId, owner, email, label, gcpProjectId, appCreds.clientId, encryptedPayload]
  );

  return mapStitchAccount(saved.rows[0]!);
}

const pendingTokenRefreshes = new Map<string, Promise<StitchAuthCredential>>();

export async function resolveStitchAccountCredential(
  accountId: string,
  owner = defaultTeamOwner()
): Promise<StitchAuthCredential> {
  const inflight = pendingTokenRefreshes.get(accountId);
  if (inflight) return inflight;

  const task = (async (): Promise<StitchAuthCredential> => {
    const res = await getPool().query<StitchAccountRow>(
      'SELECT * FROM stitch_accounts WHERE id = $1 AND owner_machine = $2',
      [accountId, owner]
    );
    const row = res.rows[0];
    if (!row) {
      throw new StitchOAuthError({
        kind: 'invalid_key',
        message: 'Assigned Google Stitch account no longer exists. Connect or select a Stitch account.'
      });
    }

    const secret = await decryptSecretPayload(row.encrypted_payload);
    if (row.auth_mode === 'api_key') {
      if (!secret.apiKey) {
        await updateStitchAccountStatus(accountId, {
          status: 'needs_auth',
          lastError: 'Stored Stitch API key is empty.'
        });
        throw new StitchOAuthError({
          kind: 'invalid_key',
          message: 'Saved Stitch API key is missing. Replace it or reconnect.'
        });
      }
      return {
        accountId,
        authMode: 'api_key',
        apiKey: secret.apiKey,
        projectId: row.gcp_project_id
      };
    }

    const expiresAtMs = Number(secret.expiresAt ?? 0);
    if (secret.accessToken && Number.isFinite(expiresAtMs) && expiresAtMs > Date.now() + 60_000) {
      return {
        accountId,
        authMode: 'oauth_pkce',
        accessToken: secret.accessToken,
        projectId: row.gcp_project_id
      };
    }

    if (!secret.refreshToken) {
      await updateStitchAccountStatus(accountId, {
        status: 'needs_auth',
        lastError: 'Google authorization is missing a refresh token. Reconnect Google Stitch.'
      });
      throw new StitchOAuthError({
        kind: 'invalid_key',
        message: 'Reconnect Google Stitch in Sudhi to authorize again.'
      });
    }

    const appCreds = await loadStitchOAuthClientCreds(owner);
    const clientId = row.oauth_client_id || appCreds?.clientId;
    const clientSecret = secret.clientSecret || appCreds?.clientSecret;
    if (!clientId) {
      await updateStitchAccountStatus(accountId, {
        status: 'needs_auth',
        lastError: 'Google OAuth Client ID is missing.'
      });
      throw new StitchOAuthError({
        kind: 'invalid_key',
        message: 'Configure your Google Desktop OAuth Client ID in Workers and reconnect.'
      });
    }

    const body = new URLSearchParams({
      client_id: clientId,
      refresh_token: secret.refreshToken,
      grant_type: 'refresh_token'
    });
    if (clientSecret) body.set('client_secret', clientSecret);

    let tokenRes: Response;
    try {
      tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(20000)
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new StitchOAuthError({
        kind: 'network',
        message: `Temporary network failure renewing Google Stitch authorization: ${redactSecrets(msg)}`
      });
    }

    const json = (await tokenRes.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };

    if (!tokenRes.ok || !json.access_token) {
      const errCode = (json.error || '').toLowerCase();
      const authFailed =
        tokenRes.status === 400 ||
        tokenRes.status === 401 ||
        /invalid_grant|unauthorized_client|invalid_client|revoked|expired/.test(errCode);

      if (authFailed) {
        const sanitized = 'Google Stitch needs your authorization again. Reconnect Google Stitch.';
        const clearedPayload = await encryptSecretPayload({
          ...(clientSecret ? { clientSecret } : {})
        });
        await getPool().query(
          `UPDATE stitch_accounts
           SET status = 'needs_auth',
               last_error = $2,
               last_checked_at = NOW(),
               encrypted_payload = $3,
               updated_at = NOW()
           WHERE id = $1`,
          [accountId, sanitized, clearedPayload]
        );
        throw new StitchOAuthError({
          kind: 'invalid_key',
          httpStatus: tokenRes.status,
          message: sanitized
        });
      }

      throw new StitchOAuthError({
        kind: 'network',
        httpStatus: tokenRes.status,
        message: `Temporary Google token endpoint failure (HTTP ${tokenRes.status}). Retrying automatically.`
      });
    }

    const freshAccess = json.access_token;
    const freshRefresh = json.refresh_token || secret.refreshToken;
    const nextExp = Date.now() + Math.max(60, Number(json.expires_in ?? 3600)) * 1000;
    const nextPayload = await encryptSecretPayload({
      refreshToken: freshRefresh,
      accessToken: freshAccess,
      expiresAt: String(nextExp),
      ...(clientSecret ? { clientSecret } : {})
    });
    await getPool().query(
      `UPDATE stitch_accounts
       SET status = 'connected',
           last_error = NULL,
           last_checked_at = NOW(),
           encrypted_payload = $2,
           updated_at = NOW()
       WHERE id = $1`,
      [accountId, nextPayload]
    );

    return {
      accountId,
      authMode: 'oauth_pkce',
      accessToken: freshAccess,
      projectId: row.gcp_project_id
    };
  })().finally(() => {
    pendingTokenRefreshes.delete(accountId);
  });

  pendingTokenRefreshes.set(accountId, task);
  return task;
}
