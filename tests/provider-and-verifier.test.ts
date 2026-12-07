import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { discoverBinaries } from '../electron/main/providers/discovery';
import { inspectAntigravityConnection } from '../electron/main/providers/antigravity-acp';
import { inspectCodexConnection } from '../electron/main/providers/codex-app-server';
import { runVerificationSuite } from '../electron/main/engine/verifier';
import { INITIAL_COMMAND_DENYLIST } from '../electron/main/db/repositories';
import type { AppSettings, ProjectRecord, RunPlan } from '../electron/shared/types';

const baseSettings: AppSettings = {
  antigravityCliPath: null,
  codexCliPath: null,
  browserExecutablePath: null,
  maxParallelTasks: 3,
  maxTaskAttempts: 3,
  teamOwnerName: 'test-runner',
  requireCommandApproval: true,
  commandDenylist: INITIAL_COMMAND_DENYLIST
};

describe('Dynamic provider discovery, live protocol inspection & browser verification', () => {
  it('discovers real installed binaries and inspects Antigravity ACP and Codex App Server', async () => {
    const bins = await discoverBinaries(baseSettings);
    expect(bins.git).toBeTruthy();

    if (bins.antigravity) {
      const agyConn = await inspectAntigravityConnection(bins.antigravity, {
        id: 'probe-agy',
        ownerMachine: 'local-test'
      });
      expect(['connected', 'needs_auth', 'rate_limited']).toContain(agyConn.status);
      if (agyConn.status === 'connected') {
        expect(agyConn.availableModels.length).toBeGreaterThan(0);
        expect(agyConn.planTier).toBeTruthy();
      }
    }

    if (bins.codex) {
      const codexConn = await inspectCodexConnection(bins.codex, {
        id: 'probe-codex',
        ownerMachine: 'local-test'
      });
      expect(['connected', 'needs_auth', 'rate_limited']).toContain(codexConn.status);
      if (codexConn.status === 'connected') {
        expect(codexConn.availableModels.length).toBeGreaterThan(0);
      }
    }
  }, 90000);

  it('verifies interactive filter, batch submission, reload persistence, and screenshot via Playwright', async () => {
    const bins = await discoverBinaries(baseSettings);
    if (!bins.browser) {
      throw new Error('Browser executable not discovered on machine for browser verification test.');
    }

    let batchSubmitted = false;
    const server = http.createServer((req, res) => {
      if (req.url === '/api/submit' && req.method === 'POST') {
        batchSubmitted = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, batchSubmitted: true }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
        <html>
          <body>
            <input id="filter" placeholder="Filter employee" />
            <button id="submit-batch" onclick="fetch('/api/submit',{method:'POST'}).then(()=>location.reload())">Submit Batch</button>
            <div id="status">${batchSubmitted ? 'BATCH_SUBMITTED' : 'DRAFT'}</div>
          </body>
        </html>`);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test HTTP server');
    const url = `http://127.0.0.1:${addr.port}/`;

    const tmpWorktree = fs.mkdtempSync(path.join(os.tmpdir(), 'sudhi-verify-wt-'));
    try {
      const project: ProjectRecord = {
        id: 'proj-verify',
        name: 'verify-test',
        rootPath: tmpWorktree,
        defaultBranch: 'main',
        allowedProviders: ['codex'],
        acceptanceConfig: { previewUrl: url },
        createdAt: new Date().toISOString(),
        lastOpenedAt: new Date().toISOString()
      };

      const plan: RunPlan = {
        rationale: 'Verify interactive batch state changes across reload.',
        droppedTasks: [],
        tasks: [
          {
            key: 'verify-ui',
            title: 'Verify UI',
            description: 'Verify batch submission persists after reload',
            kind: 'test',
            preferredProvider: 'codex',
            requiresEdit: false,
            ownedFiles: [],
            dependencies: [],
            apiContract: null,
            acceptanceChecks: ['BATCH_SUBMITTED visible after reload']
          }
        ],
        verificationCommands: ['node -e "console.log(123)"'],
        browserChecks: [
          {
            title: 'Batch submit & reload persistence',
            url,
            steps: [
              { action: 'fill', selector: '#filter', value: 'Emp-01', description: 'Filter employee' },
              { action: 'click', selector: '#submit-batch', description: 'Submit batch' },
              { action: 'waitForText', value: 'BATCH_SUBMITTED', description: 'Confirm server state after reload' },
              { action: 'screenshot', description: 'Capture verified screen' }
            ]
          }
        ]
      };

      const result = await runVerificationSuite({
        approveCommand: async (command) => {
          expect(command).toBe('node -e "console.log(123)"');
          return true;
        },
        project,
        plan,
        worktreePath: tmpWorktree,
        settings: baseSettings,
        onLog: () => undefined
      });

      expect(result.passed).toBe(true);
      expect(result.commands[0]?.passed).toBe(true);
      expect(result.browserChecks[0]?.passed).toBe(true);
      expect(result.browserChecks[0]?.screenshotDataUrl).toMatch(/^data:image\/png;base64,/);
    } finally {
      server.close();
      fs.rmSync(tmpWorktree, { recursive: true, force: true });
    }
  }, 90000);
});
