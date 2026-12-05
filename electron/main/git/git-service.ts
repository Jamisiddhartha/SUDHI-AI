import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { GitDirtyFile } from '../../shared/types';
import { assertPathInsideRoot, workerEnvironment } from '../security/policy';

const execFileAsync = promisify(execFile);

export interface GitCommandResult {
  stdout: string;
  stderr: string;
}

export async function runGit(
  args: string[],
  cwd: string,
  gitBin = 'git'
): Promise<GitCommandResult> {
  const { stdout, stderr } = await execFileAsync(gitBin, args, {
    cwd,
    windowsHide: true,
    env: workerEnvironment(),
    maxBuffer: 32 * 1024 * 1024,
    encoding: 'utf8'
  });
  return { stdout, stderr };
}

export interface GitRepoInspection {
  isGitRepo: boolean;
  branch: string | null;
  headCommit: string | null;
  dirtyFiles: GitDirtyFile[];
  remotes: string[];
}

export async function inspectGitRepository(
  repoPath: string,
  gitBin = 'git'
): Promise<GitRepoInspection> {
  try {
    const check = await runGit(['rev-parse', '--is-inside-work-tree'], repoPath, gitBin);
    if (check.stdout.trim() !== 'true') {
      return { isGitRepo: false, branch: null, headCommit: null, dirtyFiles: [], remotes: [] };
    }
  } catch {
    return { isGitRepo: false, branch: null, headCommit: null, dirtyFiles: [], remotes: [] };
  }

  let branch: string | null = null;
  try {
    const b = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath, gitBin);
    branch = b.stdout.trim() || null;
  } catch {
    branch = null;
  }

  let headCommit: string | null = null;
  try {
    const h = await runGit(['rev-parse', 'HEAD'], repoPath, gitBin);
    headCommit = h.stdout.trim() || null;
  } catch {
    headCommit = null;
  }

  const dirtyFiles: GitDirtyFile[] = [];
  const statusRes = await runGit(
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'],
    repoPath,
    gitBin
  );
  const entries = statusRes.stdout.split('\0').filter(Boolean);
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    const indexStatus = xy[0] ?? ' ';
    const worktreeStatus = xy[1] ?? ' ';
    const untracked = xy === '??';
    dirtyFiles.push({
      path: filePath.replace(/\\/g, '/'),
      status: xy.trim() || 'M',
      staged: indexStatus !== ' ' && !untracked,
      untracked: untracked || worktreeStatus !== ' '
    });
  }

  let remotes: string[] = [];
  try {
    const r = await runGit(['remote'], repoPath, gitBin);
    remotes = r.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    remotes = [];
  }

  return { isGitRepo: true, branch, headCommit, dirtyFiles, remotes };
}

export function buildWorktreePath(repoPath: string, runId: string, name: string): string {
  const hash = crypto.createHash('sha1').update(path.resolve(repoPath)).digest('hex').slice(0, 10);
  const safeName = name.replace(/[^a-zA-Z0-9_-]/g, '-');
  return path.join(os.tmpdir(), 'sudhi-ai-worktrees', hash, runId.slice(0, 8), safeName);
}

function assertManagedWorktree(repoPath: string, worktreePath: string): void {
  const repoHash = crypto.createHash('sha1').update(path.resolve(repoPath)).digest('hex').slice(0, 10);
  const root = path.join(fs.realpathSync(os.tmpdir()), 'sudhi-ai-worktrees', repoHash);
  const safePath = assertPathInsideRoot(worktreePath, root);
  const relative = path.relative(root, safePath);
  if (!/^[a-zA-Z0-9-]{1,8}[\\/][a-zA-Z0-9_-]+$/.test(relative)) {
    throw new Error('Expected a temporary Sudhi AI worktree for the selected repository.');
  }
}

