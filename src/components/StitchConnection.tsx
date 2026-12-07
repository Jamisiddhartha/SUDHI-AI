import { useEffect, useState } from 'react';
import { ExternalLink, KeyRound, Plus, RefreshCw, Trash2 } from 'lucide-react';
import type { WorkspaceSnapshot } from '../../electron/shared/types';

export function StitchConnection({ snapshot }: { snapshot?: WorkspaceSnapshot }) {
  const [storedLegacy, setStoredLegacy] = useState<boolean | null>(null);
  const [legacyKey, setLegacyKey] = useState('');
  const [mode, setMode] = useState<'oauth_pkce' | 'api_key'>('oauth_pkce');
  const [clientId, setClientId] = useState(snapshot?.stitchOAuthApp?.clientId ?? '');
  const [clientSecret, setClientSecret] = useState('');
  const [showOAuthSetup, setShowOAuthSetup] = useState(!snapshot?.stitchOAuthApp?.configured);
  const [gcpProjectId, setGcpProjectId] = useState('');
  const [displayLabel, setDisplayLabel] = useState('');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [signingInBrowser, setSigningInBrowser] = useState(false);
  const [error, setError] = useState('');

  const accounts = snapshot?.stitchAccounts ?? [];
  const oauthApp = snapshot?.stitchOAuthApp ?? null;

  useEffect(() => {
    if (oauthApp?.clientId && !clientId) {
      setClientId(oauthApp.clientId);
    }
  }, [oauthApp?.clientId]);

  useEffect(() => {
    let active = true;
    window.sudhi
      .hasStitchKey()
      .then((value) => {
        if (active) setStoredLegacy(value);
      })
      .catch((err) => {
        if (active) setError(String(err));
      });
    return () => {
      active = false;
    };
  }, []);

  const handleSaveOAuthApp = async () => {
    if (!clientId.trim()) return;
    setBusy(true);
    setError('');
    try {
      await window.sudhi.saveStitchOAuthApp({
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim() || undefined
      });
      setClientSecret('');
      setShowOAuthSetup(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConnectOAuth = async (existing?: { id: string; email?: string | null; project?: string | null }) => {
    setBusy(true);
    setSigningInBrowser(true);
    setError('');
    try {
      await window.sudhi.connectStitchOAuth({
        accountId: existing?.id,
        gcpProjectId: existing?.project ?? (gcpProjectId.trim() || undefined),
        displayLabel: displayLabel.trim() || undefined,
        loginHint: existing?.email ?? null
      });
      setDisplayLabel('');
      setGcpProjectId('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSigningInBrowser(false);
      setBusy(false);
    }
  };

  const handleConnectApiKey = async () => {
    if (!apiKeyInput.trim()) return;
    setBusy(true);
    setError('');
    try {
      await window.sudhi.connectStitchApiKey({
        displayLabel: displayLabel.trim() || 'Google Stitch (API Key)',
        apiKey: apiKeyInput.trim(),
        gcpProjectId: gcpProjectId.trim() || null
      });
      setApiKeyInput('');
      setDisplayLabel('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const saveLegacy = async (value: string | null) => {
    setBusy(true);
    setError('');
    try {
      await window.sudhi.setStitchKey(value);
      setStoredLegacy(value !== null);
      setLegacyKey('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card design-card">
      <div className="section-label">
        <span>Google Stitch Accounts (OAuth PKCE & Keys)</span>
        <div className="tabs">
          <button
            type="button"
            className={`tab-btn btn-sm ${mode === 'oauth_pkce' ? 'active' : ''}`}
            onClick={() => setMode('oauth_pkce')}
          >
            Keyless Google OAuth
          </button>
          <button
            type="button"
            className={`tab-btn btn-sm ${mode === 'api_key' ? 'active' : ''}`}
            onClick={() => setMode('api_key')}
          >
            API Key
          </button>
        </div>
      </div>

      {/* Connected Stitch Accounts */}
      {accounts.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {accounts.map((acc) => (
            <div
              key={acc.id}
              className="card"
              style={{
                background: 'var(--bg-root)',
                padding: '8px 10px',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 12 }}>
                  {acc.displayLabel}{' '}
                  <span className="badge" style={{ marginLeft: 4 }}>
                    {acc.authMode === 'oauth_pkce' ? 'Google OAuth' : 'API Key'}
                  </span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  {acc.accountEmail ? `${acc.accountEmail} · ` : ''}
                  {acc.gcpProjectId ? `Project: ${acc.gcpProjectId}` : 'Default key credential'}
                </div>
                {acc.status === 'rate_limited' && (
                  <div style={{ fontSize: 11, color: '#fde68a', marginTop: 2 }}>
                    Stitch quota reached
                    {acc.rateLimitResetAt
                      ? ` · Next retry: ${new Date(acc.rateLimitResetAt).toLocaleTimeString()}`
                      : ''}
                  </div>
                )}
                {acc.status === 'needs_auth' && acc.lastError && (
                  <div style={{ fontSize: 11, color: '#fca5a5', marginTop: 2 }}>
                    {acc.lastError}
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span
                  className={`badge ${
                    acc.status === 'connected'
                      ? 'badge-success'
                      : acc.status === 'rate_limited'
                        ? 'badge-warn'
                        : 'badge-danger'
                  }`}
                >
                  {acc.status === 'needs_auth'
                    ? 'Needs sign-in'
                    : acc.status === 'rate_limited'
                      ? 'Quota reached'
                      : acc.status}
                </span>
                {acc.status === 'needs_auth' && acc.authMode === 'oauth_pkce' && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy}
                    onClick={() =>
                      handleConnectOAuth({
                        id: acc.id,
                        email: acc.accountEmail,
                        project: acc.gcpProjectId
                      })
                    }
                  >
                    <ExternalLink size={11} /> Reconnect Google Stitch
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={busy}
                  onClick={() => window.sudhi.removeStitchAccount(acc.id)}
                  title="Remove account"
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {mode === 'oauth_pkce' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11, color: 'var(--text-secondary)' }}>
            <span>
              {oauthApp?.configured
                ? `Desktop OAuth Client configured (${oauthApp.clientId?.slice(0, 18)}...)`
                : 'Step 1: Enter your Google Cloud Desktop OAuth Client ID (stored encrypted via OS Vault).'}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setShowOAuthSetup((v) => !v)}
            >
              {showOAuthSetup ? 'Hide OAuth App Config' : 'Configure OAuth App'}
            </button>
          </div>

          {showOAuthSetup && (
            <div className="card" style={{ background: 'var(--bg-root)', display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                    Google Desktop OAuth Client ID
                  </label>
                  <input
                    className="input mono"
                    placeholder="123456-abc.apps.googleusercontent.com"
                    value={clientId}
                    onChange={(e) => setClientId(e.target.value)}
                  />
                </div>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                    OAuth Client Secret (if issued by Google Cloud)
                  </label>
                  <input
                    className="input mono"
                    type="password"
                    autoComplete="off"
                    placeholder="Optional for pure PKCE desktop clients"
                    value={clientSecret}
                    onChange={(e) => setClientSecret(e.target.value)}
                  />
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={busy || !clientId.trim()}
                  onClick={handleSaveOAuthApp}
                >
                  Save Desktop OAuth App
                </button>
              </div>
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <div>
              <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                Google Cloud Project ID (with Stitch API enabled)
              </label>
              <input
                className="input mono"
                placeholder="my-stitch-gcp-project"
                value={gcpProjectId}
                onChange={(e) => setGcpProjectId(e.target.value)}
              />
            </div>
            <div>
              <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                Account Label (optional)
              </label>
              <input
                className="input"
                placeholder="Defaults to signed-in Google email"
                value={displayLabel}
                onChange={(e) => setDisplayLabel(e.target.value)}
              />
            </div>
          </div>

          <div className="design-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy || !gcpProjectId.trim() || !oauthApp?.configured}
              onClick={() => handleConnectOAuth()}
            >
              {accounts.length > 0 ? <Plus size={12} /> : <ExternalLink size={12} />}
              {accounts.length > 0 ? 'Add another account' : 'Connect Google Stitch'}
            </button>
            {signingInBrowser && (
              <>
                <span style={{ fontSize: 11, color: '#93c5fd' }}>
                  <RefreshCw size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  Complete Google sign-in in your browser...
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={() => window.sudhi.cancelStitchOAuth()}
                >
                  Cancel
                </button>
              </>
            )}
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <div>
              <label htmlFor="stitch-account-label" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                Account Label
              </label>
              <input
                id="stitch-account-label"
                className="input"
                placeholder="e.g. Work Stitch Key"
                value={displayLabel}
                onChange={(e) => setDisplayLabel(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor="stitch-account-key" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                Google Stitch API Key
              </label>
              <input
                id="stitch-account-key"
                className="input mono"
                type="password"
                autoComplete="off"
                placeholder="Paste Stitch key..."
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
              />
            </div>
          </div>
          <div className="design-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy || !apiKeyInput.trim()}
              onClick={handleConnectApiKey}
            >
              <KeyRound size={12} /> Save Stitch Account Key
            </button>
          </div>

          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 8 }}>
            <label htmlFor="stitch-key" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
              {storedLegacy ? 'Legacy machine Stitch key (optional fallback)' : 'Legacy machine Stitch key'}
            </label>
            <div className="design-actions" style={{ marginTop: 4 }}>
              <input
                id="stitch-key"
                className="input mono"
                style={{ flex: 1 }}
                type="password"
                autoComplete="off"
                value={legacyKey}
                onChange={(event) => setLegacyKey(event.target.value)}
              />
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy || !legacyKey.trim()}
                onClick={() => saveLegacy(legacyKey.trim())}
              >
                Save key
              </button>
              {storedLegacy && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => saveLegacy(null)}
                >
                  Remove saved key
                </button>
              )}
              <span role="status" style={{ fontSize: 11 }}>
                {storedLegacy === null ? '' : storedLegacy ? 'Legacy key stored' : 'Not set'}
              </span>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div role="alert" className="error-banner">
          {error}
        </div>
      )}
    </section>
  );
}
