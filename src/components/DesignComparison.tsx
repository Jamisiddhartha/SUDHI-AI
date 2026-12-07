import { useEffect, useState } from 'react';
import {
  designCriteria,
  designScore,
  type DesignDecision,
  type DesignReview,
  type Designer
} from '../../electron/shared/design';

const labels = { stitch: 'Google Stitch', codex: 'OpenAI Codex' };
const criteriaLabels = {
  requirements: 'Requirements',
  usability: 'Usability',
  accessibility: 'Visible accessibility',
  visualHierarchy: 'Visual hierarchy'
};

function formatCountdown(targetIso: string | null, nowMs: number): string | null {
  if (!targetIso) return null;
  const diffSec = Math.max(0, Math.ceil((Date.parse(targetIso) - nowMs) / 1000));
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function DesignComparison({ runId, review, running, loadError }: {
  runId: string; review: DesignReview | null; running: boolean; loadError?: string;
}) {
  const [confirmed, setConfirmed] = useState<DesignDecision | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState('');
  const [replacementKey, setReplacementKey] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [reconnectingOAuth, setReconnectingOAuth] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [viewport, setViewport] = useState<'desktop' | 'mobile'>('desktop');

  const decision = review?.decision ?? confirmed;
  const choiceDeadline = running && !decision ? review?.choiceDeadline : null;
  useEffect(() => {
    if (!review?.nextRetryAt && !choiceDeadline) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [review?.nextRetryAt, choiceDeadline]);

  const canChoose = Boolean(choiceDeadline && Date.parse(choiceDeadline) > nowMs);
  const select = async (provider: Designer) => {
    setChoosing(true);
    setError('');
    try {
      setConfirmed(await window.sudhi.chooseDesign(runId, provider));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setChoosing(false);
    }
  };
  const isSingleDesign = decision?.mode === 'single_design';
  const countdown = formatCountdown(review?.nextRetryAt ?? null, nowMs);

  const handleReplaceKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!replacementKey.trim()) return;
    setSavingKey(true);
    setError('');
    try {
      await window.sudhi.setStitchKey(replacementKey.trim());
      setReplacementKey('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingKey(false);
    }
  };

  const handleOpenGoogleSignIn = async () => {
    if (!review?.stitchAccountId) return;
    setReconnectingOAuth(true);
    setError('');
    try {
      await window.sudhi.connectStitchOAuth({ accountId: review.stitchAccountId });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setReconnectingOAuth(false);
    }
  };

  return (
    <section className="card design-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="section-label">
        <span>{isSingleDesign ? 'Single Design Mode' : 'Design comparison'}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <div className="tabs" role="tablist" aria-label="Design preview viewport">
            <button
              type="button"
              className={`tab-btn btn-sm ${viewport === 'desktop' ? 'active' : ''}`}
              onClick={() => setViewport('desktop')}
            >
              Desktop (1360x960)
            </button>
            <button
              type="button"
              className={`tab-btn btn-sm ${viewport === 'mobile' ? 'active' : ''}`}
              onClick={() => setViewport('mobile')}
            >
              Mobile (390x844)
            </button>
          </div>
          {decision && (
            <span className={`badge ${isSingleDesign ? 'badge-warn' : 'badge-success'}`}>
              {decision.selectedBy === 'user' ? 'Your choice' : decision.selectedBy === 'antigravity'
                ? 'Antigravity’s choice' : isSingleDesign ? 'Single OpenAI design (No comparison)' : 'Compared'}
            </span>
          )}
        </div>
      </div>

      {(error || loadError) && (
        <div className="error-banner" role="alert">
          {error || loadError}
        </div>
      )}

      {review?.waitReason && (
        <div className="warn-banner" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ fontWeight: 700 }}>
            {review.lastErrorKind === 'invalid_key'
              ? `Reconnect Google Stitch${review.projectName ? ` for ${review.projectName}` : ''}`
              : review.lastErrorKind === 'quota_exhausted'
                ? 'Stitch quota reached'
                : 'Waiting for Google Stitch'}
          </div>
          <div>{review.waitReason}</div>
          <div style={{ fontSize: 12, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <span>Attempt count: {review.attemptCount}</span>
            {review.nextRetryAt && (
              <span>
                Next retry: <strong>{countdown}</strong> ({new Date(review.nextRetryAt).toLocaleTimeString()})
              </span>
            )}
          </div>

          {review.lastErrorKind === 'invalid_key' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
              {review.stitchAccountId && (
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={reconnectingOAuth}
                    onClick={handleOpenGoogleSignIn}
                  >
                    {reconnectingOAuth ? 'Waiting for Google sign-in...' : 'Open Google sign-in'}
                  </button>
                  <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                    Opens Google in your browser. Your existing previews and run progress are saved.
                  </span>
                </div>
              )}
              {!review.stitchAccountId && (
                <form
                  onSubmit={handleReplaceKey}
                  style={{ display: 'flex', gap: 8, alignItems: 'center' }}
                >
                  <input
                    className="input mono"
                    type="password"
                    autoComplete="off"
                    placeholder="Paste replacement Google Stitch API key..."
                    value={replacementKey}
                    onChange={(e) => setReplacementKey(e.target.value)}
                  />
                  <button
                    className="btn btn-primary btn-sm"
                    type="submit"
                    disabled={savingKey || !replacementKey.trim()}
                  >
                    {savingKey ? 'Saving...' : 'Replace Stitch key'}
                  </button>
                </form>
              )}
            </div>
          )}
        </div>
      )}

      <strong>
        {decision
          ? isSingleDesign
            ? 'Single OpenAI Codex design handed to Antigravity (Stitch unavailable — not a comparison winner)'
            : labels[decision.winner] + ' selected for Antigravity'
          : choiceDeadline
            ? canChoose ? 'Choose the design Antigravity should build' : 'Antigravity is choosing a design'
          : review?.waitReason
            ? 'Preserving completed previews while waiting for Stitch'
            : 'Waiting for both designs and their review'}
      </strong>
      {canChoose && (
        <div>Time to choose <strong role="timer">{formatCountdown(choiceDeadline ?? null, nowMs)}</strong>. When time runs out, Antigravity chooses for you.</div>
      )}

      {decision?.note && (
        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{decision.note}</div>
      )}

      <div className="design-options">
        {(['stitch', 'codex'] as Designer[]).map((provider) => {
          const providerScores = decision?.scores?.[provider];
          const providerReason = decision?.reasons?.[provider];
          const imgSrc =
            viewport === 'mobile'
              ? provider === 'stitch'
                ? review?.stitchMobile ?? review?.stitch
                : review?.codexMobile ?? review?.codex
              : review?.[provider];
          const isMobileMissing =
            viewport === 'mobile' &&
            !(provider === 'stitch' ? review?.stitchMobile : review?.codexMobile);
          const screenshot = imgSrc && (
            <img src={imgSrc} alt={`${labels[provider]} proposed ${isMobileMissing ? 'desktop' : viewport} interface`}
              style={viewport === 'mobile' ? { maxWidth: 260, marginInline: 'auto' } : undefined} />
          );
          return (
            <div key={provider}>
              <h4>
                {labels[provider]}{' '}
                {providerScores ? (
                  <span>{designScore(providerScores)}/100</span>
                ) : provider === 'stitch' && isSingleDesign ? (
                  <span className="badge badge-warn">Unavailable</span>
                ) : null}
              </h4>
              {screenshot ? (
                <div>
                  {canChoose ? (
                    <button type="button" className="design-choice" disabled={choosing}
                      onClick={() => select(provider)}>
                      {screenshot}
                      Choose {labels[provider]}
                    </button>
                  ) : screenshot}
                  {isMobileMissing && (
                    <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
                      Showing desktop preview (mobile capture unavailable for external stylesheet assets)
                    </div>
                  )}
                </div>
              ) : (
                <span>
                  {provider === 'stitch' && isSingleDesign
                    ? 'Skipped under Continue with OpenAI design'
                    : 'Preview pending'}
                </span>
              )}
              {providerReason && <p>{providerReason}</p>}
              {providerScores && (
                <details>
                  <summary>Score breakdown</summary>
                  {designCriteria.map((key) => (
                    <div key={key}>
                      {criteriaLabels[key]} · {providerScores[key]}/10
                    </div>
                  ))}
                </details>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
