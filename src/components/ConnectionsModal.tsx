import React, { useState } from 'react';
import { RefreshCw, X, LogOut, KeyRound, CheckCircle2, AlertCircle, Server } from 'lucide-react';
import type { AppSettings, AuthMode, WorkspaceSnapshot } from '../../electron/shared/types';
import { usesAntigravityRuntime } from '../../electron/shared/provider-roles';

import { StitchConnection } from './StitchConnection';

export const ConnectionsModal: React.FC<{
  snapshot: WorkspaceSnapshot;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onConnectAntigravity: (
    authMode: 'oauth-personal' | 'oauth-business' | 'gemini-api-key' | 'agent-platform',
    triggerLogin: boolean
  ) => Promise<void>;
  onConnectCodex: (
    authMode: 'chatgpt' | 'chatgptDeviceCode' | 'apiKey',
    apiKey?: string,
    triggerLogin?: boolean
  ) => Promise<{ authUrl?: string; verificationUrl?: string; userCode?: string } | void>;
  onConnectManaged: (input: {
    authMode: 'openai-api' | 'gemini-api' | 'google-adc';
    displayLabel: string;
    apiKey?: string;
    gcpProjectId?: string;
    spendingLimitUsd: number;
    maxConcurrency?: number;
    permittedProjectIds: string[];
  }) => Promise<void>;
  onCancelLogin: (id: string) => Promise<void>;
  onSignOut: (id: string) => Promise<void>;
  onUpdateModel: (id: string, model: string) => Promise<void>;
  onUpdateMaxConcurrency: (id: string, maxConcurrency: number) => Promise<void>;
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onStartTeamServer: (port?: number) => Promise<void>;
  onStopTeamServer: () => Promise<void>;
}> = ({
  snapshot,
  onClose,
  onRefresh,
  onConnectAntigravity,
  onConnectCodex,
  onConnectManaged,
  onCancelLogin,
  onSignOut,
  onUpdateModel,
  onUpdateMaxConcurrency,
  onSaveSettings,
  onStartTeamServer,
  onStopTeamServer
}) => {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [agyAuthMode, setAgyAuthMode] = useState<
    'oauth-personal' | 'oauth-business' | 'gemini-api-key' | 'agent-platform'
  >('oauth-personal');
  const [codexAuthMode, setCodexAuthMode] = useState<'chatgpt' | 'chatgptDeviceCode' | 'apiKey'>(
    'chatgpt'
  );
  const [codexPersonalKey, setCodexPersonalKey] = useState('');
  const [teamPort, setTeamPort] = useState('0');
  const [codexChallenge, setCodexChallenge] = useState<{
    authUrl?: string;
    verificationUrl?: string;
    userCode?: string;
  } | null>(null);

  // Organization capacity form
  const [orgMode, setOrgMode] = useState<'openai-api' | 'gemini-api' | 'google-adc'>('gemini-api');
  const [orgLabel, setOrgLabel] = useState('');
  const [orgSecret, setOrgSecret] = useState('');
  const [orgLimit, setOrgLimit] = useState('50');
  const [orgWorkers, setOrgWorkers] = useState('5');
  const [orgProjectIds, setOrgProjectIds] = useState<string[]>(
    snapshot.activeProject ? [snapshot.activeProject.id] : []
  );

  // Runtime CLI settings form
  const [agyPath, setAgyPath] = useState(
    snapshot.settings.antigravityCliPath ?? snapshot.discovered.antigravity ?? ''
  );
  const [codexPath, setCodexPath] = useState(
    snapshot.settings.codexCliPath ?? snapshot.discovered.codex ?? ''
  );
  const [browserPath, setBrowserPath] = useState(
    snapshot.settings.browserExecutablePath ?? snapshot.discovered.browser ?? ''
  );
  const [maxParallel, setMaxParallel] = useState(String(snapshot.settings.maxParallelTasks));
  const [ownerName, setOwnerName] = useState(snapshot.settings.teamOwnerName);
  const [requireCmdApproval, setRequireCmdApproval] = useState(
    snapshot.settings.requireCommandApproval
  );

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card">
        <div className="pane-header">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15 }}>
                Workers, Capacity & Engine Connections
              </div>
              <div style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
                Antigravity plans and implements repository changes. Connect ChatGPT and Google Stitch for design previews.
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-sm" disabled={busy} onClick={() => runAction(onRefresh)}>
              <RefreshCw size={13} /> Refresh Status
            </button>
            <button className="btn btn-sm" onClick={onClose}>
              <X size={14} /> Close
            </button>
          </div>
        </div>

        <div className="pane-scroll">
          {/* Worker Pool Summary */}
          {(() => {
            const totalSlots = snapshot.connections
              .filter((c) => c.status === 'connected' && usesAntigravityRuntime(c))
              .reduce((acc, c) => acc + Math.min(10, c.maxConcurrency ?? 1), 0);
            const activeSlots = snapshot.connections.filter(usesAntigravityRuntime).reduce((acc, c) => acc + Math.max(0, c.activeSessions), 0);
            const readySlots = Math.max(0, totalSlots - activeSlots);
            const attentionCnt = snapshot.connections.filter((c) =>
              ['needs_auth', 'rate_limited', 'error', 'cli_missing'].includes(c.status)
            ).length;
            return (
              <div className="card" style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 10 }}>
                <div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Configured Slots</div>
                  <div style={{ fontSize: 18, fontWeight: 700 }}>{totalSlots}</div>
                </div>
                <div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Active Now</div>
                  <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--accent)' }}>{activeSlots}</div>
                </div>
                <div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Ready Idle</div>
                  <div style={{ fontSize: 18, fontWeight: 700, color: '#86efac' }}>{readySlots}</div>
                </div>
                <div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Needs Attention</div>
                  <div style={{ fontSize: 18, fontWeight: 700, color: attentionCnt > 0 ? '#fcd34d' : 'var(--text-secondary)' }}>{attentionCnt}</div>
                </div>
              </div>
            );
          })()}
          <StitchConnection snapshot={snapshot} />
          {err && <div className="error-banner">{err}</div>}

          {codexChallenge && (
            <div className="warn-banner">
              <div style={{ fontWeight: 700 }}>Complete ChatGPT / Codex Sign-In in Browser</div>
              {codexChallenge.userCode && (
                <div>
                  Device Code: <strong className="mono">{codexChallenge.userCode}</strong>
                </div>
              )}
              {(codexChallenge.authUrl || codexChallenge.verificationUrl) && (
                <div className="mono" style={{ fontSize: 11, wordBreak: 'break-all', marginTop: 4 }}>
                  {codexChallenge.authUrl ?? codexChallenge.verificationUrl}
                </div>
              )}
            </div>
          )}

          {/* Action bar */}
          <div className="card" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                Google Antigravity Auth Mode
              </label>
              <div style={{ display: 'flex', gap: 6 }}>
                <select
                  className="select"
                  value={agyAuthMode}
                  onChange={(e) => setAgyAuthMode(e.target.value as typeof agyAuthMode)}
                >
                  <option value="oauth-personal">Google Account (OAuth Personal)</option>
                  <option value="oauth-business">Gemini Enterprise (OAuth Business)</option>
                  <option value="gemini-api-key">Gemini API Key (ACP Auth)</option>
                  <option value="agent-platform">Enterprise Agent Platform (ADC)</option>
                </select>
                <button
                  className="btn btn-primary"
                  style={{ whiteSpace: 'nowrap' }}
                  disabled={busy}
                  onClick={() => runAction(() => onConnectAntigravity(agyAuthMode, true))}
                >
                  Connect Antigravity
                </button>
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                ChatGPT / OpenAI Codex design previews
              </label>
              <div style={{ display: 'flex', gap: 6 }}>
                <select
                  className="select"
                  value={codexAuthMode}
                  onChange={(e) => setCodexAuthMode(e.target.value as typeof codexAuthMode)}
                >
                  <option value="chatgpt">ChatGPT Browser OAuth</option>
                  <option value="chatgptDeviceCode">ChatGPT Device Code</option>
                  <option value="apiKey">Codex API Key</option>
                </select>
                <button
                  className="btn btn-primary"
                  style={{ whiteSpace: 'nowrap' }}
                  disabled={busy || (codexAuthMode === 'apiKey' && !codexPersonalKey.trim())}
                  onClick={() =>
                    runAction(async () => {
                      const res = await onConnectCodex(
                        codexAuthMode,
                        codexAuthMode === 'apiKey' ? codexPersonalKey.trim() : undefined,
                        true
                      );
                      if (res) setCodexChallenge(res);
                      setCodexPersonalKey('');
                    })
                  }
                >
                  Connect Codex
                </button>
              </div>
              {codexAuthMode === 'apiKey' && (
                <input
                  className="input mono"
                  type="password"
                  placeholder="Enter OpenAI API key for Codex CLI..."
                  value={codexPersonalKey}
                  onChange={(e) => setCodexPersonalKey(e.target.value)}
                />
              )}
            </div>
          </div>

          {/* Connected accounts */}
          <div>
            <div className="section-label">Connected Workers, Quota & Concurrency</div>
            {snapshot.connections.length === 0 ? (
              <div className="card" style={{ color: 'var(--text-muted)' }}>
                No workers connected yet. Add an interactive sign-in above or an automatic multi-worker API pool below.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {snapshot.connections.map((c) => {
                  const isQuotaUnknown =
                    c.status === 'connected' &&
                    (!c.quota ||
                      c.quota.buckets.length === 0 ||
                      c.lastError?.startsWith('Quota unknown') ||
                      c.lastError?.startsWith('Quota unavailable'));
                  return (
                  <div key={c.id} className="card">
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'flex-start',
                        gap: 10
                      }}
                    >
                      <div>
                        <div style={{ fontWeight: 700 }}>
                          {c.displayLabel}{' '}
                          <span className="badge" style={{ marginLeft: 6 }}>
                            {c.provider === 'managed_api' ? 'Project Pool' : 'Personal'} · {c.authMode}
                          </span>
                          <span className="badge badge-accent" style={{ marginLeft: 6 }}>
                            {c.activeSessions}/{Math.min(10, c.maxConcurrency ?? 1)} worker(s)
                          </span>
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 3 }}>
                          Identity:{' '}
                          <strong>
                            {c.accountIdentity ??
                              (c.provider === 'antigravity' && c.status === 'connected'
                                ? 'Active Google CLI session (email hidden by agy)'
                                : 'Unverified identity')}
                          </strong>{' '}
                          · Plan: {c.planTier ?? 'Unavailable'} · Owner: {c.ownerMachine}
                          {c.rateLimitResetAt && (
                            <> · Next quota reset: {new Date(c.rateLimitResetAt).toLocaleString()}</>
                          )}
                        </div>
                        {isQuotaUnknown ? (
                          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
                            Connected · quota unknown
                          </div>
                        ) : c.lastError ? (
                          <div style={{ color: '#fca5a5', fontSize: 12, marginTop: 4 }}>
                            <AlertCircle size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                            {c.lastError}
                          </div>
                        ) : null}
                      </div>

                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <span
                          className={`badge ${
                            c.status === 'connected'
                              ? 'badge-success'
                              : c.status === 'rate_limited' || c.status === 'connecting'
                                ? 'badge-warn'
                                : 'badge-danger'
                          }`}
                        >
                          {isQuotaUnknown ? 'Connected · quota unknown' : c.status}
                        </span>
                        {c.status === 'connecting' ? (
                          <button
                            className="btn btn-sm btn-danger"
                            onClick={() => runAction(() => onCancelLogin(c.id))}
                          >
                            Cancel Login
                          </button>
                        ) : (
                          <button
                            className="btn btn-sm btn-danger"
                            onClick={() => runAction(() => onSignOut(c.id))}
                          >
                            <LogOut size={12} /> Sign Out
                          </button>
                        )}
                      </div>
                    </div>

                    <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                      {c.availableModels.length > 0 && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Model:</span>
                          <select
                            className="select"
                            style={{ maxWidth: 260 }}
                            value={c.selectedModel ?? ''}
                            onChange={(e) => runAction(() => onUpdateModel(c.id, e.target.value))}
                          >
                            {c.availableModels.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.displayName} ({m.id})
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Parallel workers:</span>
                        <input
                          className="input"
                          type="number"
                          min="1"
                          max="10"
                          style={{ width: 64 }}
                          value={c.maxConcurrency ?? 1}
                          onChange={(e) => {
                            const val = Math.max(1, Math.min(10, Number(e.target.value) || 1));
                            runAction(() => onUpdateMaxConcurrency(c.id, val));
                          }}
                        />
                      </div>
                    </div>

                    {c.quota && c.quota.buckets.length > 0 && (
                      <div style={{ marginTop: 8, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                        {c.quota.buckets.map((b) => (
                          <div key={b.id} style={{ background: 'var(--bg-root)', padding: 8, borderRadius: 6 }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11 }}>
                              <span>{b.label}</span>
                              <span>
                                {b.remainingPercent !== null
                                  ? `${b.remainingPercent}% left`
                                  : 'Unavailable'}
                              </span>
                            </div>
                            {b.remainingPercent !== null && (
                              <div className="progress-track" style={{ marginTop: 4 }}>
                                <div
                                  className="progress-fill"
                                  style={{ width: `${Math.min(100, Math.max(0, b.remainingPercent))}%` }}
                                />
                              </div>
                            )}
                            {b.resetAt && (
                              <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 4 }}>
                                Resets: {new Date(b.resetAt).toLocaleString()}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    {c.provider === 'managed_api' && (
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 6 }}>
                        {c.spendingLimitUsd !== null ? `Budget target $ ${c.spendingLimitUsd.toFixed(2)} · ` : ''}
                        Permitted projects: {c.permittedProjectIds?.length ?? 0}
                      </div>
                    )}
                  </div>
                );
                })}
              </div>
            )}
          </div>

          {/* Organization Capacity */}
          <div className="card">
            <div className="section-label">
              <span>
                <KeyRound size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                Project API Worker Pool (Up to 10 Parallel Workers · OS Vault Encrypted)
              </span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1.2fr 0.8fr 0.8fr', gap: 8 }}>
              <div>
                <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>Capacity Mode</label>
                <select
                  className="select"
                  value={orgMode}
                  onChange={(e) => setOrgMode(e.target.value as AuthMode as typeof orgMode)}
                >
                  <option value="gemini-api">Google Gemini API Project</option>
                  <option value="google-adc">Google Cloud ADC Project</option>
                </select>
              </div>
              <div>
                <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>Pool Label</label>
                <input
                  className="input"
                  placeholder="e.g. Gemini 10-Worker Pool"
                  value={orgLabel}
                  onChange={(e) => setOrgLabel(e.target.value)}
                />
              </div>
              <div>
                <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>Parallel workers (1-10)</label>
                <input
                  className="input"
                  type="number"
                  min="1"
                  max="10"
                  value={orgWorkers}
                  onChange={(e) => setOrgWorkers(e.target.value)}
                />
              </div>
              <div>
                <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>Budget target ($)</label>
                <input
                  className="input"
                  type="number"
                  min="1"
                  step="1"
                  value={orgLimit}
                  onChange={(e) => setOrgLimit(e.target.value)}
                />
              </div>
            </div>
            <p style={{ fontSize: 11, color: 'var(--text-secondary)', margin: '8px 0' }}>
              One authorized API project can supply multiple concurrent workers within its project quota. Manage billing and quota limits in your provider console.
            </p>
            <div style={{ marginTop: 8 }}>
              <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                {orgMode === 'google-adc' ? 'Google Cloud Project ID' : 'API Key'}
              </label>
              <input
                className="input mono"
                type={orgMode === 'google-adc' ? 'text' : 'password'}
                  placeholder={orgMode === 'google-adc' ? 'my-gcp-project-id' : 'Gemini API key'}
                value={orgSecret}
                onChange={(e) => setOrgSecret(e.target.value)}
              />
            </div>
            <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 10 }}>
              {snapshot.projects.map((p) => (
                <label key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={orgProjectIds.includes(p.id)}
                    onChange={(e) => {
                      setOrgProjectIds((prev) =>
                        e.target.checked ? [...prev, p.id] : prev.filter((id) => id !== p.id)
                      );
                    }}
                  />
                  {p.name}
                </label>
              ))}
            </div>
            <div style={{ marginTop: 10, display: 'flex', justifyContent: 'flex-end' }}>
              <button
                className="btn btn-primary"
                disabled={busy || !orgLabel.trim() || !orgSecret.trim()}
                onClick={() =>
                  runAction(async () => {
                    await onConnectManaged({
                      authMode: orgMode,
                      displayLabel: orgLabel.trim(),
                      apiKey: orgMode === 'google-adc' ? undefined : orgSecret.trim(),
                      gcpProjectId: orgMode === 'google-adc' ? orgSecret.trim() : undefined,
                      spendingLimitUsd: Number(orgLimit) || 50,
                      maxConcurrency: Math.max(1, Math.min(10, Number(orgWorkers) || 1)),
                      permittedProjectIds: orgProjectIds
                    });
                    setOrgSecret('');
                    setOrgLabel('');
                  })
                }
              >
                <CheckCircle2 size={13} /> Verify & Save Organization Capacity
              </button>
            </div>
          </div>

          {/* Runtime Discovery & Security Settings */}
          <div className="card">
            <div className="section-label">Runtime Binary Discovery & Guardrails</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <div>
                <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                  Antigravity CLI (agy) Path
                </label>
                <input
                  className="input mono"
                  value={agyPath}
                  onChange={(e) => setAgyPath(e.target.value)}
                  placeholder="Auto-discovered if empty"
                />
              </div>
              <div>
                <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                  Codex CLI (codex) Path
                </label>
                <input
                  className="input mono"
                  value={codexPath}
                  onChange={(e) => setCodexPath(e.target.value)}
                  placeholder="Auto-discovered if empty"
                />
              </div>
              <div>
                <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                  Browser Executable Path (Playwright)
                </label>
                <input
                  className="input mono"
                  value={browserPath}
                  onChange={(e) => setBrowserPath(e.target.value)}
                  placeholder="Chrome / Edge executable path"
                />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                    Max Parallel Tasks (1–10)
                  </label>
                  <input
                    className="input"
                    type="number"
                    min="1"
                    max="10"
                    value={maxParallel}
                    onChange={(e) => setMaxParallel(e.target.value)}
                  />
                </div>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                    Owner Label
                  </label>
                  <input
                    className="input"
                    value={ownerName}
                    onChange={(e) => setOwnerName(e.target.value)}
                  />
                </div>
              </div>
            </div>
            <div
              style={{
                marginTop: 10,
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center'
              }}
            >
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={requireCmdApproval}
                  onChange={(e) => setRequireCmdApproval(e.target.checked)}
                />
                Require explicit user approval for agent shell commands
              </label>
              <button
                className="btn btn-primary"
                disabled={busy}
                onClick={() =>
                  runAction(() =>
                    onSaveSettings({
                      antigravityCliPath: agyPath.trim() || null,
                      codexCliPath: codexPath.trim() || null,
                      browserExecutablePath: browserPath.trim() || null,
                      maxParallelTasks: Number(maxParallel) || 3,
                      teamOwnerName: ownerName.trim() || snapshot.settings.teamOwnerName,
                      requireCommandApproval: requireCmdApproval
                    })
                  )
                }
              >
                Save Settings
              </button>
            </div>
          </div>

          {/* Authenticated Team Board HTTP Server */}
          <div className="card">
            <div className="section-label">
              <span>
                <Server size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                Authenticated Shared Team Board Service (PostgreSQL-Backed)
              </span>
              <span className={`badge ${snapshot.teamServer.running ? 'badge-success' : ''}`}>
                {snapshot.teamServer.running ? 'Running' : 'Stopped'}
              </span>
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                className="input mono"
                style={{ width: 120 }}
                type="number"
                min="0"
                max="65535"
                value={teamPort}
                onChange={(e) => setTeamPort(e.target.value)}
                placeholder="Port (0=auto)"
                disabled={snapshot.teamServer.running}
              />
              {!snapshot.teamServer.running ? (
                <button
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => runAction(() => onStartTeamServer(Number(teamPort) || 0))}
                >
                  Start Team API Server
                </button>
              ) : (
                <button
                  className="btn btn-danger"
                  disabled={busy}
                  onClick={() => runAction(() => onStopTeamServer())}
                >
                  Stop Team API Server
                </button>
              )}
              {snapshot.teamServer.url && (
                <span className="mono" style={{ fontSize: 12 }}>
                  {snapshot.teamServer.url}/api/team/board
                </span>
              )}
            </div>
            {snapshot.teamServer.authToken && (
              <div style={{ marginTop: 8, fontSize: 11, color: 'var(--text-secondary)' }}>
                Bearer Token: <span className="mono">{snapshot.teamServer.authToken}</span>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
