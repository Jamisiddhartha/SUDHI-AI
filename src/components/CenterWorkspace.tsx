import React, { useEffect, useMemo, useState } from 'react';
import {
  Play,
  ShieldAlert,
  Check,
  X,
  Eye,
  GitPullRequest,
  AlertTriangle,
  FolderOpen,
  Paperclip,
  Plus,
  Pause,
  RotateCcw,
  Square,
  List,
  Workflow,
  Wrench,
  Clock,
  Activity
} from 'lucide-react';
import type { DesignReview } from '../../electron/shared/design';
import { isRepositoryWorker } from '../../electron/shared/provider-roles';
import type {
  ApprovalRequestRecord,
  ProjectReadinessIssue,
  WorkspaceSnapshot
} from '../../electron/shared/types';
import { DesignComparison } from './DesignComparison';
import { NodeInspectorPanel } from './NodeInspectorPanel';
import { ReviewPanel } from './ReviewPanel';
import { WorkflowCanvas, type CanvasNodeSelection } from './WorkflowCanvas';

interface UserInputQuestion {
  id: string;
  header?: string;
  question: string;
  isOther?: boolean;
  isSecret?: boolean;
  options?: Array<{ label: string; description?: string }> | null;
}

const ApprovalCard: React.FC<{
  approval: ApprovalRequestRecord;
  onResolve: (id: string, approved: boolean, payload?: Record<string, unknown>) => Promise<void>;
}> = ({ approval, onResolve }) => {
  const questions = Array.isArray(approval.details.questions)
    ? (approval.details.questions as UserInputQuestion[])
    : [];
  const [answers, setAnswers] = useState<Record<string, string>>({});

  return (
    <div className="warn-banner" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700 }}>
        <ShieldAlert size={16} />
        Approval Required ({approval.provider} · {approval.kind}): {approval.title}
      </div>

      {approval.kind === 'user_input' && questions.length > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {questions.map((q) => (
            <div key={q.id} className="card" style={{ background: 'rgba(0,0,0,0.28)' }}>
              <div style={{ fontWeight: 600, fontSize: 12 }}>
                {q.header ? `${q.header}: ` : ''}
                {q.question}
              </div>
              {q.options && q.options.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                  {q.options.map((opt) => (
                    <button
                      type="button"
                      key={opt.label}
                      className={`btn btn-sm ${answers[q.id] === opt.label ? 'btn-primary' : ''}`}
                      onClick={() => setAnswers((prev) => ({ ...prev, [q.id]: opt.label }))}
                      title={opt.description}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
              {(q.isOther || !q.options || q.options.length === 0) && (
                <input
                  className="input"
                  style={{ marginTop: 6 }}
                  type={q.isSecret ? 'password' : 'text'}
                  placeholder="Enter your answer..."
                  value={answers[q.id] ?? ''}
                  onChange={(e) => setAnswers((prev) => ({ ...prev, [q.id]: e.target.value }))}
                />
              )}
            </div>
          ))}
        </div>
      ) : (
        <pre
          className="mono"
          style={{
            margin: 0,
            background: 'rgba(0,0,0,0.28)',
            padding: 8,
            borderRadius: 6,
            overflow: 'auto',
            maxHeight: 140
          }}
        >
          {JSON.stringify(approval.details, null, 2)}
        </pre>
      )}

      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button className="btn btn-sm btn-danger" onClick={() => onResolve(approval.id, false)}>
          <X size={13} /> Deny
        </button>
        <button
          className="btn btn-sm btn-success"
          onClick={() => {
            if (approval.kind === 'user_input' && questions.length > 0) {
              const formatted: Record<string, { answers: string[] }> = {};
              for (const q of questions) {
                const v = (answers[q.id] ?? '').trim();
                formatted[q.id] = { answers: v ? [v] : [] };
              }
              onResolve(approval.id, true, { answers: formatted });
            } else {
              onResolve(approval.id, true);
            }
          }}
        >
          <Check size={13} /> Approve
        </button>
      </div>
    </div>
  );
};

export const CenterWorkspace: React.FC<{
  snapshot: WorkspaceSnapshot;
  selectedAttachmentPath: string | null;
  onOpenFolder: () => Promise<void>;
  onAttachFile: () => Promise<void>;
  onInitGitRepo: (projectId: string, initRepo: boolean, createInitialCommit: boolean) => Promise<void>;
  onStartRun: (prompt: string, plannerConnectionId: string | null) => Promise<void>;
  onSteerRun: (runId: string, message: string) => Promise<void>;
  onSelectRun: (runId: string) => void;
  onPauseRun: (runId: string) => Promise<void>;
  onResumeRun: (runId: string) => Promise<void>;
  onCancelRun: (runId: string) => Promise<void>;
  onRetryTask: (runId: string, taskId: string) => Promise<void>;
  onResolveApproval: (
    id: string,
    approved: boolean,
    payload?: Record<string, unknown>
  ) => Promise<void>;
  onAcceptRun: (runId: string) => Promise<void>;
  onPushRun: (runId: string) => Promise<string>;
  onOpenProjectSettings: () => void;
  onOpenConnections: () => void;
}> = ({
  snapshot,
  selectedAttachmentPath,
  onOpenFolder,
  onAttachFile,
  onInitGitRepo,
  onStartRun,
  onSteerRun,
  onSelectRun,
  onPauseRun,
  onResumeRun,
  onCancelRun,
  onRetryTask,
  onResolveApproval,
  onAcceptRun,
  onPushRun,
  onOpenProjectSettings,
  onOpenConnections
}) => {
  const [tab, setTab] = useState<'canvas' | 'list' | 'preview' | 'review'>('canvas');
  const [composeNew, setComposeNew] = useState(false);
  // Preserve draft prompts per project so fixing Git or Workers never loses typed text
  const [draftPrompts, setDraftPrompts] = useState<Record<string, string>>({});
  const [steerMsg, setSteerMsg] = useState('');
  const [plannerConnId, setPlannerConnId] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [fixingGit, setFixingGit] = useState(false);
  const [steering, setSteering] = useState(false);
  const [showLiveIframe, setShowLiveIframe] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<CanvasNodeSelection | null>(null);
  const [loadedReview, setLoadedReview] = useState<{ runId: string; data: DesignReview | null; error?: string } | null>(null);
  const [dismissedReconnect, setDismissedReconnect] = useState<Record<string, boolean>>({});
  const [reconnectingStitch, setReconnectingStitch] = useState(false);
  const [stitchReconnectErr, setStitchReconnectErr] = useState<string | null>(null);
  const [attachmentPreview, setAttachmentPreview] = useState<{
    mediaType: string;
    dataUrl: string | null;
    text: string | null;
  } | null>(null);

  const { activeProject, activeRun, runs, tasks, attachments, connections, approvals, events, readiness } =
    snapshot;
  const designReview = loadedReview?.runId === activeRun?.id ? loadedReview?.data ?? null : null;
  const designRevision = events.filter(ev => ev.category === 'design' || ev.category === 'design-wait')
    .map(ev => ev.id).join(',');

  const currentPrompt = activeProject ? draftPrompts[activeProject.id] ?? '' : '';
  const setCurrentPrompt = (value: string) => {
    if (!activeProject) return;
    setDraftPrompts((prev) => ({ ...prev, [activeProject.id]: value }));
  };

  const eligibleConnections = activeProject
    ? connections.filter(
        (c) =>
          c.status === 'connected' &&
          isRepositoryWorker(activeProject, c) &&
          (c.permittedProjectIds === null || c.permittedProjectIds.includes(activeProject.id))
      )
    : [];

  useEffect(() => {
    const targetPath = selectedAttachmentPath ?? attachments[0]?.filePath ?? null;
    if (!targetPath) {
      setAttachmentPreview(null);
      return;
    }
    window.sudhi
      .readAttachmentPreview(targetPath)
      .then(setAttachmentPreview)
      .catch(() => setAttachmentPreview(null));
  }, [selectedAttachmentPath, attachments]);

  useEffect(() => {
    if (!activeRun?.plan?.compareDesigns) {
      setLoadedReview(null);
      return;
    }
    let mounted = true;
    window.sudhi
      .getDesignReview(activeRun.id)
      .then((rev) => {
        if (mounted) setLoadedReview({ runId: activeRun.id, data: rev });
      })
      .catch(err => {
        if (mounted) setLoadedReview({ runId: activeRun.id, data: null, error: String(err) });
      });
    return () => {
      mounted = false;
    };
  }, [activeRun?.id, activeRun?.status, activeRun?.plan?.compareDesigns, designRevision]);

  const choiceDeadline = activeRun?.status === 'running' && !designReview?.decision ? designReview?.choiceDeadline : null;
  useEffect(() => {
    if (choiceDeadline && Date.parse(choiceDeadline) > Date.now()) setTab('preview');
  }, [choiceDeadline]);

  useEffect(() => {
    if (activeRun) {
      setComposeNew(false);
    }
  }, [activeRun?.id]);

  useEffect(() => {
    if (activeRun?.status === 'ready_for_review') {
      setTab('review');
    }
  }, [activeRun?.id, activeRun?.status]);

  // Reset node selection when switching runs
  useEffect(() => {
    setSelection(null);
  }, [activeRun?.id]);

  const pendingApprovals = approvals.filter((a) => a.status === 'pending');

  // Derive concise answers to the 3 core status questions from real DB state
  const liveSummary = useMemo(() => {
    if (!activeProject) {
      return {
        now: 'No repository opened yet',
        waiting: null as string | null,
        attention: null as string | null
      };
    }
    if (!activeRun || composeNew) {
      const blockerCount = readiness?.issues.filter((i) => i.severity === 'blocker').length ?? 0;
      return {
        now: `Ready to build in ${activeProject.name}`,
        waiting: null as string | null,
        attention: blockerCount > 0 ? `${blockerCount} setup blocker(s) need fixing before start` : null
      };
    }
    const runningTasks = tasks.filter((t) => t.status === 'running');
    const waitingTasks = tasks.filter((t) => t.waitingReason && ['pending', 'ready', 'paused'].includes(t.status));
    const failedTasks = tasks.filter((t) => t.status === 'failed');

    let nowText = '';
    if (runningTasks.length > 0) {
      const lead = runningTasks[0]!.title;
      nowText =
        runningTasks.length === 1
          ? `${lead} · 1 worker active`
          : `${lead} · ${runningTasks.length} workers active`;
    } else if (activeRun.status === 'waiting' && designReview?.waitReason) {
      nowText =
        designReview.lastErrorKind === 'quota_exhausted'
          ? 'Stitch quota reached'
          : designReview.lastErrorKind === 'invalid_key'
            ? `Reconnect Google Stitch for ${designReview.projectName ?? activeProject.name}`
            : 'Waiting for Google Stitch availability';
    } else if (activeRun.status === 'inspecting' || activeRun.status === 'planning') {
      nowText = 'Inspecting repository & planning dynamic DAG';
    } else if (activeRun.status === 'integrating') {
      nowText = 'Merging task worktrees onto integration branch';
    } else if (activeRun.status === 'verifying') {
      nowText = 'Running build, test, and interactive browser verification';
    } else if (activeRun.status === 'ready_for_review') {
      nowText = 'All tasks verified and ready for your review';
    } else if (activeRun.status === 'accepted') {
      nowText = 'Accepted cleanly into local branch';
    } else if (activeRun.status === 'failed') {
      nowText = 'Run stopped on an error';
    } else {
      nowText = `Run status: ${activeRun.status}`;
    }

    const waitParts: string[] = [];
    if (waitingTasks.length > 0) {
      waitParts.push(`${waitingTasks.length} task(s): ${waitingTasks[0]!.waitingReason}`);
    }
    if (designReview?.waitReason && activeRun.status === 'waiting') {
      waitParts.push(designReview.waitReason);
    }

    const attnParts: string[] = [];
    if (pendingApprovals.length > 0) {
      attnParts.push(`${pendingApprovals.length} approval request(s)`);
    }
    if (designReview?.lastErrorKind === 'invalid_key') {
      attnParts.push(`Reconnect Google Stitch for ${designReview.projectName ?? activeProject.name}`);
    }
    if (failedTasks.length > 0) {
      attnParts.push(`${failedTasks.length} failed task(s)`);
    }
    if (activeRun.status === 'ready_for_review') {
      attnParts.push('Accept or push reviewed changes');
    }

    return {
      now: nowText,
      waiting: waitParts[0] ?? null,
      attention: attnParts[0] ?? null
    };
  }, [activeProject, activeRun, composeNew, readiness, tasks, designReview, pendingApprovals]);

  const handleIssueFix = async (issue: ProjectReadinessIssue) => {
    if (!activeProject) return;
    if (issue.fixAction === 'init_git' || issue.fixAction === 'commit_initial') {
      setFixingGit(true);
      setError(null);
      try {
        await onInitGitRepo(
          activeProject.id,
          issue.fixAction === 'init_git',
          true
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setFixingGit(false);
      }
    } else if (issue.fixAction === 'open_workers') {
      onOpenConnections();
    } else if (issue.fixAction === 'open_project_settings') {
      onOpenProjectSettings();
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentPrompt.trim() || !activeProject) return;
    setSubmitting(true);
    setError(null);
    try {
      const planner = eligibleConnections.find(c => c.id === plannerConnId);
      await onStartRun(currentPrompt.trim(), planner?.id ?? null);
      setCurrentPrompt('');
      setComposeNew(false);
      setTab('canvas');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  if (!activeProject) {
    return (
      <main className="pane pane-center wf-canvas-scroll" style={{ display: 'grid', placeItems: 'center', padding: 32 }}>
        <div className="wf-launch-card" style={{ maxWidth: 560, textAlign: 'center', alignItems: 'center' }}>
          <div style={{ fontSize: 22, fontWeight: 700 }}>What should Sudhi build?</div>
          <div style={{ color: 'var(--text-secondary)', fontSize: 13, lineHeight: 1.5 }}>
            Open a repository folder, describe your goal once, and watch up to 10 parallel workers plan contracts, compare UI designs when needed, and verify the combined implementation.
          </div>
          <div style={{ display: 'flex', justifyContent: 'center', gap: 10, marginTop: 6 }}>
            <button className="btn btn-primary" onClick={onOpenFolder}>
              <FolderOpen size={14} /> Open Repository Folder
            </button>
            <button className="btn" onClick={onOpenConnections}>
              Manage Workers
            </button>
          </div>
        </div>
      </main>
    );
  }

  const showLaunchScreen = !activeRun || composeNew;
  const canLaunchRun =
    !submitting &&
    Boolean(currentPrompt.trim()) &&
    (readiness ? readiness.canStart : eligibleConnections.length > 0);

  return (
    <main className="pane pane-center" style={{ minHeight: 0 }}>
      {/* Top 3-Question Live Status Strip */}
      <div className="wf-status-strip">
        <div className="wf-q-group">
          <span className="badge badge-accent">
            <Activity size={11} /> Now: {liveSummary.now}
          </span>
          {liveSummary.waiting && (
            <span className="badge badge-warn">
              <Clock size={11} /> Waiting: {liveSummary.waiting}
            </span>
          )}
          {liveSummary.attention && (
            <span className="badge badge-danger">
              <AlertTriangle size={11} /> Attention: {liveSummary.attention}
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {activeRun && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setComposeNew((v) => !v)}
            >
              <Plus size={12} /> {composeNew ? 'Back to Run' : 'New Run'}
            </button>
          )}
        </div>
      </div>

      {/* Mode Switcher Bar when viewing a Run */}
      {!showLaunchScreen && activeRun && (
        <div className="pane-header">
          <div className="tabs" role="tablist" aria-label="Workspace view">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'canvas'}
              className={`tab-btn ${tab === 'canvas' ? 'active' : ''}`}
              onClick={() => setTab('canvas')}
            >
              <Workflow size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
              Canvas
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'list'}
              className={`tab-btn ${tab === 'list' ? 'active' : ''}`}
              onClick={() => setTab('list')}
            >
              <List size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
              List ({tasks.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'preview'}
              className={`tab-btn ${tab === 'preview' ? 'active' : ''}`}
              onClick={() => setTab('preview')}
            >
              <Eye size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
              Design vs Screen
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'review'}
              className={`tab-btn ${tab === 'review' ? 'active' : ''}`}
              onClick={() => setTab('review')}
            >
              <GitPullRequest size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
              Review & Publish
              {activeRun.status === 'ready_for_review' && (
                <span className="badge badge-success" style={{ marginLeft: 6 }}>
                  Ready
                </span>
              )}
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {runs.length > 0 && (
              <select
                className="select"
                style={{ width: 210 }}
                value={activeRun.id}
                onChange={(e) => onSelectRun(e.target.value)}
              >
                {runs.map((r) => (
                  <option key={r.id} value={r.id}>
                    [{r.status}] {r.prompt.slice(0, 32)}
                  </option>
                ))}
              </select>
            )}
            {['inspecting', 'planning', 'running', 'waiting', 'integrating', 'verifying'].includes(activeRun.status) && (
              <button className="btn btn-sm" onClick={() => onPauseRun(activeRun.id)} title="Pause">
                <Pause size={12} />
              </button>
            )}
            {['paused', 'failed', 'waiting'].includes(activeRun.status) && (
              <button className="btn btn-sm btn-primary" onClick={() => onResumeRun(activeRun.id)} title="Resume">
                <RotateCcw size={12} />
              </button>
            )}
            {!['accepted', 'cancelled', 'failed'].includes(activeRun.status) && (
              <button className="btn btn-sm btn-danger" onClick={() => onCancelRun(activeRun.id)} title="Cancel">
                <Square size={12} />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Main Content Area */}
      {showLaunchScreen ? (
        <div className="wf-canvas-scroll">
          <div className="wf-launch-wrap">
            <form className="wf-launch-card" onSubmit={handleSubmit}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: 19, fontWeight: 700 }}>What should Sudhi build?</h2>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
                    Describe the change once. Sudhi splits contracts, independent workers, and visual checks automatically.
                  </div>
                </div>
                {runs.length > 0 && (
                  <select
                    className="select"
                    style={{ width: 220 }}
                    value=""
                    onChange={(e) => {
                      if (e.target.value) {
                        setComposeNew(false);
                        onSelectRun(e.target.value);
                      }
                    }}
                  >
                    <option value="">Inspect recent run...</option>
                    {runs.map((r) => (
                      <option key={r.id} value={r.id}>
                        [{r.status}] {r.prompt.slice(0, 34)}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {/* Folder bar */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  background: 'var(--bg-root)',
                  border: '1px solid var(--border)',
                  borderRadius: 10,
                  padding: '8px 12px'
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 12, fontWeight: 600 }}>{activeProject.name}</div>
                  <div className="mono wf-truncate" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {activeProject.rootPath}
                  </div>
                </div>
                <button type="button" className="btn btn-sm" onClick={onOpenFolder}>
                  <FolderOpen size={12} /> Change Folder
                </button>
              </div>

              {/* Prompt Box (text preserved across fixes) */}
              <textarea
                className="textarea"
                rows={5}
                style={{ fontSize: 13.5, lineHeight: 1.5 }}
                placeholder="Example: Add an employee shift batch approval form with REST endpoints, Zod validation, and end-to-end Playwright verification..."
                value={currentPrompt}
                onChange={(e) => setCurrentPrompt(e.target.value)}
              />

              {error && <div className="error-banner">{error}</div>}

              {/* Inline Controls Bar: Attach design + Planner + Start run */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <button type="button" className="btn btn-sm" onClick={onAttachFile}>
                    <Paperclip size={12} /> Attach design ({attachments.length})
                  </button>
                  <select
                    className="select"
                    style={{ width: 220 }}
                    value={eligibleConnections.some(c => c.id === plannerConnId) ? plannerConnId : ''}
                    onChange={(e) => setPlannerConnId(e.target.value)}
                  >
                    <option value="">Auto-select Antigravity planner</option>
                    {eligibleConnections.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.displayLabel} ({c.provider === 'managed_api' ? 'Pool' : c.provider})
                      </option>
                    ))}
                  </select>
                </div>

                <button
                  className="btn btn-primary"
                  type="submit"
                  disabled={!canLaunchRun}
                >
                  <Play size={14} />
                  {submitting ? 'Starting run...' : 'Start run'}
                </button>
              </div>

              {/* Inline Readiness Blockers & One-Click Fix Actions beside Start run */}
              {readiness && readiness.issues.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
                  {readiness.issues.map((issue, idx) => (
                    <div
                      key={`${issue.code}-${idx}`}
                      className={issue.severity === 'blocker' ? 'error-banner' : 'warn-banner'}
                      style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 700, fontSize: 12 }}>{issue.title}</div>
                        <div style={{ fontSize: 11, opacity: 0.9 }}>{issue.detail}</div>
                      </div>
                      {issue.fixAction && issue.fixLabel && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ whiteSpace: 'nowrap' }}
                          disabled={fixingGit}
                          onClick={() => handleIssueFix(issue)}
                        >
                          <Wrench size={12} /> {fixingGit ? 'Fixing...' : issue.fixLabel}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </form>
          </div>
        </div>
      ) : (
        activeRun && (
          <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
            {/* Inline Approvals, Errors, Stitch Wait Card, and Steering */}
            {(pendingApprovals.length > 0 || activeRun.errorMessage || (activeRun.status === 'waiting' && activeRun.plan?.compareDesigns)) && (
              <div style={{ padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: 8, borderBottom: '1px solid var(--border)', maxHeight: 260, overflowY: 'auto' }}>
                {pendingApprovals.map((app) => (
                  <ApprovalCard key={app.id} approval={app} onResolve={onResolveApproval} />
                ))}
                {activeRun.errorMessage && (
                  <div className="error-banner" style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                    <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
                    <div>{activeRun.errorMessage}</div>
                  </div>
                )}
                {activeRun.status === 'waiting' && activeRun.plan?.compareDesigns && (
                  <DesignComparison
                    key={`wait-${activeRun.id}`}
                    runId={activeRun.id}
                    review={designReview}
                    loadError={loadedReview?.error}
                    running={false}
                  />
                )}
              </div>
            )}

            {/* Follow-up / Steer strip during or after active run */}
            {!['accepted', 'cancelled'].includes(activeRun.status) && (tab === 'canvas' || tab === 'list') && (
              <form
                style={{
                  display: 'flex',
                  gap: 8,
                  padding: '8px 14px',
                  borderBottom: '1px solid var(--border)',
                  background: 'var(--bg-panel)'
                }}
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!steerMsg.trim()) return;
                  setSteering(true);
                  setError(null);
                  try {
                    await onSteerRun(activeRun.id, steerMsg.trim());
                    setSteerMsg('');
                  } catch (err) {
                    setError(err instanceof Error ? err.message : String(err));
                  } finally {
                    setSteering(false);
                  }
                }}
              >
                <input
                  className="input"
                  placeholder="Steer active workers or send a follow-up instruction..."
                  value={steerMsg}
                  onChange={(e) => setSteerMsg(e.target.value)}
                />
                <button
                  className="btn btn-primary btn-sm"
                  type="submit"
                  disabled={steering || !steerMsg.trim()}
                >
                  {steering ? 'Sending...' : 'Send Follow-Up'}
                </button>
              </form>
            )}

            {tab === 'canvas' && (
              <div className="wf-canvas-layout">
                <WorkflowCanvas
                  run={activeRun}
                  tasks={tasks}
                  approvals={approvals}
                  designReview={designReview}
                  selection={selection}
                  onSelectNode={(sel) => setSelection(sel)}
                  onOpenWorkers={onOpenConnections}
                  onOpenReview={() => setTab('review')}
                />
                {selection && (
                  <NodeInspectorPanel
                    selection={selection}
                    run={activeRun}
                    tasks={tasks}
                    events={events}
                    approvals={approvals}
                    designReview={designReview}
                    onClose={() => setSelection(null)}
                    onRetryTask={onRetryTask}
                    onOpenWorkers={onOpenConnections}
                    onOpenReview={() => setTab('review')}
                    onOpenPreviews={() => setTab('preview')}
                  />
                )}
              </div>
            )}

            {tab === 'list' && (
              <div className="wf-canvas-layout">
                <div className="pane-scroll" style={{ flex: 1 }}>
                  {tasks.length === 0 ? (
                    <div className="card" style={{ color: 'var(--text-muted)' }}>
                      Inspecting repository and generating dynamic tasks...
                    </div>
                  ) : (
                    <table className="table" role="grid" aria-label="Workflow task list">
                      <thead>
                        <tr>
                          <th>Task</th>
                          <th>Status</th>
                          <th>Worker</th>
                          <th>Model & Effort</th>
                          <th>Waiting / Blocker</th>
                        </tr>
                      </thead>
                      <tbody>
                        {tasks.map((t, index) => {
                          const isSelected = selection?.type === 'task' && selection.taskId === t.id;
                          return (
                            <tr
                              key={t.id}
                              tabIndex={0}
                              style={{
                                cursor: 'pointer',
                                background: isSelected ? 'var(--accent-soft)' : undefined
                              }}
                              onClick={() => setSelection({ type: 'task', taskId: t.id })}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  setSelection({ type: 'task', taskId: t.id });
                                } else if (e.key === 'ArrowDown' && index < tasks.length - 1) {
                                  e.preventDefault();
                                  setSelection({ type: 'task', taskId: tasks[index + 1]!.id });
                                } else if (e.key === 'ArrowUp' && index > 0) {
                                  e.preventDefault();
                                  setSelection({ type: 'task', taskId: tasks[index - 1]!.id });
                                }
                              }}
                            >
                              <td>
                                <div style={{ fontWeight: 600 }}>{t.title}</div>
                                <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                  {t.taskKey} · {t.kind}
                                </div>
                              </td>
                              <td>
                                <span
                                  className={`badge ${
                                    t.status === 'completed'
                                      ? 'badge-success'
                                      : t.status === 'failed'
                                        ? 'badge-danger'
                                        : t.status === 'running'
                                          ? 'badge-accent'
                                          : 'badge-warn'
                                  }`}
                                >
                                  {t.status}
                                </span>
                              </td>
                              <td>{t.assignedLabel ?? t.preferredProvider ?? 'Any'}</td>
                              <td className="mono" style={{ fontSize: 11 }}>
                                {(t.acceptedModel ?? t.routing?.modelId ?? 'default') +
                                  ' · ' +
                                  (t.acceptedEffort ?? t.routing?.effort ?? 'auto')}
                              </td>
                              <td style={{ fontSize: 11, color: t.errorMessage ? '#fca5a5' : '#fde68a' }}>
                                {t.errorMessage ?? t.waitingReason ?? '—'}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
                {selection && (
                  <NodeInspectorPanel
                    selection={selection}
                    run={activeRun}
                    tasks={tasks}
                    events={events}
                    approvals={approvals}
                    designReview={designReview}
                    onClose={() => setSelection(null)}
                    onRetryTask={onRetryTask}
                    onOpenWorkers={onOpenConnections}
                    onOpenReview={() => setTab('review')}
                    onOpenPreviews={() => setTab('preview')}
                  />
                )}
              </div>
            )}

            {tab === 'preview' && (
              <div className="pane-scroll">
                <div className="split-preview">
                  {activeRun.plan?.compareDesigns ? (
                    <DesignComparison
                      key={activeRun.id}
                      runId={activeRun.id}
                      review={designReview}
                      loadError={loadedReview?.error}
                      running={activeRun.status === 'running'}
                    />
                  ) : (
                    <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <div className="section-label">
                        <span>Approved Design Handoff (Read-Only)</span>
                        <span className="badge badge-accent">External</span>
                      </div>
                      {!attachmentPreview ? (
                        <div style={{ color: 'var(--text-muted)' }}>
                          Attach an HTML or image handoff file in the sidebar to inspect it here.
                        </div>
                      ) : attachmentPreview.mediaType === 'text/html' && attachmentPreview.text ? (
                        <iframe
                          title="Design Attachment"
                          className="preview-frame"
                          sandbox=""
                          srcDoc={attachmentPreview.text}
                        />
                      ) : attachmentPreview.dataUrl ? (
                        <img
                          src={attachmentPreview.dataUrl}
                          alt="Attached design"
                          style={{ maxWidth: '100%', borderRadius: 8, border: '1px solid var(--border)' }}
                        />
                      ) : (
                        <pre className="diff-box">{attachmentPreview.text}</pre>
                      )}
                    </div>
                  )}

                  <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div className="section-label">
                      <span>Implemented Screen Evidence</span>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        {activeProject.acceptanceConfig.previewUrl && (
                          <button
                            className="btn btn-sm"
                            onClick={() => setShowLiveIframe((v) => !v)}
                          >
                            {showLiveIframe ? 'Show Screenshots' : 'Open Live Preview URL'}
                          </button>
                        )}
                        <span className="badge">Browser Verifier</span>
                      </div>
                    </div>
                    {showLiveIframe && activeProject.acceptanceConfig.previewUrl ? (
                      <iframe
                        title="Live Screen Preview"
                        className="preview-frame"
                        src={activeProject.acceptanceConfig.previewUrl}
                      />
                    ) : !activeRun.verificationSummary?.browserChecks.length ? (
                      <div style={{ color: 'var(--text-muted)' }}>
                        No live browser verification screenshots recorded for this run yet. Configure a
                        Preview URL in Project Settings or run a UI verification task.
                      </div>
                    ) : (
                      activeRun.verificationSummary.browserChecks.map((b, i) => (
                        <div key={i} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <strong>{b.title}</strong>
                            <span className={`badge ${b.passed ? 'badge-success' : 'badge-danger'}`}>
                              {b.passed ? 'Passed' : 'Failed'}
                            </span>
                          </div>
                          {b.screenshotDataUrl && (
                            <img
                              src={b.screenshotDataUrl}
                              alt={`${b.title} desktop`}
                              style={{ width: '100%', borderRadius: 8, border: '1px solid var(--border)' }}
                            />
                          )}
                          {b.mobileScreenshotDataUrl && (
                            <img
                              src={b.mobileScreenshotDataUrl}
                              alt={`${b.title} mobile`}
                              style={{ width: '100%', maxWidth: 220, borderRadius: 8, border: '1px solid var(--border)' }}
                            />
                          )}
                          {b.error && <div className="error-banner">{b.error}</div>}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            )}

            {tab === 'review' && (
              <div className="pane-scroll">
                <ReviewPanel
                  snapshot={snapshot}
                  onAcceptRun={onAcceptRun}
                  onPushRun={onPushRun}
                />
              </div>
            )}
          </div>
        )
      )}

      {/* Reconnect Google Stitch Pop-up (ONLY when Google needs fresh authorization, NEVER on quota exhaustion) */}
      {activeRun?.status === 'waiting' &&
        designReview?.lastErrorKind === 'invalid_key' &&
        designReview?.stitchAccountId &&
        !dismissedReconnect[activeRun.id] && (
          <div className="modal-backdrop">
            <div className="modal-card" style={{ width: 'min(480px, 100%)', padding: 20, gap: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ fontWeight: 700, fontSize: 15 }}>
                  Reconnect Google Stitch for {designReview.projectName ?? activeProject.name}
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    setDismissedReconnect((prev) => ({ ...prev, [activeRun.id]: true }))
                  }
                >
                  <X size={13} />
                </button>
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                Google needs fresh browser sign-in or device verification for this account. Complete verification on Google’s page; Sudhi AI will preserve your saved OpenAI preview and resume this exact run automatically.
              </div>
              {stitchReconnectErr && <div className="error-banner">{stitchReconnectErr}</div>}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={reconnectingStitch}
                  onClick={() =>
                    setDismissedReconnect((prev) => ({ ...prev, [activeRun.id]: true }))
                  }
                >
                  Later
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={reconnectingStitch}
                  onClick={async () => {
                    if (!designReview.stitchAccountId) return;
                    setReconnectingStitch(true);
                    setStitchReconnectErr(null);
                    try {
                      await window.sudhi.connectStitchOAuth({
                        accountId: designReview.stitchAccountId
                      });
                    } catch (err) {
                      setStitchReconnectErr(err instanceof Error ? err.message : String(err));
                    } finally {
                      setReconnectingStitch(false);
                    }
                  }}
                >
                  {reconnectingStitch ? 'Waiting for Google sign-in...' : 'Open Google sign-in'}
                </button>
              </div>
            </div>
          </div>
        )}
    </main>
  );
};
