import React from 'react';
import {
  FolderOpen,
  FileCode2,
  Paperclip,
  Trash2,
  Settings,
  Plug,
  GitBranch,
  ShieldCheck,
  Database
} from 'lucide-react';
import type { WorkspaceSnapshot } from '../../electron/shared/types';

export const Sidebar: React.FC<{
  snapshot: WorkspaceSnapshot;
  onOpenFolder: () => void;
  onSelectProject: (projectId: string) => void;
  onAttachFile: () => void;
  onRemoveAttachment: (id: string) => void;
  onSelectAttachment: (filePath: string) => void;
  onOpenConnections: () => void;
  onOpenProjectSettings: () => void;
}> = ({
  snapshot,
  onOpenFolder,
  onSelectProject,
  onAttachFile,
  onRemoveAttachment,
  onSelectAttachment,
  onOpenConnections,
  onOpenProjectSettings
}) => {
  const { activeProject, projects, attachments, connections, inspection, database } = snapshot;

  const connectedCount = connections.filter((c) => c.status === 'connected').length;
  const attentionCount = connections.filter((c) =>
    ['needs_auth', 'rate_limited', 'error', 'cli_missing'].includes(c.status)
  ).length;

  return (
    <aside className="pane">
      <div className="pane-header">
        <div className="brand-row">
          <div className="brand-mark">S</div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 14 }}>Sudhi AI</div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              Desktop Orchestrator
            </div>
          </div>
        </div>
        <span className="badge badge-success" title="PostgreSQL connected">
          <Database size={11} />
          {database.databaseName ?? 'PG'}
        </span>
      </div>

      <div className="pane-scroll">
        <div>
          <div className="section-label">
            <span>Projects</span>
            <button className="btn btn-sm" onClick={onOpenFolder}>
              <FolderOpen size={12} /> Open
            </button>
          </div>
          {projects.length === 0 ? (
            <div className="card" style={{ color: 'var(--text-muted)' }}>
              No project opened yet. Click <strong>Open</strong> to select any repository folder.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {projects.map((p) => {
                const isActive = p.id === activeProject?.id;
                return (
                  <button
                    key={p.id}
                    className={`list-item ${isActive ? 'active' : ''}`}
                    onClick={() => onSelectProject(p.id)}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {p.name}
                      </div>
                      <div
                        className="mono"
                        style={{
                          fontSize: 11,
                          color: 'var(--text-muted)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap'
                        }}
                      >
                        {p.rootPath}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {activeProject && (
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontWeight: 600 }}>Project Controls</span>
              <button className="btn btn-sm" onClick={onOpenProjectSettings}>
                <Settings size={12} /> Configure
              </button>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              <span className="badge">
                <GitBranch size={11} />
                {inspection?.isGitRepo
                  ? inspection.gitBranch ?? activeProject.defaultBranch
                  : 'Not a Git repo'}
              </span>
              {inspection && (
                <span className={`badge ${inspection.dirtyFiles.length > 0 ? 'badge-warn' : ''}`}>
                  {inspection.dirtyFiles.length} local edit(s)
                </span>
              )}
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
              <ShieldCheck size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
              Authorized providers:{' '}
              {activeProject.allowedProviders.length > 0
                ? activeProject.allowedProviders.join(', ')
                : 'None authorized yet'}
            </div>
          </div>
        )}

        <div>
          <div className="section-label">
            <span>Read-Only Attachments</span>
            <button
              className="btn btn-sm"
              disabled={!activeProject}
              onClick={onAttachFile}
            >
              <Paperclip size={12} /> Attach
            </button>
          </div>
          {!activeProject ? (
            <div style={{ color: 'var(--text-muted)', fontSize: 12 }}>
              Open a project to attach external HTML/design files outside the repo.
            </div>
          ) : attachments.length === 0 ? (
            <div style={{ color: 'var(--text-muted)', fontSize: 12 }}>
              No external handoff files attached.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {attachments.map((att) => (
                <div key={att.id} className="card" style={{ padding: '8px 10px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                    <button
                      style={{
                        background: 'transparent',
                        border: 'none',
                        padding: 0,
                        textAlign: 'left',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        minWidth: 0,
                        flex: 1
                      }}
                      onClick={() => onSelectAttachment(att.filePath)}
                    >
                      <FileCode2 size={14} color="#6aa0ff" style={{ flexShrink: 0 }} />
                      <span
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          fontWeight: 600
                        }}
                      >
                        {att.label}
                      </span>
                    </button>
                    <button
                      className="btn btn-sm"
                      style={{ padding: '2px 5px' }}
                      onClick={() => onRemoveAttachment(att.id)}
                      title="Detach"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                  <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                    <span className="badge badge-accent">READ-ONLY</span>
                    <span className="badge">{att.mediaType}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div>
          <div className="section-label">
            <span>Workers</span>
            <button className="btn btn-sm" onClick={onOpenConnections}>
              <Plug size={12} /> Manage
            </button>
          </div>
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>Ready / Connected</span>
              <span className="badge badge-success">{connectedCount}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>Needs Attention</span>
              <span className={`badge ${attentionCount > 0 ? 'badge-warn' : ''}`}>
                {attentionCount}
              </span>
            </div>
            {connections.map((c) => {
              const quotaUnknown =
                c.status === 'connected' &&
                (!c.quota ||
                  c.quota.buckets.length === 0 ||
                  c.lastError?.startsWith('Quota unknown') ||
                  c.lastError?.startsWith('Quota unavailable'));
              return (
              <div
                key={c.id}
                style={{
                  borderTop: '1px solid var(--border)',
                  paddingTop: 6,
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 6
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap'
                    }}
                  >
                    {c.displayLabel}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {c.provider === 'managed_api' ? 'Project Pool' : c.provider} ·{' '}
                    {c.planTier ? `${c.planTier} · ` : ''}
                    {c.activeSessions}/{Math.min(10, c.maxConcurrency ?? 1)} active
                  </div>
                </div>
                <span
                  className={`badge ${
                    c.status === 'connected'
                      ? 'badge-success'
                      : c.status === 'rate_limited' || c.status === 'connecting'
                        ? 'badge-warn'
                        : 'badge-danger'
                  }`}
                >
                  {quotaUnknown ? 'quota unknown' : c.status}
                </span>
              </div>
              );
            })}
          </div>
        </div>
      </div>
    </aside>
  );
};
