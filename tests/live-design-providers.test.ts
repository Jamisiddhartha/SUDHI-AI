import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { prepareDesign, designHandoff, renderDesign } from '../electron/main/engine/design';
import { generateStitchDesign, getStitchKey } from '../electron/main/providers/stitch';
import { runMigrations } from '../electron/main/db/migrate';
import { closeDatabasePool, connectDatabasePool, getPool } from '../electron/main/db/pool';
import { createRun, defaultTeamOwner, getOrCreateAppSettings, updateProjectConfig, upsertConnection, upsertProject } from '../electron/main/db/repositories';
import { loadDatabaseEnv } from '../electron/main/config/env';
import { discoverBinaries } from '../electron/main/providers/discovery';
import { inspectAntigravityConnection } from '../electron/main/providers/antigravity-acp';
import { inspectCodexConnection } from '../electron/main/providers/codex-app-server';
import { runGit } from '../electron/main/git/git-service';
import { redactSecrets } from '../electron/shared/redactor';
import { ProviderManager } from '../electron/main/providers/manager';

vi.mock('../electron/main/providers/stitch', async original => ({
  ...await original<typeof import('../electron/main/providers/stitch')>(),
  getStitchKey: vi.fn(), generateStitchDesign: vi.fn()
}));

const mode = process.env.SUDHI_LIVE_DESIGN;
// Design generation, comparison, and implementation make separate live provider calls.
const stageTimeoutMs = 600_000;
it.skipIf(mode !== 'fixture-stitch' && mode !== 'all-live')('generates and reviews with live Codex and implements the selected design using live Antigravity', async () => {
  const config = loadDatabaseEnv(process.cwd());
  await runMigrations(await connectDatabasePool(config.databaseUrl!));
  const root = await mkdtemp(path.join(os.tmpdir(), 'sudhi-live-design-'));
  const ids: string[] = [];
  let projectId = '';
  try {
    await runGit(['init','-b','main'], root);
    await writeFile(path.join(root,'Library.tsx'), 'export default function Library() { return null; }\n');
    await runGit(['add','Library.tsx'], root);
    await runGit(['-c','user.name=Sudhi test','-c','user.email=test@example.invalid','commit','-m','Initial screen'], root);
    const record = await upsertProject({ name: 'Live design smoke', rootPath: root, defaultBranch: 'main' });
    projectId = record.id;
    const project = await updateProjectConfig(record.id, { allowedProviders: ['codex','antigravity'], acceptanceConfig: { designComparison: 'auto' } });
    const bins = await discoverBinaries(await getOrCreateAppSettings());
    const manager = new ProviderManager();
    const codex = await inspectCodexConnection(bins.codex!, { id: randomUUID(), ownerMachine: defaultTeamOwner() });
    const google = await inspectAntigravityConnection(bins.antigravity!, { id: randomUUID(), ownerMachine: defaultTeamOwner() });
    for (const conn of [codex,google]) {
      expect(conn.status).toBe('connected');
      ids.push(conn.id);
      await upsertConnection({ ...conn, permittedProjectIds: [record.id] });
    }
    // Use the two explicitly inspected identities so other desktop projects do not affect the smoke test.
    vi.spyOn(manager, 'selectEligibleConnection').mockImplementation(async (_project, provider) => provider === 'codex' ? codex : google);
    if (mode === 'all-live') {
      if (!process.env.STITCH_API_KEY) throw new Error('Set the test Stitch key to run the all-live smoke test.');
      vi.mocked(getStitchKey).mockResolvedValue(process.env.STITCH_API_KEY);
      const actual = await vi.importActual<typeof import('../electron/main/providers/stitch')>('../electron/main/providers/stitch');
      vi.mocked(generateStitchDesign).mockImplementation(actual.generateStitchDesign);
    } else {
      vi.mocked(getStitchKey).mockResolvedValue('fixture');
      const html = '<html><body><h1>Library books</h1><button>Reserve book</button></body></html>';
      const screenshot = await renderDesign(html, bins.browser!, new AbortController().signal);
      vi.mocked(generateStitchDesign).mockResolvedValue({ html, screenshot });
    }
    const prompt = 'Design a compact public-library book reservation screen with a title, search box and a Reserve book action.';
    const run = await createRun({ projectId, plannerConnectionId: codex.id, prompt });
    const design = await prepareDesign({
      runId: run.id, prompt, project, manager, browser: bins.browser,
      signal: AbortSignal.timeout(stageTimeoutMs),
      onProgress: async message => { console.info(redactSecrets(message)); }
    });
    expect(design.candidate.screenshot).toMatch(/^data:image\//);
    expect(design.decision.reasons[design.decision.winner]?.length ?? 0).toBeGreaterThan(5);
    const permissions: string[] = [];
    const result = await manager.runTaskWithConnection(google, {
      worktreePath: root, prompt: 'Implement the selected library reservation screen in the existing Library.tsx file in your current worktree. Use your editing tools to save the React component to disk. ' + designHandoff(design),
      images: [design.candidate.screenshot], requiresEdit: true, ownedFiles: ['Library.tsx'], readOnlyAttachments: [],
      routing: { modelId: null, effort: 'low', reason: 'Implement a selected design in one existing fixture component.' },
      onLog: () => {}, onApprovalRequired: async req => {
        const tool = req.details.toolCall as { kind?: string } | undefined;
        permissions.push(req.kind + ' ' + (tool?.kind ?? '') + ' ' + req.title.slice(0, 100));
        // The synthetic worktree contains just one tracked file. Keep the production command policy active.
        return { approved: req.kind === 'file_change' || req.kind === 'permissions' ||
          (req.kind === 'command' && req.details.cwd === root && /Library\.tsx|Get-ChildItem|Get-Location|git status/i.test(req.title)) };
      }, abortSignal: AbortSignal.timeout(stageTimeoutMs)
    });
    const source = await readFile(path.join(root,'Library.tsx'),'utf8');
    const diagnosis = redactSecrets(result.outputText.slice(-750)) + ' / Approvals: ' + permissions.join(' | ');
    expect(source, diagnosis).toMatch(/(?:reserv|book|library)\w*/i);
    expect(source, diagnosis).not.toContain('return null;');
  } finally {
    if (projectId) await getPool().query('DELETE FROM projects WHERE id = $1', [projectId]);
    for (const id of ids) await getPool().query('DELETE FROM provider_connections WHERE id = $1', [id]);
    await closeDatabasePool();
    await rm(root, { recursive: true, force: true });
  }
}, 2 * stageTimeoutMs + 60_000);
