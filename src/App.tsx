import React, { useEffect, useState } from 'react';
import type { WorkspaceSnapshot } from '../electron/shared/types';
import { CenterWorkspace } from './components/CenterWorkspace';
import { ConnectionsModal } from './components/ConnectionsModal';
import { DatabaseSetupBanner } from './components/DatabaseSetupBanner';
import { ProjectSettingsModal } from './components/ProjectSettingsModal';
import { Sidebar } from './components/Sidebar';
import { TaskFlowPane } from './components/TaskFlowPane';

export const App: React.FC = () => {
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [showConnections, setShowConnections] = useState(false);
  const [showProjectSettings, setShowProjectSettings] = useState(false);
  const [selectedAttachmentPath, setSelectedAttachmentPath] = useState<string | null>(null);

  const reload = async () => {
    try {
      const data = await window.sudhi.getSnapshot();
      setSnapshot(data);
      setLoadErr(null);
    } catch (e) {
      setLoadErr(e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => {
    reload();
    const unsub = window.sudhi.onStateChanged(() => {
      reload();
    });
    return unsub;
  }, []);

  if (loadErr) {
    return (
      <div style={{ padding: 24 }}>
        <div className="error-banner">{loadErr}</div>
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div style={{ height: '100vh', display: 'grid', placeItems: 'center', color: 'var(--text-secondary)' }}>
        Loading Sudhi AI...
      </div>
    );
  }

  if (!snapshot.database.connected) {
    return (
      <DatabaseSetupBanner
        status={snapshot.database}
        onConfigure={async (url) => {
          const next = await window.sudhi.configureDatabase(url);
          setSnapshot(next);
        }}
      />
    );
  }

  const handleOpenFolder = async () => {
    const dir = await window.sudhi.pickFolder();
    if (!dir) return;
    const next = await window.sudhi.openProject(dir);
    setSnapshot(next);
  };

  const handleAttachFile = async () => {
    if (!snapshot.activeProject) return;
    const file = await window.sudhi.pickFile([
      { name: 'Design & Docs', extensions: ['html', 'htm', 'png', 'jpg', 'jpeg', 'svg', 'md', 'txt', 'json'] }
    ]);
    if (!file) return;
    const next = await window.sudhi.attachFile({
      projectId: snapshot.activeProject.id,
      filePath: file
    });
    setSelectedAttachmentPath(file);
    setSnapshot(next);
  };

  return (
    <>
      <div className="app-shell">
        <Sidebar
          snapshot={snapshot}
          onOpenFolder={handleOpenFolder}
          onSelectProject={async (id) => setSnapshot(await window.sudhi.selectProject(id))}
          onAttachFile={handleAttachFile}
          onRemoveAttachment={async (id) => setSnapshot(await window.sudhi.removeAttachment(id))}
          onSelectAttachment={(p) => setSelectedAttachmentPath(p)}
          onOpenConnections={() => setShowConnections(true)}
          onOpenProjectSettings={() => setShowProjectSettings(true)}
        />

        <CenterWorkspace
          snapshot={snapshot}
          selectedAttachmentPath={selectedAttachmentPath}
          onOpenFolder={handleOpenFolder}
          onAttachFile={handleAttachFile}
          onInitGitRepo={async (projectId, initRepo, createInitialCommit) => {
            setSnapshot(await window.sudhi.initGitRepo({ projectId, initRepo, createInitialCommit }));
          }}
          onStartRun={async (prompt, plannerConnectionId) => {
            if (!snapshot.activeProject) return;
            const next = await window.sudhi.startRun({
              projectId: snapshot.activeProject.id,
              prompt,
              plannerConnectionId
            });
            setSnapshot(next);
          }}
          onSteerRun={async (runId, message) => {
            setSnapshot(await window.sudhi.steerRun({ runId, message }));
          }}
          onSelectRun={async (runId) => setSnapshot(await window.sudhi.selectRun(runId))}
          onPauseRun={async (runId) => setSnapshot(await window.sudhi.pauseRun(runId))}
          onResumeRun={async (runId) => setSnapshot(await window.sudhi.resumeRun(runId))}
          onCancelRun={async (runId) => setSnapshot(await window.sudhi.cancelRun(runId))}
          onRetryTask={async (runId, taskId) => {
            setSnapshot(await window.sudhi.retryTask({ runId, taskId }));
          }}
          onResolveApproval={async (approvalId, approved, payload) =>
            setSnapshot(await window.sudhi.resolveApproval({ approvalId, approved, payload }))
          }
          onAcceptRun={async (runId) => setSnapshot(await window.sudhi.acceptRun(runId))}
          onPushRun={async (runId) => {
            const res = await window.sudhi.pushRun({ runId });
            setSnapshot(res.snapshot);
            return res.pushOutput;
          }}
          onOpenProjectSettings={() => setShowProjectSettings(true)}
          onOpenConnections={() => setShowConnections(true)}
        />

        <TaskFlowPane
          snapshot={snapshot}
          onPauseRun={async (id) => setSnapshot(await window.sudhi.pauseRun(id))}
          onResumeRun={async (id) => setSnapshot(await window.sudhi.resumeRun(id))}
          onCancelRun={async (id) => setSnapshot(await window.sudhi.cancelRun(id))}
        />
      </div>

      {showConnections && (
        <ConnectionsModal
          snapshot={snapshot}
          onClose={() => setShowConnections(false)}
          onRefresh={async () => setSnapshot(await window.sudhi.refreshConnections())}
          onConnectAntigravity={async (authMode, triggerInteractiveLogin) => {
            const res = await window.sudhi.connectAntigravity({
              authMode,
              triggerInteractiveLogin
            });
            setSnapshot(res.snapshot);
          }}
          onConnectCodex={async (authMode, apiKey, triggerInteractiveLogin = true) => {
            const res = await window.sudhi.connectCodex({
              authMode,
              apiKey,
              triggerInteractiveLogin
            });
            setSnapshot(res.snapshot);
            return res.loginChallenge;
          }}
          onConnectManaged={async (input) => {
            const res = await window.sudhi.connectManaged(input);
            setSnapshot(res.snapshot);
          }}
          onCancelLogin={async (id) => setSnapshot(await window.sudhi.cancelLogin(id))}
          onSignOut={async (id) => setSnapshot(await window.sudhi.signOutConnection(id))}
          onUpdateModel={async (id, selectedModel) =>
            setSnapshot(await window.sudhi.updateConnectionMeta({ connectionId: id, selectedModel }))
          }
          onUpdateMaxConcurrency={async (id, maxConcurrency) =>
            setSnapshot(await window.sudhi.updateConnectionMeta({ connectionId: id, maxConcurrency }))
          }
          onSaveSettings={async (patch) => setSnapshot(await window.sudhi.updateSettings(patch))}
          onStartTeamServer={async (port) =>
            setSnapshot(await window.sudhi.startTeamServer({ port }))
          }
          onStopTeamServer={async () => setSnapshot(await window.sudhi.stopTeamServer())}
        />
      )}

      {showProjectSettings && snapshot.activeProject && (
        <ProjectSettingsModal
          project={snapshot.activeProject}
          stitchAccounts={snapshot.stitchAccounts ?? []}
          onClose={() => setShowProjectSettings(false)}
          onSave={async (input) => setSnapshot(await window.sudhi.updateProjectConfig(input))}
        />
      )}
    </>
  );
};
