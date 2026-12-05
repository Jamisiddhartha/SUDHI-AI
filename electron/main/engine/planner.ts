import type {
  ProjectAttachment,
  ProjectInspection,
  ProjectRecord,
  ProviderConnection,
  RunPlan
} from '../../shared/types';
import { RunPlanSchema, TaskRoutingSchema } from '../../shared/types';
import type { TaskRecord, TaskRouting } from '../../shared/types';
import { defaultTeamOwner, listConnections } from '../db/repositories';
import type { ProviderManager } from '../providers/manager';
import { buildAttachmentContextForPrompt } from './inspector';

const routingSchema = {
  type: 'object', additionalProperties: false, required: ['modelId', 'effort', 'reason'],
  properties: {
    modelId: { type: ['string','null'] },
    effort: { type: 'string', enum: ['low','medium','high','xhigh','max'] },
    reason: { type: 'string' }
  }
};
const routingInstructions = 'Choose the least expensive model and lowest reasoning effort appropriate to this task. Favor low for straightforward edits, higher effort for interacting constraints, ambiguous behavior or high-risk changes. Choose modelId from the supplied catalog, or null to use the connection family if no catalog is supplied. Explain the decision briefly.';
const planningRoute: TaskRouting = { modelId: null, effort: 'low', reason: 'Classify the request and build its task plan.' };

export async function routeAdditionalTask(manager: ProviderManager, conn: ProviderConnection, task: TaskRecord,
  worktreePath: string, signal: AbortSignal): Promise<TaskRouting> {
  const catalog = conn.provider === 'antigravity' ? conn.availableModels : [];
  const result = await manager.runTaskWithConnection(conn, {
    worktreePath, requiresEdit: false, ownedFiles: [], readOnlyAttachments: [], abortSignal: signal,
    onApprovalRequired: async () => ({ approved: false }), onLog: () => {}, outputSchema: routingSchema, routing: planningRoute,
    prompt: routingInstructions + ' Return JSON {modelId,effort,reason}. Catalog: ' + JSON.stringify(catalog) +
      '\nTask: ' + JSON.stringify({ title: task.title, description: task.description })
  });
  const route = TaskRoutingSchema.parse(extractJsonObject(result.outputText));
  if (route.modelId && !catalog.some(m => m.id === route.modelId)) throw new Error('Task routing selected an unlisted model.');
  return route;
}

const RUN_PLAN_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['compareDesigns', 'rationale', 'droppedTasks', 'tasks', 'verificationCommands', 'browserChecks'],
  properties: {
    compareDesigns: { type: 'boolean' },
    rationale: { type: 'string' },
    droppedTasks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'reason'],
        properties: {
          title: { type: 'string' },
          reason: { type: 'string' }
        }
      }
    },
    tasks: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'key',
          'title',
          'description',
          'kind',
          'preferredProvider',
          'routing',
          'requiresEdit',
          'ownedFiles',
          'dependencies',
          'apiContract',
          'acceptanceChecks'
        ],
        properties: {
          key: { type: 'string' },
          title: { type: 'string' },
          description: { type: 'string' },
          kind: {
            type: 'string',
            enum: ['inspect', 'implement', 'backend', 'frontend', 'test', 'review', 'repair']
          },
          routing: routingSchema,
          preferredProvider: {
            anyOf: [
              { type: 'string', enum: ['antigravity', 'codex', 'managed_api'] },
              { type: 'null' }
            ]
          },
          requiresEdit: { type: 'boolean' },
          ownedFiles: { type: 'array', items: { type: 'string' } },
          dependencies: { type: 'array', items: { type: 'string' } },
          apiContract: {
            anyOf: [
              {
                type: 'object',
                additionalProperties: false,
                required: ['summary', 'endpointsOrTypes'],
                properties: {
                  summary: { type: 'string' },
                  endpointsOrTypes: { type: 'array', items: { type: 'string' } }
                }
              },
              { type: 'null' }
            ]
          },
          acceptanceChecks: { type: 'array', items: { type: 'string' } }
        }
      }
    },
    verificationCommands: { type: 'array', items: { type: 'string' } },
    browserChecks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'url', 'steps'],
        properties: {
          title: { type: 'string' },
          url: { type: ['string', 'null'] },
          steps: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['action', 'selector', 'value', 'url', 'description'],
              properties: {
                action: {
                  type: 'string',
                  enum: ['goto', 'click', 'fill', 'select', 'waitForText', 'reload', 'screenshot']
                },
                selector: { type: ['string', 'null'] },
                value: { type: ['string', 'null'] },
                url: { type: ['string', 'null'] },
                description: { type: 'string' }
              }
            }
          }
        }
      }
    }
  }
};

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    if (fenced?.[1]) {
      return JSON.parse(fenced[1].trim());
    }
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    }
    throw new Error('Planner response did not contain valid JSON.');
  }
}