export async function createIsolatedWorktree(
  repoPath: string,
  baseCommit: string,
  branchName: string,
  worktreePath: string,
  gitBin = 'git'
): Promise<void> {
  assertManagedWorktree(repoPath, worktreePath);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  if (fs.existsSync(worktreePath)) {
    await runGit(['worktree', 'remove', '--force', worktreePath], repoPath, gitBin).catch(
      () => undefined
    );
    fs.rmSync(worktreePath, { recursive: true, force: true });
  }
  await runGit(['branch', '-D', branchName], repoPath, gitBin).catch(() => undefined);
  await runGit(['worktree', 'add', '-b', branchName, worktreePath, baseCommit], repoPath, gitBin);

  // Link gitignored node_modules as a junction if the source repo has one, so real tests/builds run cleanly.
  const srcModules = path.join(repoPath, 'node_modules');
  const dstModules = path.join(worktreePath, 'node_modules');
  if (fs.existsSync(srcModules) && !fs.existsSync(dstModules)) {
    try {
      await runGit(['check-ignore', '-q', 'node_modules'], repoPath, gitBin);
      fs.symlinkSync(srcModules, dstModules, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // Not gitignored; do not link untracked node_modules silently.
    }
  }
}

export async function removeWorktreeAndBranch(
  repoPath: string,
  worktreePath: string | null,
  branchName: string | null,
  gitBin = 'git'
): Promise<void> {
  if (worktreePath) assertManagedWorktree(repoPath, worktreePath);
  if (branchName && !branchName.startsWith('sudhi/')) {
    throw new Error('Expected a Sudhi AI branch.');
  }
  if (worktreePath && fs.existsSync(worktreePath)) {
    const linkedModules = path.join(worktreePath, 'node_modules');
    try {
      if (fs.existsSync(linkedModules) && fs.lstatSync(linkedModules).isSymbolicLink()) {
        fs.unlinkSync(linkedModules);
      }
    } catch {
      // Ignore unlink issues before worktree removal
    }
    await runGit(['worktree', 'remove', '--force', worktreePath], repoPath, gitBin).catch(
      () => undefined
    );
    if (fs.existsSync(worktreePath)) {
      fs.rmSync(worktreePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    }
  }
  if (branchName) {
    await runGit(['branch', '-D', branchName], repoPath, gitBin).catch(() => undefined);
  }
}

export async function getWorktreeChangedFiles(
  worktreePath: string,
  gitBin = 'git'
): Promise<string[]> {
  const status = await runGit(
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'],
    worktreePath,
    gitBin
  );
  return status.stdout.split('\0').filter(Boolean).map((entry) => entry.slice(3));
}

export function isFileOwned(filePath: string, ownedFiles: string[]): boolean {
  if (ownedFiles.length === 0) return false;
  const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  return ownedFiles.some((owned) => {
    const normOwned = owned.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (normOwned === '*') return true;
    return normalized === normOwned || normalized.startsWith(`${normOwned}/`);
  });
}

export function hasOwnedFileOverlap(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  return a.some((fa) => isFileOwned(fa, b)) || b.some((fb) => isFileOwned(fb, a));
}

export async function initializeGitRepository(
  repoPath: string,
  options: { initRepo?: boolean; createInitialCommit?: boolean; authorName?: string; gitBin?: string }
): Promise<GitRepoInspection> {
  const gitBin = options.gitBin ?? 'git';
  let status = await inspectGitRepository(repoPath, gitBin);
  if (!status.isGitRepo && options.initRepo) {
    await runGit(['init', '-b', 'main'], repoPath, gitBin).catch(async () => {
      await runGit(['init'], repoPath, gitBin);
    });
    status = await inspectGitRepository(repoPath, gitBin);
  }
  if (status.isGitRepo && !status.headCommit && options.createInitialCommit) {
    const hasName = await runGit(['config', 'user.name'], repoPath, gitBin).then(() => true, () => false);
    const hasEmail = await runGit(['config', 'user.email'], repoPath, gitBin).then(() => true, () => false);
    await runGit(['add', '-A'], repoPath, gitBin);
    const commitArgs: string[] = [];
    if (!hasName) commitArgs.push('-c', `user.name=${options.authorName || 'Sudhi AI'}`);
    if (!hasEmail) commitArgs.push('-c', 'user.email=sudhi-local@users.noreply.local');
    commitArgs.push('commit', '--allow-empty', '-m', 'Initial commit');
    await runGit(commitArgs, repoPath, gitBin);
    status = await inspectGitRepository(repoPath, gitBin);
  }
  return status;
}

export async function commitWorktreeChanges(
  worktreePath: string,
  commitMessage: string,
  ownedFiles: string[],
  enforceOwnership: boolean,
  gitBin = 'git'
): Promise<{ committed: boolean; commitSha: string | null; changedFiles: string[] }> {
  const changedFiles = await getWorktreeChangedFiles(worktreePath, gitBin);
  if (changedFiles.length === 0) {
    const mergeInProgress = await runGit(['rev-parse', '--verify', 'MERGE_HEAD'], worktreePath, gitBin)
      .then(() => true, () => false);
    if (!mergeInProgress) return { committed: false, commitSha: null, changedFiles: [] };
  }

  if (enforceOwnership) {
    const violations = changedFiles.filter((f) => !isFileOwned(f, ownedFiles));
    if (violations.length > 0) {
      throw new Error(
        `File ownership policy violation. Task edited unowned files: ${violations.join(', ')}`
      );
    }
  }

  await runGit(['add', '-A'], worktreePath, gitBin);
  await runGit(['commit', '-m', commitMessage], worktreePath, gitBin);
  const sha = await runGit(['rev-parse', 'HEAD'], worktreePath, gitBin);
  return {
    committed: true,
    commitSha: sha.stdout.trim(),
    changedFiles
  };
}

export interface IntegrationResult {
  ok: boolean;
  diff: string;
  integrationCommit: string | null;
  conflictedFiles: string[];
  conflictingBranch: string | null;
  error: string | null;
}

export async function integrateTaskBranches(input: {
  repoPath: string;
  baseCommit: string;
  integrationBranch: string;
  integrationWorktreePath: string;
  branches: Array<{ taskKey: string; branchName: string }>;
  gitBin?: string;
}): Promise<IntegrationResult> {
  const gitBin = input.gitBin ?? 'git';
  await createIsolatedWorktree(
    input.repoPath,
    input.baseCommit,
    input.integrationBranch,
    input.integrationWorktreePath,
    gitBin
  );

  for (const item of input.branches) {
    try {
      await runGit(
        ['merge', '--no-ff', item.branchName, '-m', `Sudhi AI integrate ${item.taskKey}`],
        input.integrationWorktreePath,
        gitBin
      );
    } catch (err) {
      const conflictStatus = await runGit(
        ['diff', '--name-only', '--diff-filter=U', '-z'],
        input.integrationWorktreePath,
        gitBin
      ).catch(() => ({ stdout: '', stderr: '' }));
      const conflictedFiles = conflictStatus.stdout.split('\0').filter(Boolean);
      const prefix = await runGit(['rev-parse', 'HEAD'], input.integrationWorktreePath, gitBin);
      await runGit(['merge', '--abort'], input.integrationWorktreePath, gitBin).catch(
        () => undefined
      );
      return {
        ok: false,
        diff: '',
        integrationCommit: prefix.stdout.trim(),
        conflictedFiles,
        conflictingBranch: item.branchName,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  const diffRes = await runGit(
    ['diff', `${input.baseCommit}..HEAD`],
    input.integrationWorktreePath,
    gitBin
  );
  const shaRes = await runGit(['rev-parse', 'HEAD'], input.integrationWorktreePath, gitBin);

  return {
    ok: true,
    diff: diffRes.stdout,
    integrationCommit: shaRes.stdout.trim(),
    conflictedFiles: [],
    conflictingBranch: null,
    error: null
  };
}

export async function getDiffBetweenCommits(
  repoPath: string,
  fromRef: string,
  toRef: string,
  gitBin = 'git'
): Promise<string> {
  const res = await runGit(['diff', `${fromRef}..${toRef}`], repoPath, gitBin);
  return res.stdout;
}

export async function getOutgoingHistoryPatch(
  worktreePath: string,
  baseCommit: string,
  commit: string,
  gitBin = 'git'
): Promise<string> {
  const history = await runGit(
    ['log', '-m', '-p', '--format=', '--no-ext-diff', '--no-textconv', '--no-renames', `${baseCommit}..${commit}`, '--'],
    worktreePath,
    gitBin
  );
  return history.stdout;
}

export async function acceptIntegrationBranch(input: {
  repoPath: string;
  baseCommit: string;
  integrationBranch: string;
  targetBranch: string;
  reviewedCommit?: string;
  gitBin?: string;
}): Promise<{ commitSha: string; changedFiles: string[] }> {
  const gitBin = input.gitBin ?? 'git';
  const inspection = await inspectGitRepository(input.repoPath, gitBin);
  if (!inspection.isGitRepo) {
    throw new Error(`"${input.repoPath}" is not a Git repository.`);
  }
  if (inspection.branch !== input.targetBranch) {
    throw new Error(
      `Current repository branch is "${inspection.branch}", expected "${input.targetBranch}". Refusing to switch branches automatically.`
    );
  }

  const tip = await runGit(['rev-parse', '--verify', input.integrationBranch], input.repoPath, gitBin);
  const reviewedCommit = tip.stdout.trim();
  if (input.reviewedCommit && input.reviewedCommit !== reviewedCommit) {
    throw new Error('The integration branch changed after verification. Run verification again.');
  }
  if (inspection.headCommit !== input.baseCommit && inspection.headCommit !== reviewedCommit) {
    throw new Error('The target branch moved since the run started. Start a new run from its current commit.');
  }
  const changedRes = await runGit(
    ['diff', '--name-only', '--no-renames', '-z', `${input.baseCommit}..${reviewedCommit}`],
    input.repoPath,
    gitBin
  );
  const integrationChanged = changedRes.stdout.split('\0').filter(Boolean);

  const dirtySet = new Set(inspection.dirtyFiles.map((d) => d.path));
  const overlapping = integrationChanged.filter((f) => dirtySet.has(f));
  if (overlapping.length > 0) {
    throw new Error(
      `Cannot accept changes because your working tree has uncommitted edits overlapping the integrated files: ${overlapping.join(', ')}`
    );
  }

  await runGit(['merge', '--ff-only', reviewedCommit], input.repoPath, gitBin);
  return {
    commitSha: reviewedCommit,
    changedFiles: integrationChanged
  };
}

export async function pushProjectBranch(
  repoPath: string,
  remote: string,
  branch: string,
  gitBin = 'git',
  reviewedCommit?: string
): Promise<{ output: string }> {
  const ref = reviewedCommit ? [reviewedCommit, 'refs/heads/' + branch].join(':') : branch;
  const res = await runGit(['push', '--', remote, ref], repoPath, gitBin);
  return { output: (res.stdout + '\n' + res.stderr).trim() };
}
