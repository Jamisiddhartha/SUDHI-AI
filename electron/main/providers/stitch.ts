import { getPool } from '../db/pool';
import { defaultTeamOwner } from '../db/repositories';
import { decryptSecretPayload, encryptSecretPayload } from '../security/vault';
import { saveStitchResource } from '../db/designs';
import type { DesignCandidate, StitchErrorKind } from '../../shared/design';
import { redactSecrets } from '../../shared/redactor';

import type { StitchAuthCredential } from './stitch-oauth';

export class StitchFailureError extends Error {
  readonly kind: StitchErrorKind;
  readonly retryAfterMs: number | null;
  readonly resetAt: string | null;
  readonly httpStatus: number | null;
  readonly userMessage: string;

  constructor(params: {
    kind: StitchErrorKind;
    userMessage: string;
    retryAfterMs?: number | null;
    resetAt?: string | null;
    httpStatus?: number | null;
  }) {
    super(params.userMessage);
    this.name = 'StitchFailureError';
    this.kind = params.kind;
    this.userMessage = params.userMessage;
    this.retryAfterMs = params.retryAfterMs ?? null;
    this.resetAt = params.resetAt ?? null;
    this.httpStatus = params.httpStatus ?? null;
  }
}

export function parseRetryAfterHeader(headerValue: string | null | undefined, nowMs = Date.now()): {
  retryAfterMs: number | null;
  resetAt: string | null;
} {
  if (!headerValue) return { retryAfterMs: null, resetAt: null };
  const trimmed = headerValue.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const ms = Math.max(0, Math.round(Number(trimmed) * 1000));
    if (!Number.isFinite(new Date(nowMs + ms).getTime())) return { retryAfterMs: null, resetAt: null };
    return {
      retryAfterMs: ms,
      resetAt: new Date(nowMs + ms).toISOString()
    };
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const delta = Math.max(0, dateMs - nowMs);
    return {
      retryAfterMs: delta,
      resetAt: new Date(dateMs).toISOString()
    };
  }
  return { retryAfterMs: null, resetAt: null };
}

function sanitizeStitchDetail(raw: string): string {
  // Strip any signed download URLs and redact potential credentials before displaying/persisting
  return redactSecrets(raw.replace(/https?:\/\/\S+/gi, '[redacted-url]')).slice(0, 400);
}

function extractRetryFromMetadata(error: unknown, message: string, nowMs = Date.now()): {
  retryAfterMs: number | null;
  resetAt: string | null;
} {
  const errObj = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>;
  if (typeof errObj.retryAfterMs === 'number' && Number.isFinite(errObj.retryAfterMs)) {
    const ms = Math.max(0, errObj.retryAfterMs);
    return { retryAfterMs: ms, resetAt: new Date(nowMs + ms).toISOString() };
  }
  if (typeof errObj.resetAt === 'string') {
    const parsed = Date.parse(errObj.resetAt);
    if (!Number.isNaN(parsed)) {
      return { retryAfterMs: Math.max(0, parsed - nowMs), resetAt: new Date(parsed).toISOString() };
    }
  }
  const headers = errObj.headers as { get?: (k: string) => string | null; [k: string]: unknown } | undefined;
  const headerVal =
    typeof headers?.get === 'function'
      ? headers.get('retry-after')
      : typeof headers?.['retry-after'] === 'string'
        ? headers['retry-after']
        : null;
  if (headerVal) {
    return parseRetryAfterHeader(headerVal, nowMs);
  }

  const isoMatch = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\b/.exec(message);
  if (isoMatch?.[1]) {
    const parsed = Date.parse(isoMatch[1]);
    if (!Number.isNaN(parsed)) {
      return { retryAfterMs: Math.max(0, parsed - nowMs), resetAt: new Date(parsed).toISOString() };
    }
  }

  const delayMatch =
    /(?:retry[-_ ]?after|retry[-_ ]?delay|try again in|wait)\s*[:=]?\s*"?(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?|m|min|minutes?)\b/i.exec(
      message
    );
  if (delayMatch?.[1]) {
    const amount = Number(delayMatch[1]);
    const unit = (delayMatch[2] ?? 's').toLowerCase();
    const mult = unit.startsWith('ms') || unit.startsWith('milli') ? 1 : unit.startsWith('m') ? 60000 : 1000;
    const ms = Math.max(0, Math.round(amount * mult));
    return { retryAfterMs: ms, resetAt: new Date(nowMs + ms).toISOString() };
  }

  return { retryAfterMs: null, resetAt: null };
}

