import { describe, expect, it } from 'vitest';
import { RunPlanSchema } from '../electron/shared/types';
import { validatePlanGraph } from '../electron/main/engine/planner';
import {
  computeErrorSignature,
  hasOwnedFileOverlap,
  topologicalOrderTasks
} from '../electron/main/engine/scheduler';
import type { TaskRecord } from '../electron/shared/types';

describe('Dynamic planner DAG validation and scheduler rules', () => {
  it('validates a well-formed plan and rejects dependency cycles', () => {
    const valid = RunPlanSchema.parse({
      rationale: 'Split UI and API work with shared contract, followed by browser verification.',
      droppedTasks: [],
      tasks: [
        {
          key: 'api-contract',
          title: 'Verify API handler',
          description: 'Check existing endpoint contract and adjust payload validation.',
          kind: 'backend',
          preferredProvider: 'codex',
          requiresEdit: true,
          ownedFiles: ['apps/backend/src/routes/reconcile.ts'],
          dependencies: [],
          apiContract: { summary: 'POST /api/reconcile', endpointsOrTypes: ['BatchSubmitInput'] },
          acceptanceChecks: ['Backend unit test passes']
        },
        {
          key: 'ui-screen',
          title: 'Build register screen',
          description: 'Implement register layout wired to BatchSubmitInput.',
          kind: 'frontend',
          preferredProvider: 'antigravity',
          requiresEdit: true,
          ownedFiles: ['apps/frontend/src/Register.tsx'],
          dependencies: ['api-contract'],
          apiContract: null,
          acceptanceChecks: ['Screen renders and submits full batch']
        }
      ],
      verificationCommands: ['npm test'],
      browserChecks: []
    });

    expect(() => validatePlanGraph(valid)).not.toThrow();

    const cyclic = {
      ...valid,
      tasks: [
        { ...valid.tasks[0]!, dependencies: ['ui-screen'] },
        { ...valid.tasks[1]!, dependencies: ['api-contract'] }
      ]
    };
    expect(() => validatePlanGraph(cyclic)).toThrow(/cycle/i);
  });

  it('detects file ownership overlap to serialize parallel edits', () => {
    expect(hasOwnedFileOverlap(['src/App.tsx'], ['src/App.tsx'])).toBe(true);
    expect(hasOwnedFileOverlap(['src/components'], ['src/components/Table.tsx'])).toBe(true);
    expect(hasOwnedFileOverlap(['src/a.ts'], ['src/b.ts'])).toBe(false);
  });

  it('computes identical error signatures across git SHA differences for duplicate-failure halting', () => {
    const s1 = computeErrorSignature('Merge conflict at commit a1b2c3d4e5f6');
    const s2 = computeErrorSignature('Merge conflict at commit 998877665544');
    expect(s1).toBe(s2);
  });

  it('orders tasks topologically before branch integration', () => {
    const mk = (key: string, deps: string[]): TaskRecord => ({
      id: key,
      runId: 'r1',
      taskKey: key,
      title: key,
      description: key,
      kind: 'implement',
      status: 'completed',
      preferredProvider: null,
      assignedConnectionId: null,
      assignedLabel: null,
      sessionId: null,
      worktreePath: null,
      branchName: null,
      requiresEdit: true,
      ownedFiles: [],
      dependencies: deps,
      apiContract: null,
      acceptanceChecks: [],
      attemptCount: 1,
      maxAttempts: 3,
      lastErrorSignature: null,
      waitingReason: null,
      outputSummary: null,
      errorMessage: null,
      checkpoint: null,
      startedAt: null,
      finishedAt: null
    });

    const ordered = topologicalOrderTasks([mk('tests', ['ui', 'api']), mk('ui', ['api']), mk('api', [])]);
    expect(ordered.map((t) => t.taskKey)).toEqual(['api', 'ui', 'tests']);
  });
});
