import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  FileCode2,
  GitMerge,
  Layers,
  ListChecks,
  LocateFixed,
  Palette,
  Play,
  AlertTriangle,
  Clock,
  ZoomIn,
  ZoomOut,
  RotateCcw
} from 'lucide-react';
import type { DesignReview } from '../../electron/shared/design';
import type { ApprovalRequestRecord, RunRecord, TaskRecord } from '../../electron/shared/types';

export type CanvasNodeSelection =
  | { type: 'prompt' }
  | { type: 'design' }
  | { type: 'task'; taskId: string }
  | { type: 'verify' };

interface PositionedTask {
  task: TaskRecord;
  x: number;
  y: number;
  layer: number;
  groupName: string;
}

function classifyTaskGroup(task: TaskRecord): string {
  if (task.kind === 'inspect') return 'Contracts & Prep';
  if (task.kind === 'backend') return 'Backend & API';
  if (task.kind === 'frontend') return 'Frontend UI';
  if (task.kind === 'test' || task.kind === 'review') return 'Verification & Tests';
  if (task.kind === 'repair') return 'Auto-Repair';
  return 'Implementation';
}

function computeTaskDepths(tasks: TaskRecord[]): Map<string, number> {
  const byKey = new Map(tasks.map((t) => [t.taskKey, t]));
  const memo = new Map<string, number>();
  const visiting = new Set<string>();

  const depthOf = (key: string): number => {
    if (memo.has(key)) return memo.get(key)!;
    if (visiting.has(key)) return 0;
    visiting.add(key);
    const task = byKey.get(key);
    let maxParent = -1;
    if (task) {
      for (const dep of task.dependencies) {
        if (byKey.has(dep)) {
          maxParent = Math.max(maxParent, depthOf(dep));
        }
      }
    }
    visiting.delete(key);
    const d = maxParent + 1;
    memo.set(key, d);
    return d;
  };

  for (const t of tasks) depthOf(t.taskKey);
  return memo;
}

function statusBorderClass(status: string): string {
  switch (status) {
    case 'running':
      return 'wf-node-running';
    case 'completed':
      return 'wf-node-completed';
    case 'failed':
    case 'cancelled':
      return 'wf-node-failed';
    case 'waiting':
    case 'paused':
    case 'ready':
      return 'wf-node-waiting';
    default:
      return '';
  }
}

