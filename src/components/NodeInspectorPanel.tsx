import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  FileCode2,
  GitBranch,
  KeyRound,
  Plug,
  RefreshCw,
  RotateCcw,
  Wrench,
  X
} from 'lucide-react';
import type { DesignReview } from '../../electron/shared/design';
import type { ApprovalRequestRecord, RunEventRecord, RunRecord, TaskRecord } from '../../electron/shared/types';
import type { CanvasNodeSelection } from './WorkflowCanvas';

export const NodeInspectorPanel: React.FC<{
  selection: CanvasNodeSelection;
  run: RunRecord;
  tasks: TaskRecord[];
  events: RunEventRecord[];
  approvals: ApprovalRequestRecord[];
  designReview: DesignReview | null;
  onClose: () => void;
  onRetryTask: (runId: string, taskId: string) => Promise<void>;
  onOpenWorkers: () => void;
  onOpenReview: () => void;
  onOpenPreviews: () => void;
}> = ({
  selection,
  run,
  tasks,
  events,
  approvals,
  designReview,
  onClose,
  onRetryTask,
  onOpenWorkers,
  onOpenReview,
  onOpenPreviews
}) => {
  const [busy, setBusy] = React.useState(false);
  const [actionErr, setActionErr] = React.useState<string | null>(null);

  const selectedTask =
    selection.type === 'task' ? tasks.find((t) => t.id === selection.taskId) ?? null : null;

  const nodeEvents = React.useMemo(() => {
    if (selection.type === 'task' && selectedTask) {
      return events.filter((e) => e.taskId === selectedTask.id).slice(-12);
    }
    if (selection.type === 'design') {
      return events.filter((e) => e.category.startsWith('design')).slice(-12);
    }
    if (selection.type === 'verify') {
      return events.filter((e) => ['integrate', 'verify', 'repair', 'review'].includes(e.category)).slice(-12);
    }
    return events.filter((e) => ['inspect', 'plan'].includes(e.category)).slice(-12);
  }, [events, selection, selectedTask]);

  const handleRetry = async (taskId: string) => {
    setBusy(true);
    setActionErr(null);
    try {
      await onRetryTask(run.id, taskId);
    } catch (e) {
      setActionErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside className="wf-inspector">
      <div className="pane-header">
        <div style={{ fontWeight: 700, fontSize: 13 }}>
          {selection.type === 'prompt'
            ? 'Prompt & Plan'
            : selection.type === 'design'
              ? 'Design Comparison'
              : selection.type === 'verify'
                ? 'Integration & Verification'
                : selectedTask?.title ?? 'Task Details'}
        </div>
        <button type="button" className="btn btn-sm" onClick={onClose} aria-label="Close inspector">
          <X size={13} />
        </button>
      </div>

      <div className="pane-scroll">
        {actionErr && <div className="error-banner">{actionErr}</div>}

        {selection.type === 'prompt' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="card">
              <div className="section-label">Original Prompt</div>
              <div style={{ whiteSpace: 'pre-wrap' }}>{run.prompt}</div>
            </div>
            {run.plan && (
              <div className="card">
                <div className="section-label">Dynamic Plan Rationale</div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{run.plan.rationale}</div>
                <div style={{ marginTop: 8, fontSize: 11, color: 'var(--text-muted)' }}>
                  Base branch: <span className="mono">{run.baseBranch ?? 'main'}</span> ·{' '}
                  {run.baseCommit ? run.baseCommit.slice(0, 8) : 'pending'}
                </div>
              </div>
            )}
          </div>
        )}

        {selection.type === 'design' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div className="section-label">Design Comparison Status</div>
              {designReview?.waitReason ? (
                <div className="warn-banner">{designReview.waitReason}</div>
              ) : designReview?.decision ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#86efac' }}>
                  <CheckCircle2 size={14} /> Winner: {designReview.decision.winner === 'stitch' ? 'Google Stitch' : 'OpenAI Codex'}
                </div>
              ) : (
                <div style={{ color: 'var(--text-secondary)' }}>Generating and comparing desktop + mobile previews...</div>
              )}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button type="button" className="btn btn-sm btn-primary" onClick={onOpenPreviews}>
                  Open Design Previews
                </button>
                {designReview?.lastErrorKind === 'invalid_key' && (
                  <button type="button" className="btn btn-sm" onClick={onOpenWorkers}>
                    <KeyRound size={12} /> Replace Stitch Key
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {selection.type === 'verify' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div className="section-label">Combined Verification</div>
              <div>Status: <strong>{run.status}</strong></div>
              {run.errorMessage && <div className="error-banner">{run.errorMessage}</div>}
              <button type="button" className="btn btn-sm btn-primary" onClick={onOpenReview}>
                Open Review & Publish
              </button>
            </div>
          </div>
        )}

        {selection.type === 'task' && selectedTask && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {/* Summary & direct actions */}
            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  {selectedTask.taskKey} · {selectedTask.kind}
                </span>
                <span
                  className={`badge ${
                    selectedTask.status === 'completed'
                      ? 'badge-success'
                      : selectedTask.status === 'failed'
                        ? 'badge-danger'
                        : selectedTask.status === 'running'
                          ? 'badge-accent'
                          : 'badge-warn'
                  }`}
                >
                  {selectedTask.status}
                </span>
              </div>

              <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                {selectedTask.description}
              </div>

              {selectedTask.waitingReason && (
                <div className="warn-banner" style={{ fontSize: 12 }}>
                  Waiting: {selectedTask.waitingReason}
                </div>
              )}

              {selectedTask.errorMessage && (
                <div className="error-banner" style={{ fontSize: 12 }}>
                  <AlertTriangle size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  {selectedTask.errorMessage}
                </div>
              )}

              {/* Direct remediation actions for failed / blocked / conflicted nodes */}
              {(selectedTask.status === 'failed' ||
                selectedTask.status === 'paused' ||
                selectedTask.status === 'cancelled' ||
                Boolean(selectedTask.waitingReason?.toLowerCase().includes('worker')) ||
                Boolean(selectedTask.waitingReason?.toLowerCase().includes('connection'))) && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', paddingTop: 4 }}>
                  {['failed', 'paused', 'cancelled'].includes(selectedTask.status) && (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={busy}
                      onClick={() => handleRetry(selectedTask.id)}
                    >
                      <RotateCcw size={12} /> {busy ? 'Retrying...' : 'Retry task'}
                    </button>
                  )}
                  <button type="button" className="btn btn-sm" onClick={onOpenWorkers}>
                    <Plug size={12} /> Reconnect
                  </button>
                  {(selectedTask.errorMessage?.toLowerCase().includes('conflict') ||
                    selectedTask.taskKey.startsWith('repair-')) && (
                    <button type="button" className="btn btn-sm" onClick={onOpenReview}>
                      <Wrench size={12} /> Review conflict
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Assigned Worker, Model & Reasoning Level */}
            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="section-label">
                <span><Cpu size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} /> Worker & Model Routing</span>
              </div>
              <div style={{ fontSize: 12 }}>
                <strong>Assigned worker:</strong> {selectedTask.assignedLabel ?? selectedTask.preferredProvider ?? 'Unassigned'}
              </div>
              <div style={{ fontSize: 12 }}>
                <strong>Accepted model / reasoning:</strong>{' '}
                {selectedTask.acceptedModel ?? selectedTask.routing?.modelId ?? 'Provider default'} ·{' '}
                {selectedTask.acceptedEffort ?? selectedTask.routing?.effort ?? 'auto'}
              </div>
              {selectedTask.routing?.reason && (
                <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                  Why chosen: {selectedTask.routing.reason}
                </div>
              )}
              {selectedTask.dependencies.length > 0 && (
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  Depends on: {selectedTask.dependencies.join(', ')}
                </div>
              )}
            </div>

            {/* Files & Branch */}
            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="section-label">
                <span><FileCode2 size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} /> Owned Paths & Worktree</span>
              </div>
              {selectedTask.branchName && (
                <div className="mono" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                  <GitBranch size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  {selectedTask.branchName}
                </div>
              )}
              {selectedTask.ownedFiles.length === 0 ? (
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Read-only inspection task</div>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {selectedTask.ownedFiles.map((f) => (
                    <span key={f} className="badge mono">{f}</span>
                  ))}
                </div>
              )}
              {approvals.some((a) => a.status === 'pending' && a.taskId === selectedTask.id) && (
                <div className="warn-banner" style={{ fontSize: 11, marginTop: 4 }}>
                  Pending approval request awaits your decision in the banner above.
                </div>
              )}
            </div>

            {/* Output summary */}
            {selectedTask.outputSummary && (
              <div className="card">
                <div className="section-label">Worker Output</div>
                <pre className="diff-box" style={{ maxHeight: 160, whiteSpace: 'pre-wrap' }}>
                  {selectedTask.outputSummary}
                </pre>
              </div>
            )}
          </div>
        )}

        {/* Latest activity feed */}
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div className="section-label">
            <span><RefreshCw size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} /> Latest Activity</span>
          </div>
          {nodeEvents.length === 0 ? (
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>No events logged for this node yet.</div>
          ) : (
            nodeEvents.map((ev) => (
              <div
                key={ev.id}
                style={{
                  fontSize: 11,
                  padding: '4px 6px',
                  borderRadius: 6,
                  background: 'var(--bg-root)',
                  color: ev.level === 'error' ? '#fca5a5' : ev.level === 'warn' ? '#fcd34d' : 'var(--text-secondary)'
                }}
              >
                <span className="mono" style={{ opacity: 0.65, marginRight: 6 }}>
                  {new Date(ev.createdAt).toLocaleTimeString()}
                </span>
                {ev.message}
              </div>
            ))
          )}
        </div>
      </div>
    </aside>
  );
};
