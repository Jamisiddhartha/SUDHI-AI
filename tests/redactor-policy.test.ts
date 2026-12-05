import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { redactSecrets, scanUnifiedDiffForSecrets } from '../electron/shared/redactor';
import {
  assertAttachmentOutsideOrReadOnly,
  assertPathInsideRoot,
  evaluateCommandSafety,
  workerEnvironment
} from '../electron/main/security/policy';
import { INITIAL_COMMAND_DENYLIST } from '../electron/main/db/repositories';
import type { AppSettings } from '../electron/shared/types';

describe('Secret redaction & outgoing diff scan', () => {
  it('redacts database passwords, OpenAI keys, Google API keys, and bearer tokens', () => {
    const raw =
      'DATABASE_URL="postgresql://postgres:MySecretPass@localhost:5432/SIDHUAI" sk-proj-abcdefghijklmnopqrstuvwx AIzaSyD1234567890123456789012345678901 Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';
    const clean = redactSecrets(raw);
    expect(clean).not.toContain('MySecretPass');
    expect(clean).not.toContain('abcdefghijklmnopqrstuvwx');
    expect(clean).not.toContain('AIzaSyD1234567890123456789012345678901');
    expect(clean).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(clean).toContain('***REDACTED***');
  });

  it('flags added secrets in unified diffs while ignoring clean additions', () => {
    const diff = [
      'diff --git a/src/config.ts b/src/config.ts',
      '--- a/src/config.ts',
      '+++ b/src/config.ts',
      '@@ -1,2 +1,3 @@',
      ' export const ok = true;',
      '+export const leaked = "AIzaSyD1234567890123456789012345678901";'
    ].join('\n');

    const scan = scanUnifiedDiffForSecrets(diff);
    expect(scan.clean).toBe(false);
    expect(scan.findings).toHaveLength(1);
    expect(scan.findings[0]?.file).toBe('src/config.ts');
    expect(scan.findings[0]?.rule).toBe('Google API Key');
  });
});

describe('Security policy containment & command safety', () => {
  it('separates desktop secrets, provider credentials and project commands', () => {
    vi.stubEnv('GEMINI_API_KEY', 'ambient-test-value');
    vi.stubEnv('DATABASE_URL', 'desktop-test-value');
    try {
      expect(workerEnvironment().GEMINI_API_KEY).toBeUndefined();
      const provider = workerEnvironment({ GEMINI_API_KEY: 'selected-test-value', DATABASE_URL: 'blocked' });
      expect(provider.GEMINI_API_KEY).toBe('selected-test-value');
      expect(provider.DATABASE_URL).toBeUndefined();
    } finally { vi.unstubAllEnvs(); }
  });

  it('blocks path traversal outside worktree root', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sudhi-policy-'));
    try {
      const inside = path.join(tmpRoot, 'src', 'index.ts');
      expect(assertPathInsideRoot(inside, tmpRoot)).toBe(inside);
      expect(() => assertPathInsideRoot(path.join(tmpRoot, '..', 'outside.txt'), tmpRoot)).toThrow(
        /outside assigned workspace/i
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('distinguishes external read-only attachments from repo paths', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sudhi-att-'));
    try {
      const repo = path.join(base, 'repo');
      const external = path.join(base, 'handoff.html');
      fs.mkdirSync(repo, { recursive: true });
      fs.writeFileSync(external, '<h1>Design</h1>', 'utf8');
      const check = assertAttachmentOutsideOrReadOnly(external, repo);
      expect(check.insideRepo).toBe(false);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('blocks denylisted commands and preserves approval requirement', () => {
    const settings: AppSettings = {
      antigravityCliPath: null,
      codexCliPath: null,
      browserExecutablePath: null,
      maxParallelTasks: 3,
      maxTaskAttempts: 3,
      teamOwnerName: 'tester',
      requireCommandApproval: true,
      commandDenylist: INITIAL_COMMAND_DENYLIST
    };
    const blocked = evaluateCommandSafety('diskpart /s wipe.txt', settings);
    expect(blocked.allowed).toBe(false);

    const safe = evaluateCommandSafety('npm test', settings);
    expect(safe.allowed).toBe(true);
    expect(safe.requiresApproval).toBe(true);
  });

  it('blocks creating a file through an existing junction outside the worktree', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sudhi-junction-'));
    try {
      const workspace = path.join(temp, 'workspace');
      const outside = path.join(temp, 'outside');
      fs.mkdirSync(workspace);
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, path.join(workspace, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
      expect(() => assertPathInsideRoot('linked/new/file.txt', workspace)).toThrow(/outside assigned workspace/i);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});