export function classifyStitchError(error: unknown, nowMs = Date.now()): StitchFailureError {
  if (error instanceof StitchFailureError) return error;

  const errObj = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>;
  const rawMessage = error instanceof Error ? error.message : String(error ?? '');
  const code = typeof errObj.code === 'string' ? errObj.code : '';
  const numericCode =
    typeof errObj.code === 'number'
      ? errObj.code
      : typeof errObj.status === 'number'
        ? errObj.status
        : typeof errObj.statusCode === 'number'
          ? errObj.statusCode
          : null;

  const statusFromMsg = /\b(401|403|429|5\d\d)\b/.exec(rawMessage)?.[1];
  const httpStatus = numericCode ?? (statusFromMsg ? Number(statusFromMsg) : null);
  const lower = `${code} ${rawMessage}`.toLowerCase();
  const timing = extractRetryFromMetadata(error, rawMessage, nowMs);

  const keyRejected = code === 'AUTH_FAILED' || httpStatus === 401 ||
    /api[_ ]?key.*(?:invalid|expired|revoked|not valid)|revoked.*key|unauthenticated|invalid authentication|invalid_grant|oauth.*expired|token.*(?:expired|revoked|invalid)/.test(lower);
  if (keyRejected) return new StitchFailureError({
    kind: 'invalid_key', httpStatus, userMessage: 'Google Stitch needs your authorization again. Reconnect Google Stitch or check your credential.'
  });

  const shortWindow = /per[ _-]?(?:second|minute)|requests?\s*\/\s*(?:s|min)|too many requests|rate[-_ ]?limit exceeded/.test(lower);
  const allowance = /daily|weekly|monthly|per[ _-]?day|allowance|credits? (?:exhausted|depleted)|out of credits|insufficient quota/.test(lower);
  if (!shortWindow && (allowance || (httpStatus === 403 && /quota/.test(lower)))) {
    return new StitchFailureError({
      kind: 'quota_exhausted',
      httpStatus: httpStatus ?? 429,
      retryAfterMs: timing.retryAfterMs,
      resetAt: timing.resetAt,
      userMessage: timing.resetAt
        ? `Google Stitch allowance is exhausted until ${timing.resetAt}.`
        : 'Google Stitch usage allowance is exhausted. Waiting for confirmed reset or available capacity.'
    });
  }

  if (!shortWindow && (code === 'PERMISSION_DENIED' || httpStatus === 403)) {
    return new StitchFailureError({ kind: 'permission_denied', httpStatus,
      userMessage: 'Stitch denied access to this project or screen. Check the account permissions, then resume.' });
  }

  if (
    shortWindow || code === 'RATE_LIMITED' ||
    httpStatus === 429 ||
    /rate[- ]?limit|too many requests|throttl/.test(lower)
  ) {
    return new StitchFailureError({
      kind: 'rate_limit',
      httpStatus: httpStatus ?? 429,
      retryAfterMs: timing.retryAfterMs,
      resetAt: timing.resetAt,
      userMessage: timing.retryAfterMs
        ? `Google Stitch rate limited this request (HTTP 429). Waiting ${Math.ceil(timing.retryAfterMs / 1000)}s before retrying.`
        : 'Google Stitch rate limited this request (HTTP 429). Waiting before retrying.'
    });
  }

  // 3. Transient network / upstream 5xx / timeout failures
  if (
    (httpStatus !== null && httpStatus >= 500) ||
    /econnreset|econnrefused|enotfound|etimedout|eai_again|ehostunreach|fetch failed|network|socket hang up|timed out|timeout|service unavailable|bad gateway|gateway timeout/.test(
      lower
    )
  ) {
    return new StitchFailureError({
      kind: 'network',
      httpStatus,
      retryAfterMs: timing.retryAfterMs,
      resetAt: timing.resetAt,
      userMessage:
        'Temporary Google Stitch network or upstream failure' +
        (httpStatus ? ` (HTTP ${httpStatus})` : '') +
        '. Retrying automatically.'
    });
  }

  // 4. Unknown failure (preserve sanitized message)
  return new StitchFailureError({
    kind: 'unknown',
    httpStatus,
    userMessage:
      sanitizeStitchDetail(rawMessage) ||
      'Google Stitch could not generate or retrieve the design.'
  });
}