export function validatePlanGraph(plan: RunPlan): void {
  const keys = new Set<string>();
  for (const task of plan.tasks) {
    if (task.requiresEdit && task.ownedFiles.length === 0) {
      throw new Error(`Invalid plan: editing task "${task.key}" must declare owned paths.`);
    }
    if (keys.has(task.key)) {
      throw new Error(`Invalid plan: duplicate task key "${task.key}".`);
    }
    keys.add(task.key);
  }
  for (const task of plan.tasks) {
    for (const dep of task.dependencies) {
      if (!keys.has(dep)) {
        throw new Error(`Invalid plan: task "${task.key}" depends on unknown key "${dep}".`);
      }
      if (dep === task.key) {
        throw new Error(`Invalid plan: task "${task.key}" cannot depend on itself.`);
      }
    }
  }

  // Cycle detection via Kahn / DFS
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const byKey = new Map(plan.tasks.map((t) => [t.key, t]));

  const visit = (key: string) => {
    if (visited.has(key)) return;
    if (visiting.has(key)) {
      throw new Error(`Invalid plan: dependency cycle detected involving "${key}".`);
    }
    visiting.add(key);
    const task = byKey.get(key)!;
    for (const dep of task.dependencies) {
      visit(dep);
    }
    visiting.delete(key);
    visited.add(key);
  };

  for (const task of plan.tasks) {
    visit(task.key);
  }
}

