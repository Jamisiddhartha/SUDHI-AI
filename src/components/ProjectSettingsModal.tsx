import React, { useState } from 'react';
import { X, Shield } from 'lucide-react';
import type {
  ProjectAcceptanceConfig,
  ProjectRecord,
  ProviderType,
  StitchAccountRecord
} from '../../electron/shared/types';

const ALL_PROVIDERS: Array<{ id: ProviderType; label: string }> = [
  { id: 'antigravity', label: 'Google Antigravity (ACP)' },
  { id: 'codex', label: 'ChatGPT / OpenAI Codex' },
  { id: 'managed_api', label: 'Organization Capacity (API / Cloud)' }
];

export const ProjectSettingsModal: React.FC<{
  project: ProjectRecord;
  stitchAccounts?: StitchAccountRecord[];
  onClose: () => void;
  onSave: (input: {
    projectId: string;
    allowedProviders: ProviderType[];
    acceptanceConfig: ProjectAcceptanceConfig;
    defaultBranch: string;
  }) => Promise<void>;
}> = ({ project, stitchAccounts = [], onClose, onSave }) => {
  const [allowed, setAllowed] = useState<ProviderType[]>(project.allowedProviders);
  const [defaultBranch, setDefaultBranch] = useState(project.defaultBranch);
  const [buildCommand, setBuildCommand] = useState(project.acceptanceConfig.buildCommand ?? '');
  const [testCommand, setTestCommand] = useState(project.acceptanceConfig.testCommand ?? '');
  const [devCommand, setDevCommand] = useState(project.acceptanceConfig.devCommand ?? '');
  const [previewUrl, setPreviewUrl] = useState(project.acceptanceConfig.previewUrl ?? '');
  const [designMode, setDesignMode] = useState<NonNullable<ProjectAcceptanceConfig['designComparison']>>(project.acceptanceConfig.designComparison ?? 'off');
  const [stitchAccountId, setStitchAccountId] = useState<string>(project.acceptanceConfig.stitchAccountId ?? '');
  const [workers, setWorkers] = useState(project.acceptanceConfig.antigravityWorkers ?? 'local');
  const [saving, setSaving] = useState(false);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await onSave({
        projectId: project.id,
        allowedProviders: allowed,
        defaultBranch: defaultBranch.trim() || project.defaultBranch,
        acceptanceConfig: {
          ...project.acceptanceConfig,
          designComparison: designMode,
          stitchAccountId: stitchAccountId || null,
          antigravityWorkers: workers,
          designFallbackPolicy: 'wait_for_both',
          buildCommand: buildCommand.trim() || null,
          testCommand: testCommand.trim() || null,
          devCommand: devCommand.trim() || null,
          previewUrl: previewUrl.trim() || null
        }
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card" style={{ width: 'min(620px, 100%)' }}>
        <div className="pane-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Shield size={16} color="#6aa0ff" />
            <div style={{ fontWeight: 700 }}>Project Policy & Verification — {project.name}</div>
          </div>
          <button className="btn btn-sm" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
        <form onSubmit={handleSave} className="pane-scroll">
          <div>
            <div className="section-label">Authorized Providers for Repository Source</div>
            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {ALL_PROVIDERS.map((p) => (
                <label key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <input
                    type="checkbox"
                    checked={allowed.includes(p.id)}
                    onChange={(e) => {
                      setAllowed((prev) =>
                        e.target.checked ? [...prev, p.id] : prev.filter((x) => x !== p.id)
                      );
                    }}
                  />
                  <span>{p.label}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <label htmlFor="agy-workers" className="section-label">Antigravity implementation workers</label>
            <select id="agy-workers" className="select" value={workers} onChange={event => setWorkers(event.target.value as typeof workers)}>
              <option value="local">Signed-in local Antigravity CLI</option>
              <option value="managed_gemini">Project-authorized Gemini API connections</option>
            </select>
            {workers === 'managed_gemini' && <div>Enable Antigravity and Organization Capacity above, then add each billed Gemini worker in Connections. Independent tasks share the authorized pool.</div>}
            <label htmlFor="design-mode" className="section-label">Automatic design comparison</label>
            <select id="design-mode" className="select" value={designMode}
              onChange={event => setDesignMode(event.target.value as typeof designMode)}>
              <option value="off">Off</option>
              <option value="auto">When the prompt needs a new or redesigned interface</option>
              <option value="always">For every prompt without an attached design</option>
            </select>
            <label htmlFor="stitch-account-select" className="section-label">
              Google Stitch account for {project.name}
            </label>
            <select
              id="stitch-account-select"
              className="select"
              value={stitchAccountId}
              onChange={(event) => setStitchAccountId(event.target.value)}
            >
              <option value="">
                {stitchAccounts.length <= 1
                  ? 'Auto (single connected account or legacy key)'
                  : 'Select Google Stitch account (required when multiple connected)'}
              </option>
              {stitchAccounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.displayLabel}
                  {acc.accountEmail ? ` (${acc.accountEmail})` : ''}
                  {acc.gcpProjectId ? ` · ${acc.gcpProjectId}` : ''}
                </option>
              ))}
            </select>
            <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
              Only the assigned account’s encrypted tokens are used for this repository. Other accounts are never used silently.
            </div>
            <div>Send the prompt to Google Stitch and OpenAI Codex. Codex compares both previews, then Antigravity implements the selected design. Attached HTML or images take precedence.</div>
            <div>Implementation starts after both previews have been compared. Interrupted runs keep their completed preview.</div>
            <div className="section-label">Verification & Preview Commands (Per Project)</div>
            <div>
              <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>Target Branch</label>
              <input
                className="input mono"
                value={defaultBranch}
                onChange={(e) => setDefaultBranch(e.target.value)}
              />
            </div>
            <div>
              <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>Build Command</label>
              <input
                className="input mono"
                placeholder="e.g. npm run build"
                value={buildCommand}
                onChange={(e) => setBuildCommand(e.target.value)}
              />
            </div>
            <div>
              <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>Test Command</label>
              <input
                className="input mono"
                placeholder="e.g. npm test"
                value={testCommand}
                onChange={(e) => setTestCommand(e.target.value)}
              />
            </div>
            <div>
              <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                Preview Dev Server Command (optional)
              </label>
              <input
                className="input mono"
                placeholder="e.g. npm run dev -- --port 4173"
                value={devCommand}
                onChange={(e) => setDevCommand(e.target.value)}
              />
            </div>
            <div>
              <label style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                Preview URL for Browser Verification (optional)
              </label>
              <input
                className="input mono"
                placeholder="e.g. http://127.0.0.1:4173"
                value={previewUrl}
                onChange={(e) => setPreviewUrl(e.target.value)}
              />
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? 'Saving...' : 'Save Project Configuration'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