export const WorkflowCanvas: React.FC<{
  run: RunRecord;
  tasks: TaskRecord[];
  approvals: ApprovalRequestRecord[];
  designReview: DesignReview | null;
  selection: CanvasNodeSelection | null;
  onSelectNode: (sel: CanvasNodeSelection) => void;
  onOpenWorkers: () => void;
  onOpenReview: () => void;
}> = ({
  run,
  tasks,
  approvals,
  designReview,
  selection,
  onSelectNode,
  onOpenReview
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const [followActive, setFollowActive] = useState(true);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [expandAllGroups, setExpandAllGroups] = useState(false);

  const hasDesignStage = Boolean(run.plan?.compareDesigns);
  const useGrouping = tasks.length > 5 && !expandAllGroups;

  const depths = useMemo(() => computeTaskDepths(tasks), [tasks]);

  // Group collapsed buckets when >5 tasks so 10-worker DAG stays clean and readable
  const layout = useMemo(() => {
    const startX = 48;
    const promptX = startX;
    const spineY = 120;
    const designX = hasDesignStage ? promptX + 300 : promptX;
    const tasksBaseX = hasDesignStage ? designX + 310 : promptX + 300;
    const colGap = 310;
    const rowGap = 235;

    const layers = new Map<number, TaskRecord[]>();
    for (const t of tasks) {
      const l = depths.get(t.taskKey) ?? 0;
      const list = layers.get(l) ?? [];
      list.push(t);
      layers.set(l, list);
    }

    const sortedLayers = [...layers.keys()].sort((a, b) => a - b);
    const positioned: PositionedTask[] = [];
    let maxCol = Math.max(0, sortedLayers.length - 1);
    let maxRowsInCol = 1;

    // Track per-group collapsed summary nodes when useGrouping is active
    const collapsedBuckets = new Map<
      string,
      { groupName: string; layer: number; tasks: TaskRecord[]; x: number; y: number }
    >();

    for (const layerIdx of sortedLayers) {
      const colTasks = layers.get(layerIdx) ?? [];
      const x = tasksBaseX + layerIdx * colGap;

      // Group rows cleanly
      const visibleEntries: Array<
        | { kind: 'task'; task: TaskRecord; groupName: string }
        | { kind: 'group'; groupName: string; tasks: TaskRecord[] }
      > = [];

      if (useGrouping && colTasks.length > 3) {
        const byGroup = new Map<string, TaskRecord[]>();
        for (const t of colTasks) {
          const g = classifyTaskGroup(t);
          const list = byGroup.get(g) ?? [];
          list.push(t);
          byGroup.set(g, list);
        }
        for (const [groupName, grpTasks] of byGroup) {
          const hasHot = grpTasks.some(
            (t) =>
              t.status === 'running' ||
              t.status === 'failed' ||
              (selection?.type === 'task' && selection.taskId === t.id)
          );
          const isCollapsed = collapsedGroups[groupName] ?? (grpTasks.length > 2 && !hasHot);
          if (isCollapsed && grpTasks.length > 1) {
            visibleEntries.push({ kind: 'group', groupName, tasks: grpTasks });
          } else {
            for (const t of grpTasks) visibleEntries.push({ kind: 'task', task: t, groupName });
          }
        }
      } else {
        for (const t of colTasks) {
          visibleEntries.push({ kind: 'task', task: t, groupName: classifyTaskGroup(t) });
        }
      }

      maxRowsInCol = Math.max(maxRowsInCol, visibleEntries.length);
      visibleEntries.forEach((entry, idx) => {
        const y = spineY + idx * rowGap;
        if (entry.kind === 'task') {
          positioned.push({
            task: entry.task,
            x,
            y,
            layer: layerIdx,
            groupName: entry.groupName
          });
        } else {
          collapsedBuckets.set(`${layerIdx}:${entry.groupName}`, {
            groupName: entry.groupName,
            layer: layerIdx,
            tasks: entry.tasks,
            x,
            y
          });
        }
      });
    }

    const verifyX = tasks.length > 0 ? tasksBaseX + (maxCol + 1) * colGap : tasksBaseX;
    const totalWidth = verifyX + 340;
    const totalHeight = Math.max(460, spineY + maxRowsInCol * rowGap + 150);

    return {
      promptX,
      designX,
      tasksBaseX,
      verifyX,
      spineY,
      positioned,
      collapsedBuckets: [...collapsedBuckets.values()],
      totalWidth,
      totalHeight
    };
  }, [tasks, depths, hasDesignStage, useGrouping, collapsedGroups, selection]);

  // Identify selected/focused task for expanded bottom tool circles (n8n style)
  const inspectedTask = useMemo(() => {
    if (selection?.type === 'task') {
      return tasks.find((t) => t.id === selection.taskId) ?? null;
    }
    return (
      tasks.find((t) => t.status === 'running') ??
      tasks.find((t) => t.status === 'failed') ??
      tasks[0] ??
      null
    );
  }, [selection, tasks]);

  // Follow active task scroll behavior
  useEffect(() => {
    if (!followActive || !scrollRef.current) return;
    const active = tasks.find((t) => t.status === 'running') ?? tasks.find((t) => t.status === 'failed');
    if (!active) return;
    const pos = layout.positioned.find((p) => p.task.id === active.id);
    if (!pos) return;
    const el = scrollRef.current;
    const targetLeft = Math.max(0, pos.x * zoom - el.clientWidth / 2 + 120);
    const targetTop = Math.max(0, pos.y * zoom - el.clientHeight / 2 + 60);
    el.scrollTo({ left: targetLeft, top: targetTop, behavior: 'smooth' });
  }, [followActive, tasks, layout.positioned, zoom]);

  const posByKey = useMemo(() => {
    const map = new Map<string, { x: number; y: number }>();
    for (const p of layout.positioned) map.set(p.task.taskKey, { x: p.x, y: p.y });
    for (const grp of layout.collapsedBuckets) {
      for (const t of grp.tasks) map.set(t.taskKey, { x: grp.x, y: grp.y });
    }
    return map;
  }, [layout]);

  const designPending =
    hasDesignStage &&
    !designReview?.decision &&
    (designReview?.waitReason || ['planning', 'running', 'waiting'].includes(run.status));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, position: 'relative' }}>
      {/* Canvas floating toolbar */}
      <div className="wf-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            className={`btn btn-sm ${followActive ? 'btn-primary' : ''}`}
            onClick={() => setFollowActive((v) => !v)}
            title="Keep active node centered"
          >
            <LocateFixed size={13} /> Follow active task
          </button>
          {tasks.length > 5 && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setExpandAllGroups((v) => !v)}
            >
              <Layers size={13} /> {expandAllGroups ? 'Group parallel stages' : `Expand all (${tasks.length})`}
            </button>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setZoom((z) => Math.max(0.6, Number((z - 0.1).toFixed(2))))}
            aria-label="Zoom out"
          >
            <ZoomOut size={13} />
          </button>
          <span className="mono" style={{ minWidth: 46, textAlign: 'center', fontSize: 11 }}>
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setZoom((z) => Math.min(1.4, Number((z + 0.1).toFixed(2))))}
            aria-label="Zoom in"
          >
            <ZoomIn size={13} />
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setZoom(1)}
            title="Reset zoom"
            aria-label="Reset zoom"
          >
            <RotateCcw size={12} />
          </button>
        </div>
      </div>

      {/* Scrollable dotted canvas */}
      <div
        ref={scrollRef}
        className="wf-canvas-scroll"
        onWheel={(e) => {
          if (e.ctrlKey) {
            e.preventDefault();
            setZoom((z) => Math.min(1.4, Math.max(0.6, Number((z - Math.sign(e.deltaY) * 0.08).toFixed(2)))));
          }
        }}
      >
        <div
          className="wf-stage"
          style={{
            width: layout.totalWidth * zoom,
            height: layout.totalHeight * zoom
          }}
        >
          <div
            style={{
              width: layout.totalWidth,
              height: layout.totalHeight,
              transform: `scale(${zoom})`,
              transformOrigin: 'top left',
              position: 'relative'
            }}
          >
            {/* SVG Edges */}
            <svg
              width={layout.totalWidth}
              height={layout.totalHeight}
              style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
            >
              {/* Trigger -> Design or layer-0 tasks */}
              {hasDesignStage ? (
                <path
                  d={`M ${layout.promptX + 148} ${layout.spineY + 42} C ${layout.promptX + 220} ${layout.spineY + 42}, ${layout.designX - 70} ${layout.spineY + 42}, ${layout.designX} ${layout.spineY + 42}`}
                  className="wf-edge-solid"
                />
              ) : null}

              {/* Origin node for layer-0 tasks */}
              {(() => {
                const originX = hasDesignStage ? layout.designX + 210 : layout.promptX + 148;
                const originY = layout.spineY + 42;
                const targets: Array<{ key: string; x: number; y: number }> = [];
                for (const p of layout.positioned) {
                  if (p.task.dependencies.length === 0) {
                    targets.push({ key: p.task.id, x: p.x, y: p.y + 42 });
                  }
                }
                for (const g of layout.collapsedBuckets) {
                  if (g.layer === 0) {
                    targets.push({ key: `grp:${g.groupName}`, x: g.x, y: g.y + 42 });
                  }
                }
                return targets.map((tgt) => {
                  const midX = (originX + tgt.x) / 2;
                  return (
                    <path
                      key={`root->${tgt.key}`}
                      d={`M ${originX} ${originY} C ${midX} ${originY}, ${midX} ${tgt.y}, ${tgt.x} ${tgt.y}`}
                      className="wf-edge-solid"
                    />
                  );
                });
              })()}

              {/* Task dependency edges */}
              {(() => {
                const drawn = new Set<string>();
                const paths: React.ReactNode[] = [];
                for (const p of layout.positioned) {
                  for (const depKey of p.task.dependencies) {
                    const src = posByKey.get(depKey);
                    if (!src) continue;
                    const sig = `${src.x},${src.y}->${p.x},${p.y}`;
                    if (drawn.has(sig)) continue;
                    drawn.add(sig);
                    const sx = src.x + 230;
                    const sy = src.y + 42;
                    const tx = p.x;
                    const ty = p.y + 42;
                    const midX = (sx + tx) / 2;
                    paths.push(
                      <path
                        key={sig}
                        d={`M ${sx} ${sy} C ${midX} ${sy}, ${midX} ${ty}, ${tx} ${ty}`}
                        className="wf-edge-solid"
                      />
                    );
                  }
                }
                return paths;
              })()}

              {/* Sink tasks -> Verify/Review node */}
              {(() => {
                const parentSet = new Set<string>();
                for (const t of tasks) for (const d of t.dependencies) parentSet.add(d);
                const leaves = tasks.filter((t) => !parentSet.has(t.taskKey));
                const drawn = new Set<string>();
                const tx = layout.verifyX;
                const ty = layout.spineY + 42;
                return leaves.map((leaf) => {
                  const src = posByKey.get(leaf.taskKey);
                  if (!src) return null;
                  const sig = `${src.x},${src.y}->verify`;
                  if (drawn.has(sig)) return null;
                  drawn.add(sig);
                  const sx = src.x + 230;
                  const sy = src.y + 42;
                  const midX = (sx + tx) / 2;
                  return (
                    <path
                      key={sig}
                      d={`M ${sx} ${sy} C ${midX} ${sy}, ${midX} ${ty}, ${tx} ${ty}`}
                      className="wf-edge-solid"
                    />
                  );
                });
              })()}

              {/* Dashed downward links for inspected/active task (Model, Worker, Files, Checks) */}
              {(() => {
                if (!inspectedTask) return null;
                const pos = posByKey.get(inspectedTask.taskKey);
                if (!pos) return null;
                const anchors = [
                  { ox: pos.x + 44, tx: pos.x - 10 },
                  { ox: pos.x + 115, tx: pos.x + 100 },
                  { ox: pos.x + 186, tx: pos.x + 210 }
                ];
                return anchors.map((a, i) => (
                  <path
                    key={`sub-${i}`}
                    d={`M ${a.ox} ${pos.y + 92} C ${a.ox} ${pos.y + 132}, ${a.tx} ${pos.y + 110}, ${a.tx} ${pos.y + 152}`}
                    className="wf-edge-dashed"
                  />
                ));
              })()}

              {/* Dashed downward links for Design stage -> Stitch & Codex */}
              {hasDesignStage && (
                <>
                  <path
                    d={`M ${layout.designX + 60} ${layout.spineY + 92} C ${layout.designX + 45} ${layout.spineY + 135}, ${layout.designX + 15} ${layout.spineY + 125}, ${layout.designX + 15} ${layout.spineY + 156}`}
                    className="wf-edge-dashed"
                  />
                  <path
                    d={`M ${layout.designX + 150} ${layout.spineY + 92} C ${layout.designX + 165} ${layout.spineY + 135}, ${layout.designX + 165} ${layout.spineY + 125}, ${layout.designX + 165} ${layout.spineY + 156}`}
                    className="wf-edge-dashed"
                  />
                </>
              )}
            </svg>

            {/* 1. Prompt Trigger Node (pill-left trigger styling like n8n Outlook trigger) */}
            <button
              type="button"
              className={`wf-trigger-node ${selection?.type === 'prompt' ? 'wf-selected' : ''}`}
              style={{ left: layout.promptX, top: layout.spineY }}
              onClick={() => onSelectNode({ type: 'prompt' })}
            >
              <div className="wf-node-icon" style={{ background: 'rgba(79, 140, 255, 0.16)', color: '#7db1ff' }}>
                <Play size={18} />
              </div>
              <div className="wf-trigger-caption">
                <div style={{ fontWeight: 700, fontSize: 12 }}>User Prompt</div>
                <div className="wf-caption-sub">
                  {run.prompt.length > 46 ? `${run.prompt.slice(0, 46)}…` : run.prompt}
                </div>
              </div>
              <span className="wf-port wf-port-right" />
            </button>

            {/* 2. Design Stage Node (when design comparison enabled) */}
            {hasDesignStage && (
              <>
                <button
                  type="button"
                  className={`wf-card-node ${
                    designReview?.decision
                      ? 'wf-node-completed'
                      : designPending
                        ? 'wf-node-running'
                        : ''
                  } ${selection?.type === 'design' ? 'wf-selected' : ''}`}
                  style={{ left: layout.designX, top: layout.spineY, width: 210 }}
                  onClick={() => onSelectNode({ type: 'design' })}
                >
                  <span className="wf-port wf-port-left" />
                  <div className="wf-card-header">
                    <Palette size={15} color="#a78bfa" />
                    <span>Design Comparison</span>
                  </div>
                  <div className="wf-card-meta">
                    {designReview?.decision
                      ? `Winner: ${designReview.decision.winner === 'stitch' ? 'Google Stitch' : 'OpenAI Codex'}`
                      : designReview?.waitReason
                        ? 'Waiting on Stitch'
                        : 'Comparing previews'}
                  </div>
                  <div className="wf-bottom-ports">
                    <span>Stitch</span>
                    <span>Codex</span>
                  </div>
                  <span className="wf-port wf-port-right" />
                </button>

                {/* Sub-nodes under Design */}
                <button
                  type="button"
                  className="wf-sub-circle"
                  style={{ left: layout.designX - 18, top: layout.spineY + 156 }}
                  onClick={() => onSelectNode({ type: 'design' })}
                >
                  <span className="wf-port wf-port-top" />
                  <Palette size={15} color="#60a5fa" />
                  <div className="wf-sub-label">Google Stitch</div>
                  <div className="wf-sub-tiny">
                    {designReview?.stitch
                      ? 'Ready'
                      : designReview?.lastErrorKind ?? 'Generating'}
                  </div>
                </button>

                <button
                  type="button"
                  className="wf-sub-circle"
                  style={{ left: layout.designX + 132, top: layout.spineY + 156 }}
                  onClick={() => onSelectNode({ type: 'design' })}
                >
                  <span className="wf-port wf-port-top" />
                  <Bot size={15} color="#34d399" />
                  <div className="wf-sub-label">OpenAI Codex</div>
                  <div className="wf-sub-tiny">
                    {designReview?.codex ? 'Ready' : 'Generating'}
                  </div>
                </button>
              </>
            )}

            {/* 3. Task Nodes */}
            {layout.positioned.map(({ task, x, y }) => {
              const hasApproval = approvals.some(
                (a) => a.status === 'pending' && a.taskId === task.id
              );
              const isSelected = selection?.type === 'task' && selection.taskId === task.id;
              return (
                <button
                  key={task.id}
                  type="button"
                  className={`wf-card-node ${statusBorderClass(task.status)} ${isSelected ? 'wf-selected' : ''}`}
                  style={{ left: x, top: y, width: 230 }}
                  onClick={() => onSelectNode({ type: 'task', taskId: task.id })}
                >
                  <span className="wf-port wf-port-left" />
                  <div className="wf-card-header">
                    <Bot size={15} color={task.status === 'running' ? '#60a5fa' : '#cbd5e1'} />
                    <span className="wf-truncate">{task.title}</span>
                  </div>
                  <div className="wf-card-meta">
                    <span className={`badge ${
                      task.status === 'completed'
                        ? 'badge-success'
                        : task.status === 'failed'
                          ? 'badge-danger'
                          : task.status === 'running'
                            ? 'badge-accent'
                            : 'badge-warn'
                    }`}>
                      {hasApproval ? 'needs approval' : task.status}
                    </span>
                    <span className="wf-truncate" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {task.assignedLabel ?? task.preferredProvider ?? 'Any worker'}
                    </span>
                  </div>
                  {task.waitingReason && (
                    <div className="wf-wait-chip">
                      <Clock size={10} /> <span className="wf-truncate">{task.waitingReason}</span>
                    </div>
                  )}
                  <div className="wf-bottom-ports">
                    <span>Model*</span>
                    <span>Worker</span>
                    <span>Files</span>
                  </div>
                  <span className="wf-port wf-port-right" />
                </button>
              );
            })}

            {/* Collapsed parallel groups when > 5 tasks */}
            {layout.collapsedBuckets.map((grp) => {
              const runningCnt = grp.tasks.filter((t) => t.status === 'running').length;
              const doneCnt = grp.tasks.filter((t) => t.status === 'completed').length;
              const failedCnt = grp.tasks.filter((t) => t.status === 'failed').length;
              return (
                <button
                  key={`grp:${grp.layer}:${grp.groupName}`}
                  type="button"
                  className={`wf-card-node ${
                    failedCnt > 0
                      ? 'wf-node-failed'
                      : runningCnt > 0
                        ? 'wf-node-running'
                        : doneCnt === grp.tasks.length
                          ? 'wf-node-completed'
                          : ''
                  }`}
                  style={{ left: grp.x, top: grp.y, width: 230 }}
                  onClick={() =>
                    setCollapsedGroups((prev) => ({ ...prev, [grp.groupName]: false }))
                  }
                >
                  <span className="wf-port wf-port-left" />
                  <div className="wf-card-header">
                    <Layers size={15} color="#93c5fd" />
                    <span>{grp.groupName} ({grp.tasks.length})</span>
                    <ChevronRight size={14} style={{ marginLeft: 'auto' }} />
                  </div>
                  <div className="wf-card-meta">
                    <span>{doneCnt} done · {runningCnt} active</span>
                    <span style={{ color: '#93c5fd', fontSize: 11 }}>Click to expand</span>
                  </div>
                  <span className="wf-port wf-port-right" />
                </button>
              );
            })}

            {/* Downward Resource Sub-nodes for active / inspected task (matches n8n circles) */}
            {(() => {
              if (!inspectedTask) return null;
              const pos = posByKey.get(inspectedTask.taskKey);
              if (!pos) return null;
              const modelLabel =
                inspectedTask.acceptedModel ??
                inspectedTask.routing?.modelId ??
                'Default model';
              const effortLabel =
                inspectedTask.acceptedEffort ?? inspectedTask.routing?.effort ?? 'auto';
              return (
                <>
                  <button
                    type="button"
                    className="wf-sub-circle"
                    style={{ left: pos.x - 42, top: pos.y + 152 }}
                    onClick={() => onSelectNode({ type: 'task', taskId: inspectedTask.id })}
                  >
                    <span className="wf-port wf-port-top" />
                    <Cpu size={15} color="#a78bfa" />
                    <div className="wf-sub-label">{modelLabel}</div>
                    <div className="wf-sub-tiny">effort: {effortLabel}</div>
                  </button>

                  <button
                    type="button"
                    className="wf-sub-circle"
                    style={{ left: pos.x + 68, top: pos.y + 152 }}
                    onClick={() => onSelectNode({ type: 'task', taskId: inspectedTask.id })}
                  >
                    <span className="wf-port wf-port-top" />
                    <GitMerge size={15} color="#34d399" />
                    <div className="wf-sub-label">
                      {inspectedTask.assignedLabel ?? inspectedTask.preferredProvider ?? 'Queued'}
                    </div>
                    <div className="wf-sub-tiny">attempt {inspectedTask.attemptCount}/{inspectedTask.maxAttempts}</div>
                  </button>

                  <button
                    type="button"
                    className="wf-sub-circle"
                    style={{ left: pos.x + 178, top: pos.y + 152 }}
                    onClick={() => onSelectNode({ type: 'task', taskId: inspectedTask.id })}
                  >
                    <span className="wf-port wf-port-top" />
                    <FileCode2 size={15} color="#fbbf24" />
                    <div className="wf-sub-label">{inspectedTask.ownedFiles.length} path(s)</div>
                    <div className="wf-sub-tiny">{inspectedTask.acceptanceChecks.length} check(s)</div>
                  </button>
                </>
              );
            })()}

            {/* 4. Final Integrate / Verify / Review Stage Node */}
            <button
              type="button"
              className={`wf-card-node ${
                run.status === 'ready_for_review' || run.status === 'accepted'
                  ? 'wf-node-completed'
                  : run.status === 'integrating' || run.status === 'verifying'
                    ? 'wf-node-running'
                    : run.status === 'failed' && tasks.every((t) => t.status === 'completed')
                      ? 'wf-node-failed'
                      : ''
              } ${selection?.type === 'verify' ? 'wf-selected' : ''}`}
              style={{ left: layout.verifyX, top: layout.spineY, width: 220 }}
              onClick={() => {
                onSelectNode({ type: 'verify' });
                if (run.status === 'ready_for_review' || run.status === 'accepted') {
                  onOpenReview();
                }
              }}
            >
              <span className="wf-port wf-port-left" />
              <div className="wf-card-header">
                {run.status === 'failed' ? (
                  <AlertTriangle size={15} color="#fca5a5" />
                ) : run.status === 'ready_for_review' || run.status === 'accepted' ? (
                  <CheckCircle2 size={15} color="#86efac" />
                ) : (
                  <ListChecks size={15} color="#93c5fd" />
                )}
                <span>Verify & Publish</span>
              </div>
              <div className="wf-card-meta">
                {run.status === 'accepted'
                  ? 'Accepted into branch'
                  : run.status === 'ready_for_review'
                    ? 'Ready for review'
                    : run.status === 'verifying'
                      ? 'Running checks & browser'
                      : run.status === 'integrating'
                        ? 'Merging worktrees'
                        : 'Pending completion'}
              </div>
            </button>
          </div>
        </div>
      </div>

      {/* Expandable group legend if collapsed */}
      {useGrouping && Object.values(collapsedGroups).some(Boolean) && (
        <div style={{ padding: '4px 12px', fontSize: 11, color: 'var(--text-muted)', borderTop: '1px solid var(--border)' }}>
          <ChevronDown size={11} style={{ verticalAlign: 'middle' }} /> Parallel tasks grouped cleanly. Click any group or Expand all above.
        </div>
      )}
    </div>
  );
};