export async function generateDynamicRunPlan(input: {
  project: ProjectRecord;
  inspection: ProjectInspection;
  attachments: ProjectAttachment[];
  prompt: string;
  plannerConnection: ProviderConnection;
  providerManager: ProviderManager;
  onLog: (level: 'info' | 'warn' | 'error', message: string) => void;
  abortSignal: AbortSignal;
}): Promise<RunPlan> {
  const attachmentText = buildAttachmentContextForPrompt(input.attachments);
  const connections = await listConnections();
  const managed = input.project.acceptanceConfig.antigravityWorkers === 'managed_gemini';
  const routeCatalog = connections.filter(c => c.ownerMachine === defaultTeamOwner() &&
    (managed ? c.provider === 'managed_api' && c.authMode === 'gemini-api' : c.provider === 'antigravity') &&
    input.providerManager.isConnectionEligibleForProject(c, input.project)).flatMap(c => c.availableModels);
  const plannerPrompt = `You are the Sudhi AI Planner.
Inspect the repository context below and produce a strictly valid JSON execution plan for the user's request.

Rules:
1. Do NOT modify any files during planning.
2. Only split work into parallel tasks when tasks are genuinely independent (for example, UI vs API vs tests, or independent screens). A simple focused change (like a bug fix or typo) MUST produce a single focused task.
3. Never split tasks based on how many accounts are connected.
4. Only assign "preferredProvider" to providers in this project's allowed list: ${JSON.stringify(input.project.allowedProviders)} (or null to let scheduler pick).
5. Every task with "requiresEdit": true MUST list the exact relative file or directory paths it may modify in "ownedFiles" so the scheduler can isolate edits and serialize overlapping files.
6. If inspection shows existing APIs/components already cover part of the request, omit unnecessary work and document it in "droppedTasks".
7. Any read-only attachments MUST stay outside the repository; do not plan tasks that copy external design files into git unless explicitly requested.
8. Include concrete "verificationCommands" from the repo's scripts (e.g., build/typecheck/test) if applicable, and "browserChecks" only if a preview URL or web UI check applies.
9. Set compareDesigns to true when this request needs a new or redesigned user-facing interface. For backend-only work, bug fixes that preserve layout, or implementation of an already approved design, set it to false.
10. For every task fill routing. ${routingInstructions} Antigravity catalog: ${JSON.stringify(routeCatalog)}. For other providers use null for modelId.
11. Return ONLY raw JSON matching the required schema (no prose outside JSON).

Required JSON shape:
{
  "compareDesigns": boolean,
  "rationale": string,
  "droppedTasks": [{ "title": string, "reason": string }],
  "tasks": [{
    "key": "lowercase-slug",
    "title": string,
    "description": string,
    "kind": "inspect" | "implement" | "backend" | "frontend" | "test" | "review" | "repair",
    "routing": {"modelId": string | null, "effort": "low" | "medium" | "high" | "xhigh" | "max", "reason": string},
    "preferredProvider": "antigravity" | "codex" | "managed_api" | null,
    "requiresEdit": boolean,
    "ownedFiles": string[],
    "dependencies": string[],
    "apiContract": { "summary": string, "endpointsOrTypes": string[] } | null,
    "acceptanceChecks": string[]
  }],
  "verificationCommands": string[],
  "browserChecks": [{
    "title": string,
    "url": string | null,
    "steps": [{
      "action": "goto" | "click" | "fill" | "select" | "waitForText" | "reload" | "screenshot",
      "selector": string | null,
      "value": string | null,
      "url": string | null,
      "description": string
    }]
  }]
}

Project: ${input.project.name} (${input.project.rootPath})
Git Branch: ${input.inspection.gitBranch ?? 'unknown'}
Base Commit: ${input.inspection.baseCommit ?? 'none'}
Existing Uncommitted Files: ${JSON.stringify(input.inspection.dirtyFiles)}
Package Scripts: ${JSON.stringify(input.inspection.packageScripts)}
Configured Acceptance Settings: ${JSON.stringify(input.project.acceptanceConfig)}

Instruction Files:
${input.inspection.instructionSnippets.map((s) => `--- ${s.path} ---\n${s.excerpt}`).join('\n\n') || 'None found'}

Repository Files (sample):
${input.inspection.fileTreeSample.join('\n')}

External Attachments:
${attachmentText}

User Request:
${input.prompt}`;

  const result = await input.providerManager.runTaskWithConnection(input.plannerConnection, {
    worktreePath: input.project.rootPath,
    prompt: plannerPrompt,
    routing: planningRoute,
    requiresEdit: false,
    ownedFiles: [],
    readOnlyAttachments: input.attachments.map((a) => a.filePath),
    outputSchema: RUN_PLAN_JSON_SCHEMA,
    onLog: input.onLog,
    onApprovalRequired: async () => ({ approved: false }),
    abortSignal: input.abortSignal
  });

  const parsedRaw = extractJsonObject(result.outputText);
  const validated = RunPlanSchema.safeParse(parsedRaw);
  if (!validated.success) {
    throw new Error(
      `Planner returned invalid plan structure: ${validated.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`
    );
  }

  if (input.project.acceptanceConfig.designComparison === 'auto' && validated.data.compareDesigns === undefined) {
    throw new Error('The planner omitted its design decision. Resume to request a complete plan.');
  }
  for (const task of validated.data.tasks) {
    if (!task.routing) throw new Error('The planner omitted model routing for ' + task.key + '. Resume to replan.');
    if (task.routing.modelId && !routeCatalog.some(m => m.id === task.routing!.modelId)) throw new Error('The planner selected an unlisted model for ' + task.key);
  }
  validatePlanGraph(validated.data);
  return validated.data;
}
