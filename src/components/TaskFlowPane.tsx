import React, { useState } from 'react';
import { ArrowDown, Pause, Play, Square, GitBranch, Clock } from 'lucide-react';
import type { TaskRecord, WorkspaceSnapshot } from '../../electron/shared/types';

export const TaskFlowPane: React.FC<{
  snapshot: WorkspaceSnapshot;
  onPauseRun: (runId: string) => Promise<void>;
  onResumeRun: (runId: string) => Promise<void>;
  onCancelRun: (runId: string) => Promise<void>;
}> = ({ snapshot, onPauseRun, onResumeRun, onCancelRun }) => {
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const { activeRun, tasks, teamSummary } = snapshot;

  const selectedTask: TaskRecord | null =
    tasks.find((t) => t.id === selectedTaskId) ?? tasks[0] ?? null;
  const route = activeRun?.plan?.tasks.find(task => task.key === selectedTask?.taskKey)?.routing;
  const prerequisites = tasks.filter((task) => selectedTask?.dependencies.includes(task.taskKey));
  const dependents = selectedTask
    ? tasks.filter((task) => task.dependencies.includes(selectedTask.taskKey))
    : [];

  return (
    <aside className="pane">
      <div className="pane-header">
        <div style={{ fontWeight: 700, fontSize: 14 }}>Live Task Flow & Team Board</div>
        {activeRun && activeRun.ownerMachine === snapshot.localMachine && (
          <div style={{ display: 'flex', gap: 6 }}>
            {['inspecting', 'planning', 'running', 'waiting', 'integrating', 'verifying'].includes(
              activeRun.status
            ) && (
              <button
                className="btn btn-sm"
                onClick={() => onPauseRun(activeRun.id)}
                title="Pause Run"
              >
                <Pause size={12} /> Pause
              </button>
            )}
            {['paused', 'waiting', 'failed'].includes(activeRun.status) && (
              <button
                className="btn btn-sm btn-primary"
                onClick={() => onResumeRun(activeRun.id)}
                title={activeRun.status === 'waiting' ? 'Retry Now' : 'Resume Run'}
              >
                <Play size={12} /> {activeRun.status === 'waiting' ? 'Retry Now' : 'Resume'}
              </button>
            )}
            {!['accepted', 'cancelled'].includes(activeRun.status) && (
              <button
                className="btn btn-sm btn-danger"
                onClick={() => onCancelRun(activeRun.id)}
                title="Cancel Run & Clean Worktrees"
              >
                <Square size={12} /> Cancel
              </button>
            )}
          </div>
        )}
      </div>

      <div className="pane-scroll">
        {activeRun?.plan?.compareDesigns && <section className="card design-card" aria-label="Design workflow">
          <div className="section-label">Design workflow</div>
          <div>Google Stitch + OpenAI Codex</div>
          <ArrowDown size={14} aria-hidden="true" />
          <div>Choose a preview within one minute, or let Antigravity decide</div>
          <ArrowDown size={14} aria-hidden="true" />
          <div>Antigravity implements the selected design</div>
        </section>}
        {/* Live Team / Provider Board */}
        <div className="card" style={{ padding: 10 }}>
          <div className="section-label">Provider capacity</div>
          <table className="table">
            <thead>
              <tr>
                <th>Provider</th>
                <th title="Distinct identities reported by the provider">Accounts</th>
                <th>Active</th>
                <th>Ready</th>
                <th>Alert</th>
              </tr>
            </thead>
            <tbody>
              {teamSummary.map((row) => (
                <tr key={row.provider}>
                  <td style={{ fontWeight: 600 }}>
                    {{ antigravity: 'Antigravity', codex: 'Codex', managed_api: 'Managed API' }[row.provider]}
                  </td>
                  <td>{row.distinctAccounts}</td>
                  <td>{row.workingSessions}</td>
                  <td title={`${row.totalConnections} saved connection(s)`}>{row.readyConnections}</td>
                  <td>
                    {row.needsAttention > 0 ? (
                      <span className="badge badge-warn">{row.needsAttention}</span>
                    ) : (
                      '—'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Task List */}
        <div>
          <div className="section-label">
            <span>Run Tasks ({tasks.length})</span>
            {activeRun?.baseCommit && (
              <span className="mono" style={{ fontSize: 11 }}>
                base:{activeRun.baseCommit.slice(0, 7)}
              </span>
            )}
          </div>

          {tasks.length === 0 ? (
            <div className="card" style={{ color: 'var(--text-muted)' }}>
              No tasks scheduled yet. Start a prompt to inspect and derive the dynamic task plan.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {tasks.map((t) => (
                <button
                  key={t.id}
                  className={`list-item ${selectedTask?.id === t.id ? 'active' : ''}`}
                  style={{
                    border: '1px solid var(--border)',
                    background:
                      selectedTask?.id === t.id ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                    flexDirection: 'column',
                    alignItems: 'stretch',
                    gap: 4
                  }}
                  onClick={() => setSelectedTaskId(t.id)}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                    <span style={{ fontWeight: 600 }}>{t.title}</span>
                    <span
                      className={`badge ${
                        t.status === 'completed'
                          ? 'badge-success'
                          : t.status === 'failed' || t.status === 'cancelled'
                            ? 'badge-danger'
                            : t.status === 'running'
                              ? 'badge-accent'
                              : 'badge-warn'
                      }`}
                    >
                      {t.status}
                    </span>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                    {t.assignedLabel ?? t.preferredProvider ?? 'Unassigned'} · attempt{' '}
                    {t.attemptCount}/{t.maxAttempts}
                  </div>
                  {t.waitingReason && (
                    <div style={{ fontSize: 11, color: '#fcd34d', display: 'flex', gap: 4 }}>
                      <Clock size={11} style={{ marginTop: 2, flexShrink: 0 }} />
                      <span>{t.waitingReason}</span>
                    </div>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Selected Task Inspector */}
        {selectedTask && (
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="section-label">Task Inspector — {selectedTask.taskKey}</div>
            <div style={{ fontWeight: 700 }}>{selectedTask.title}</div>
            {route && <div>Antigravity routing · {route.modelId ?? 'connection family'} · {route.effort} effort<br />{route.reason}</div>}
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              {selectedTask.description}
            </div>

            {selectedTask.branchName && (
              <div className="mono" style={{ fontSize: 11, color: '#93c5fd' }}>
                <GitBranch size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                {selectedTask.branchName}
              </div>
            )}

            {(prerequisites.length > 0 || dependents.length > 0) && (
              <div className="task-dependency-flow" aria-label="Task dependencies">
                {prerequisites.length > 0 && (
                  <>
                    <div className="task-dependency-row" aria-label="Prerequisite tasks">
                      {prerequisites.map((task) => (
                        <button className="btn btn-sm" key={task.id} onClick={() => setSelectedTaskId(task.id)}>
                          {task.title}
                        </button>
                      ))}
                    </div>
                    <ArrowDown size={14} aria-hidden="true" />
                  </>
                )}
                <div className="task-dependency-current">{selectedTask.title}</div>
                {dependents.length > 0 && (
                  <>
                    <ArrowDown size={14} aria-hidden="true" />
                    <div className="task-dependency-row" aria-label="Dependent tasks">
                      {dependents.map((task) => (
                        <button className="btn btn-sm" key={task.id} onClick={() => setSelectedTaskId(task.id)}>
                          {task.title}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}

            <div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 3 }}>
                Owned Files ({selectedTask.requiresEdit ? 'Write-Isolated' : 'Read-Only'})
              </div>
              <div className="mono" style={{ fontSize: 11 }}>
                {selectedTask.ownedFiles.length > 0
                  ? selectedTask.ownedFiles.join('\n')
                  : 'None'}
              </div>
            </div>

            {selectedTask.apiContract && (
              <div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 3 }}>
                  Shared API Contract
                </div>
                <div style={{ fontSize: 12 }}>{selectedTask.apiContract.summary}</div>
              </div>
            )}

            {selectedTask.errorMessage && (
              <div className="error-banner" style={{ fontSize: 12 }}>
                {selectedTask.errorMessage}
              </div>
            )}

            {selectedTask.outputSummary && (
              <div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 3 }}>
                  Worker Output Summary
                </div>
                <pre
                  className="diff-box"
                  style={{ maxHeight: 160, whiteSpace: 'pre-wrap' }}
                >
                  {selectedTask.outputSummary}
                </pre>
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
};
