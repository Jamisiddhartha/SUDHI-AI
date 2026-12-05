import React, { useState } from 'react';
import { CheckCircle2, Upload, ShieldCheck, AlertTriangle } from 'lucide-react';
import type { WorkspaceSnapshot } from '../../electron/shared/types';

export const ReviewPanel: React.FC<{
  snapshot: WorkspaceSnapshot;
  onAcceptRun: (runId: string) => Promise<void>;
  onPushRun: (runId: string) => Promise<string>;
}> = ({ snapshot, onAcceptRun, onPushRun }) => {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const { activeRun, audits } = snapshot;

  if (!activeRun) {
    return (
      <div className="card" style={{ color: 'var(--text-muted)' }}>
        No run selected. Run a prompt first to inspect the combined diff, verification results, and
        audit evidence.
      </div>
    );
  }

  const handleAccept = async () => {
    setBusy(true);
    setErr(null);
    setMessage(null);
    try {
      await onAcceptRun(activeRun.id);
      setMessage('Reviewed changes accepted into local project branch with audit record.');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handlePush = async () => {
    setBusy(true);
    setErr(null);
    setMessage(null);
    try {
      const out = await onPushRun(activeRun.id);
      setMessage(out || 'Pushed accepted branch to remote.');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const diffLines = (activeRun.combinedDiff ?? '').split(/\r?\n/);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {err && <div className="error-banner">{err}</div>}
      {message && (
        <div
          className="card"
          style={{ borderColor: 'rgba(34,197,94,0.45)', background: 'var(--success-soft)' }}
        >
          {message}
        </div>
      )}

      {/* Action Controls: Separate Accept vs Push */}
      <div className="card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
        <div>
          <div style={{ fontWeight: 700 }}>
            Final Review — Status: {activeRun.status}
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            Integration branch: <span className="mono">{activeRun.integrationBranch ?? 'None'}</span>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            className="btn btn-success"
            disabled={busy || activeRun.status !== 'ready_for_review'}
            onClick={handleAccept}
          >
            <CheckCircle2 size={14} /> Accept Changes Locally
          </button>
          <button
            className="btn btn-primary"
            disabled={busy || activeRun.status !== 'accepted'}
            onClick={handlePush}
          >
            <Upload size={14} /> Push to Remote
          </button>
        </div>
      </div>

      {/* Secret Scan Summary */}
      {activeRun.secretScanSummary && (
        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700 }}>
              <ShieldCheck size={15} /> Outgoing Diff Secret Scan
            </div>
            <span
              className={`badge ${
                activeRun.secretScanSummary.clean ? 'badge-success' : 'badge-danger'
              }`}
            >
              {activeRun.secretScanSummary.clean
                ? 'Clean (0 findings)'
                : `${activeRun.secretScanSummary.findings.length} Finding(s)`}
            </span>
          </div>
          {!activeRun.secretScanSummary.clean && (
            <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
              {activeRun.secretScanSummary.findings.map((f, idx) => (
                <div key={idx} className="error-banner mono" style={{ fontSize: 11 }}>
                  <AlertTriangle size={12} style={{ marginRight: 6 }} />
                  {f.file}:{f.line} [{f.rule}] {f.excerpt}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Verification Evidence */}
      {activeRun.verificationSummary && (
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <strong>Verification Evidence</strong>
            <span
              className={`badge ${
                activeRun.verificationSummary.passed ? 'badge-success' : 'badge-danger'
              }`}
            >
              {activeRun.verificationSummary.passed ? 'All Checks Passed' : 'Checks Failed'}
            </span>
          </div>
          {activeRun.verificationSummary.commands.map((c, idx) => (
            <div key={idx} className="card" style={{ background: 'var(--bg-root)', padding: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span className="mono">{c.command}</span>
                <span className={`badge ${c.passed ? 'badge-success' : 'badge-danger'}`}>
                  exit {c.exitCode} ({c.durationMs}ms)
                </span>
              </div>
              {(c.stdout || c.stderr) && (
                <pre className="diff-box" style={{ maxHeight: 140, marginTop: 6 }}>
                  {c.stderr || c.stdout}
                </pre>
              )}
            </div>
          ))}
          {activeRun.verificationSummary.browserChecks.map((b, idx) => (
            <div key={`b-${idx}`} className="card" style={{ background: 'var(--bg-root)', padding: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <strong>{b.title}</strong>
                <span className={`badge ${b.passed ? 'badge-success' : 'badge-danger'}`}>
                  {b.passed ? 'Interactive & Responsive Passed' : 'Browser Check Failed'}
                </span>
              </div>
              {b.error && <div className="error-banner" style={{ marginTop: 6 }}>{b.error}</div>}
              {b.stepResults.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 }}>
                  {b.stepResults.map((s, sIdx) => (
                    <div key={sIdx} style={{ fontSize: 11, color: s.passed ? '#86efac' : '#fca5a5' }}>
                      {s.passed ? '✓' : '✕'} {s.description}
                      {s.error ? ` — ${s.error}` : ''}
                    </div>
                  ))}
                </div>
              )}
              {(b.screenshotDataUrl || b.mobileScreenshotDataUrl) && (
                <div style={{ display: 'grid', gridTemplateColumns: b.mobileScreenshotDataUrl ? '2fr 1fr' : '1fr', gap: 10, marginTop: 8 }}>
                  {b.screenshotDataUrl && (
                    <div>
                      <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>Desktop (1440x900)</div>
                      <img src={b.screenshotDataUrl} alt={`${b.title} desktop verification`} style={{ width: '100%', borderRadius: 6, border: '1px solid var(--border)' }} />
                    </div>
                  )}
                  {b.mobileScreenshotDataUrl && (
                    <div>
                      <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>Mobile (390x844)</div>
                      <img src={b.mobileScreenshotDataUrl} alt={`${b.title} mobile verification`} style={{ width: '100%', maxWidth: 220, borderRadius: 6, border: '1px solid var(--border)' }} />
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Combined Diff */}
      <div className="card">
        <div className="section-label">Combined Diff</div>
        {!activeRun.combinedDiff ? (
          <div style={{ color: 'var(--text-muted)' }}>No diff generated yet.</div>
        ) : (
          <div className="diff-box">
            {diffLines.map((line, i) => (
              <div
                key={i}
                className={
                  line.startsWith('+') && !line.startsWith('+++')
                    ? 'diff-add'
                    : line.startsWith('-') && !line.startsWith('---')
                      ? 'diff-del'
                      : line.startsWith('@@')
                        ? 'diff-hunk'
                        : ''
                }
              >
                {line}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Audit Evidence */}
      {audits.length > 0 && (
        <div className="card">
          <div className="section-label">Accepted Commit Audit Evidence</div>
          <table className="table">
            <thead>
              <tr>
                <th>Commit</th>
                <th>Accepted By</th>
                <th>Accepted At</th>
                <th>Pushed</th>
              </tr>
            </thead>
            <tbody>
              {audits.map((a) => (
                <tr key={a.id}>
                  <td className="mono">{a.commitSha.slice(0, 10)}</td>
                  <td>{a.acceptedBy}</td>
                  <td>{new Date(a.acceptedAt).toLocaleString()}</td>
                  <td>
                    {a.pushedRemote ? `${a.pushedRemote} (${new Date(a.pushedAt!).toLocaleString()})` : 'Local only'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