export async function hasStitchKey() {
  const result = await getPool().query('SELECT 1 FROM design_credentials WHERE owner_machine = $1', [
    defaultTeamOwner()
  ]);
  return Boolean(result.rowCount);
}

export async function setStitchKey(key: string | null) {
  const owner = defaultTeamOwner();
  if (key === null) {
    await getPool().query('DELETE FROM design_credentials WHERE owner_machine = $1', [owner]);
    return;
  }
  if (typeof key !== 'string' || !key.trim() || key.length > 4096) {
    throw new Error('Enter a valid Stitch API key.');
  }
  const { Stitch, StitchToolClient } = await import('@google/stitch-sdk');
  const client = new StitchToolClient({ apiKey: key.trim(), baseUrl: 'https://stitch.googleapis.com/mcp', timeout: 20000 });
  try {
    await new Stitch(client).projects();
  } catch (error) {
    const failure = classifyStitchError(error);
    throw new Error('Stitch key verification failed. ' + failure.userMessage);
  } finally {
    await client.close().catch(() => undefined);
  }
  const encrypted = await encryptSecretPayload({ key: key.trim() });
  await getPool().query(
    'INSERT INTO design_credentials VALUES ($1,$2) ON CONFLICT (owner_machine) DO UPDATE SET encrypted_payload = EXCLUDED.encrypted_payload',
    [owner, encrypted]
  );
}

export async function getStitchKey(): Promise<string> {
  const result = await getPool().query<{ encrypted_payload: string }>(
    'SELECT encrypted_payload FROM design_credentials WHERE owner_machine = $1',
    [defaultTeamOwner()]
  );
  const row = result.rows[0];
  if (!row) {
    throw new StitchFailureError({
      kind: 'invalid_key',
      userMessage: 'Add your Google Stitch API key in Connections to continue.'
    });
  }
  const key = (await decryptSecretPayload(row.encrypted_payload)).key;
  if (!key) {
    throw new StitchFailureError({
      kind: 'invalid_key',
      userMessage: 'Replace the saved Stitch API key in Connections.'
    });
  }
  return key;
}

export function trustedStitchAsset(value: string): URL {
  const url = new URL(value);
  const host = url.hostname;
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !(
      host === 'googleusercontent.com' ||
      host.endsWith('.googleusercontent.com') ||
      host === 'storage.googleapis.com' ||
      host === 'stitch.googleapis.com' ||
      host === 'contribution.usercontent.google.com'
    )
  ) {
    throw new Error('Stitch returned an unsupported asset address.');
  }
  return url;
}

