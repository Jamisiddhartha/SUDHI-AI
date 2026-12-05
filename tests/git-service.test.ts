import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acceptIntegrationBranch,
  buildWorktreePath,
  commitWorktreeChanges,
  createIsolatedWorktree,
  inspectGitRepository,
  integrateTaskBranches,
  pushProjectBranch,
  removeWorktreeAndBranch,
  runGit
} from '../electron/main/git/git-service';

const tempDirs: string[] = [];

async function createTempGitRepo(): Promise<{ repoPath: string; baseCommit: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sudhi-git-test-'));
  tempDirs.push(dir);
  await runGit(['init', '-b', 'main'], dir);
  await runGit(['config', 'user.email', 'test@sudhi.local'], dir);
  await runGit(['config', 'user.name', 'Sudhi Test'], dir);
  await runGit(['config', 'core.autocrlf', 'false'], dir);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Test Repo\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'b.ts'), 'export const b = 1;\n', 'utf8');
  await runGit(['add', '.'], dir);
  await runGit(['commit', '-m', 'Initial commit'], dir);
  const sha = await runGit(['rev-parse', 'HEAD'], dir);
  return { repoPath: dir, baseCommit: sha.stdout.trim() };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('Git worktree isolation, integration, conflict & accept safety', () => {
  it('isolates parallel edits, enforces ownership, integrates cleanly, and preserves original files on cancel', async () => {
    const { repoPath, baseCommit } = await createTempGitRepo();
    const runId = 'run-test-1234';

    const wt1 = buildWorktreePath(repoPath, runId, 'task-a');
    const wt2 = buildWorktreePath(repoPath, runId, 'task-b');
    const wtInt = buildWorktreePath(repoPath, runId, 'integrate');
    tempDirs.push(path.dirname(path.dirname(wt1)));

    await createIsolatedWorktree(repoPath, baseCommit, 'sudhi/test/task-a', wt1);
    await createIsolatedWorktree(repoPath, baseCommit, 'sudhi/test/task-b', wt2);

    fs.writeFileSync(path.join(wt1, 'src', 'a.ts'), 'export const a = 42;\n', 'utf8');
    fs.writeFileSync(path.join(wt2, 'src', 'b.ts'), 'export const b = 99;\n', 'utf8');

    // Ownership enforcement test: modifying unowned file throws
    fs.writeFileSync(path.join(wt1, 'src', 'b.ts'), 'export const illegal = true;\n', 'utf8');
    await expect(
      commitWorktreeChanges(wt1, 'Illegal edit', ['src/a.ts'], true)
    ).rejects.toThrow(/ownership policy violation/i);

    // Restore unowned file and commit owned file cleanly
    await runGit(['checkout', '--', 'src/b.ts'], wt1);
    const res1 = await commitWorktreeChanges(wt1, 'Task A', ['src/a.ts'], true);
    const res2 = await commitWorktreeChanges(wt2, 'Task B', ['src/b.ts'], true);
    expect(res1.committed).toBe(true);
    expect(res2.committed).toBe(true);

    // Original working tree must still be completely untouched
    expect(fs.readFileSync(path.join(repoPath, 'src', 'a.ts'), 'utf8')).toBe('export const a = 1;\n');

    const integrated = await integrateTaskBranches({
      repoPath,
      baseCommit,
      integrationBranch: 'sudhi/test/integrate',
      integrationWorktreePath: wtInt,
      branches: [
        { taskKey: 'task-a', branchName: 'sudhi/test/task-a' },
        { taskKey: 'task-b', branchName: 'sudhi/test/task-b' }
      ]
    });

    expect(integrated.ok).toBe(true);
    expect(integrated.diff).toContain('export const a = 42;');
    expect(integrated.diff).toContain('export const b = 99;');
    await expect(acceptIntegrationBranch({
      repoPath,
      baseCommit,
      integrationBranch: 'sudhi/test/integrate',
      targetBranch: 'main',
      reviewedCommit: baseCommit
    })).rejects.toThrow(/changed after verification/i);

    // Overlap protection when user has uncommitted edit on src/a.ts
    fs.writeFileSync(path.join(repoPath, 'src', 'a.ts'), 'export const a = 777;\n', 'utf8');
    await expect(
      acceptIntegrationBranch({
        repoPath,
        baseCommit,
        integrationBranch: 'sudhi/test/integrate',
        targetBranch: 'main'
      })
    ).rejects.toThrow(/uncommitted edits overlapping/i);

    // Clean working tree accepts cleanly
    await runGit(['checkout', '--', 'src/a.ts'], repoPath);
    const accepted = await acceptIntegrationBranch({
      repoPath,
      baseCommit,
      integrationBranch: 'sudhi/test/integrate',
      targetBranch: 'main',
      reviewedCommit: integrated.integrationCommit!
    });
    expect(accepted.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(accepted.commitSha).toBe(integrated.integrationCommit);
    expect(fs.readFileSync(path.join(repoPath, 'src', 'a.ts'), 'utf8')).toBe('export const a = 42;\n');
    expect(fs.readFileSync(path.join(repoPath, 'src', 'b.ts'), 'utf8')).toBe('export const b = 99;\n');

    const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'sudhi-remote-'));
    tempDirs.push(remote);
    await runGit(['init', '--bare'], remote);
    await runGit(['remote', 'add', 'origin', remote], repoPath);
    await runGit(['commit', '--allow-empty', '-m', 'Unreviewed local commit'], repoPath);
    await pushProjectBranch(repoPath, 'origin', 'main', 'git', accepted.commitSha);
    const remoteTip = await runGit(['rev-parse', 'refs/heads/main'], remote);
    expect(remoteTip.stdout.trim()).toBe(accepted.commitSha);

    await removeWorktreeAndBranch(repoPath, wt1, 'sudhi/test/task-a');
    await removeWorktreeAndBranch(repoPath, wt2, 'sudhi/test/task-b');
    await removeWorktreeAndBranch(repoPath, wtInt, 'sudhi/test/integrate');
  }, 30000);

  it('preserves the merge parents so a repair can resolve and integrate a conflict', async () => {
    const { repoPath, baseCommit } = await createTempGitRepo();
    const runId = 'run-conflict-1';
    const wt1 = buildWorktreePath(repoPath, runId, 'c1');
    const wt2 = buildWorktreePath(repoPath, runId, 'c2');
    const wtInt = buildWorktreePath(repoPath, runId, 'c-int');
    const wtRepair = buildWorktreePath(repoPath, runId, 'c-repair');
    tempDirs.push(path.dirname(path.dirname(wt1)));

    await createIsolatedWorktree(repoPath, baseCommit, 'sudhi/c/1', wt1);
    await createIsolatedWorktree(repoPath, baseCommit, 'sudhi/c/2', wt2);

    fs.writeFileSync(path.join(wt1, 'src', 'a.ts'), 'export const a = 100;\n', 'utf8');
    fs.writeFileSync(path.join(wt2, 'src', 'a.ts'), 'export const a = 200;\n', 'utf8');
    await commitWorktreeChanges(wt1, 'C1', ['src/a.ts'], true);
    await commitWorktreeChanges(wt2, 'C2', ['src/a.ts'], true);

    const integrated = await integrateTaskBranches({
      repoPath,
      baseCommit,
      integrationBranch: 'sudhi/c/int',
      integrationWorktreePath: wtInt,
      branches: [
        { taskKey: 'c1', branchName: 'sudhi/c/1' },
        { taskKey: 'c2', branchName: 'sudhi/c/2' }
      ]
    });

    expect(integrated.ok).toBe(false);
    expect(integrated.conflictedFiles).toContain('src/a.ts');
    const repoCheck = await inspectGitRepository(repoPath);
    expect(repoCheck.dirtyFiles).toHaveLength(0);

    await createIsolatedWorktree(repoPath, integrated.integrationCommit!, 'sudhi/c/repair', wtRepair);
    await expect(
      runGit(['merge', '--no-ff', '--no-commit', integrated.conflictingBranch!], wtRepair)
    ).rejects.toThrow();
    fs.writeFileSync(path.join(wtRepair, 'src', 'a.ts'), 'export const a = 300;\n', 'utf8');
    await commitWorktreeChanges(wtRepair, 'Repair both changes', ['src/a.ts'], true);
    const repair = await integrateTaskBranches({
      repoPath,
      baseCommit,
      integrationBranch: 'sudhi/c/int',
      integrationWorktreePath: wtInt,
      branches: [
        { taskKey: 'repair', branchName: 'sudhi/c/repair' },
        { taskKey: 'c1', branchName: 'sudhi/c/1' },
        { taskKey: 'c2', branchName: 'sudhi/c/2' }
      ]
    });
    expect(repair.ok).toBe(true);
    expect(repair.diff).toContain('export const a = 300;');
    await removeWorktreeAndBranch(repoPath, wtRepair, 'sudhi/c/repair');

    await removeWorktreeAndBranch(repoPath, wt1, 'sudhi/c/1');
    await removeWorktreeAndBranch(repoPath, wt2, 'sudhi/c/2');
    await removeWorktreeAndBranch(repoPath, wtInt, 'sudhi/c/int');
  }, 30000);
});