async function downloadAsset(value: string, limit: number, signal: AbortSignal): Promise<Buffer> {
  let url = trustedStitchAsset(value);
  for (let hop = 0; hop < 4; hop++) {
    const response = await fetch(url, { signal, redirect: 'manual', credentials: 'omit' });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('Stitch returned an incomplete redirect.');
      url = trustedStitchAsset(new URL(location, url).href);
      continue;
    }
    if (!response.ok || !response.body) {
      const retryHeader = response.headers.get('retry-after');
      await response.body?.cancel();
      const timing = parseRetryAfterHeader(retryHeader);
      if (response.status === 401 || response.status === 403) {
        throw new StitchFailureError({
          kind: 'permission_denied',
          httpStatus: response.status,
          userMessage: 'Access to the Stitch download was denied. Resume to retrieve a fresh asset URL.'
        });
      }
      if (response.status === 429) {
        throw new StitchFailureError({
          kind: 'rate_limit',
          httpStatus: 429,
          retryAfterMs: timing.retryAfterMs,
          resetAt: timing.resetAt,
          userMessage: 'Google Stitch rate limited asset retrieval (HTTP 429).'
        });
      }
      if (response.status >= 500) {
        throw new StitchFailureError({
          kind: 'network',
          httpStatus: response.status,
          retryAfterMs: timing.retryAfterMs,
          resetAt: timing.resetAt,
          userMessage: `Google Stitch asset server failed (HTTP ${response.status}).`
        });
      }
      throw new Error(`Stitch asset download failed (HTTP ${response.status}).`);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value: bytes } = await reader.read();
        if (done) break;
        size += bytes.byteLength;
        if (size > limit) throw new Error('Stitch asset exceeds the design size limit.');
        chunks.push(bytes);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    return Buffer.concat(chunks);
  }
  throw new Error('Too many Stitch asset redirects.');
}

export async function generateStitchDesign(input: {
  key?: string;
  credential?: StitchAuthCredential;
  runId: string;
  brief: string;
  projectId: string | null;
  screenId: string | null;
  signal: AbortSignal;
}): Promise<DesignCandidate> {
  const { Stitch, StitchToolClient } = await import('@google/stitch-sdk');
  const client =
    input.credential?.authMode === 'oauth_pkce'
      ? new StitchToolClient({
          accessToken: input.credential.accessToken,
          projectId: input.credential.projectId ?? undefined,
          baseUrl: 'https://stitch.googleapis.com/mcp',
          timeout: 240000
        })
      : new StitchToolClient({
          apiKey: input.credential?.apiKey ?? input.key,
          baseUrl: 'https://stitch.googleapis.com/mcp',
          timeout: 240000
        });
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(300000)]);
  const abort = () => {
    void client.close().catch(() => undefined);
  };
  signal.throwIfAborted();
  signal.addEventListener('abort', abort, { once: true });
  try {
    const api = new Stitch(client);
    const project = input.projectId
      ? api.project(input.projectId)
      : await api.createProject('Sudhi ' + input.runId);
    if (!input.projectId) await saveStitchResource(input.runId, 'project', project.projectId);
    signal.throwIfAborted();
    // Each run has a dedicated Stitch project. Recover a completed screen if the previous reply was lost.
    const existing = input.screenId
      ? await project.getScreen(input.screenId)
      : input.projectId
        ? (await project.screens())[0]
        : undefined;
    signal.throwIfAborted();
    const screen = existing ?? (await project.generate(input.brief, 'DESKTOP'));
    if (!input.screenId) await saveStitchResource(input.runId, 'screen', screen.screenId);
    signal.throwIfAborted();
    const [htmlUrl, imageUrl] = await Promise.all([screen.getHtml(), screen.getImage()]);
    const [html, image] = await Promise.all([
      downloadAsset(htmlUrl, 180000, signal),
      downloadAsset(imageUrl, 5_000_000, signal)
    ]);
    const text = html.toString('utf8');
    if (!/<(?:html|body|main|div|section)\b/i.test(text)) {
      throw new Error('Stitch returned invalid HTML.');
    }
    const mime = image.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      ? 'image/png'
      : image[0] === 255 && image[1] === 216
        ? 'image/jpeg'
        : image.toString('ascii', 0, 4) === 'RIFF' && image.toString('ascii', 8, 12) === 'WEBP'
          ? 'image/webp'
          : null;
    if (!mime) throw new Error('Stitch returned an unsupported screenshot format.');
    return { html: text, screenshot: `data:${mime};base64,${image.toString('base64')}` };
  } catch (error) {
    signal.throwIfAborted();
    throw classifyStitchError(error);
  } finally {
    signal.removeEventListener('abort', abort);
    await client.close().catch(() => undefined);
  }
}
