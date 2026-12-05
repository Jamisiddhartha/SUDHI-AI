import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import type {
  AppSettings,
  BrowserCheckResult,
  ProjectRecord,
  RunPlan,
  VerificationCommandResult,
  VerificationResult
} from '../../shared/types';
import { redactSecrets } from '../../shared/redactor';
import { discoverBinaries } from '../providers/discovery';
import { evaluateCommandSafety, workerEnvironment } from '../security/policy';

function runShellCommandInWorktree(
  command: string,
  cwd: string,
  settings: AppSettings,
  signal?: AbortSignal
): Promise<VerificationCommandResult> {
  const safety = evaluateCommandSafety(command, settings);
  if (!safety.allowed) {
    return Promise.resolve({
      command,
      exitCode: 1,
      stdout: '',
      stderr: `Blocked by command policy (${safety.matchedRule})`,
      durationMs: 0,
      passed: false
    });
  }

  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(command, [], {
      cwd,
      env: workerEnvironment(),
      shell: true,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(300000)]) : AbortSignal.timeout(300000),
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';

    child.stdout?.on('data', (d: Buffer) => {
      stdout = (stdout + redactSecrets(d.toString('utf8'))).slice(-20000);
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr = (stderr + redactSecrets(d.toString('utf8'))).slice(-20000);
    });
    child.on('error', (err) => {
      resolve({
        command,
        exitCode: 1,
        stdout,
        stderr: redactSecrets(err.message),
        durationMs: Date.now() - started,
        passed: false
      });
    });
    child.on('close', (code) => {
      const exitCode = code ?? 1;
      resolve({
        command,
        exitCode,
        stdout: stdout.slice(-20000),
        stderr: stderr.slice(-20000),
        durationMs: Date.now() - started,
        passed: exitCode === 0
      });
    });
  });
}

async function waitForUrlReachable(url: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    signal?.throwIfAborted();
    try {
      const timeout = AbortSignal.timeout(Math.min(1000, timeoutMs));
      const res = await fetch(url, { signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
      if (res.status < 500) return;
    } catch {
      // Retry until ready
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Preview URL "${url}" did not become reachable within ${timeoutMs}ms.`);
}

export async function runVerificationSuite(input: {
  project: ProjectRecord;
  plan: RunPlan;
  worktreePath: string;
  settings: AppSettings;
  signal?: AbortSignal;
  approveCommand?: (command: string) => Promise<boolean>;
  onLog: (level: 'info' | 'warn' | 'error', message: string) => void;
}): Promise<VerificationResult> {
  const commandsToRun = new Set<string>();
  if (input.project.acceptanceConfig.buildCommand) {
    commandsToRun.add(input.project.acceptanceConfig.buildCommand);
  }
  if (input.project.acceptanceConfig.testCommand) {
    commandsToRun.add(input.project.acceptanceConfig.testCommand);
  }
  const configuredCommands = new Set(commandsToRun);
  for (const cmd of input.plan.verificationCommands) {
    commandsToRun.add(cmd);
  }

  const commandResults: VerificationCommandResult[] = [];
  for (const cmd of commandsToRun) {
    input.signal?.throwIfAborted();
    if (
      !configuredCommands.has(cmd) &&
      input.settings.requireCommandApproval &&
      evaluateCommandSafety(cmd, input.settings).allowed &&
      !await input.approveCommand?.(cmd)
    ) {
      throw new Error(`Verification command was not approved: ${cmd}`);
    }
    input.signal?.throwIfAborted();
    input.onLog('info', `Running verification command: ${cmd}`);
    const res = await runShellCommandInWorktree(cmd, input.worktreePath, input.settings, input.signal);
    input.signal?.throwIfAborted();
    commandResults.push(res);
    if (!res.passed) {
      input.onLog('error', `Command failed (exit ${res.exitCode}): ${cmd}`);
    }
  }

  const browserResults: BrowserCheckResult[] = [];
  const hasBrowserChecks =
    input.plan.browserChecks.length > 0 || Boolean(input.project.acceptanceConfig.previewUrl);

  if (hasBrowserChecks) {
    const binaries = await discoverBinaries(input.settings);
    if (!binaries.browser || !fs.existsSync(binaries.browser)) {
      browserResults.push({
        title: 'Browser Runner Initialization',
        url: input.project.acceptanceConfig.previewUrl ?? '',
        passed: false,
        error:
          'No Chromium/Chrome/Edge executable was found. Configure browserExecutablePath in Sudhi AI Settings.',
        screenshotDataUrl: null,
        consoleErrors: [],
        pageErrors: [],
        stepResults: []
      });
    } else {
      let devProc: ChildProcess | null = null;
      const defaultUrl = input.project.acceptanceConfig.previewUrl ?? '';
      const devCmd = input.project.acceptanceConfig.devCommand;

      try {
        if (devCmd && defaultUrl) {
          const safety = evaluateCommandSafety(devCmd, input.settings);
          if (!safety.allowed) {
            throw new Error(`Dev command blocked by policy (${safety.matchedRule}): ${devCmd}`);
          }
          input.onLog('info', `Starting preview dev server: ${devCmd}`);
          devProc = spawn(devCmd, [], {
            cwd: input.worktreePath,
            env: workerEnvironment(),
            shell: true,
            windowsHide: true
          });
          devProc.on('error', (error) => {
            input.onLog('error', redactSecrets(error.message));
          });
          await waitForUrlReachable(
            defaultUrl,
            input.project.acceptanceConfig.readinessTimeoutMs ?? 30000,
            input.signal
          );
        }

        const browser = await chromium.launch({
          executablePath: binaries.browser,
          env: workerEnvironment(),
          headless: true
        });
        const closeBrowser = () => { void browser.close().catch(() => undefined); };
        input.signal?.addEventListener('abort', closeBrowser, { once: true });

        try {
          input.signal?.throwIfAborted();
          const checks =
            input.plan.browserChecks.length > 0
              ? input.plan.browserChecks
              : [
                  {
                    title: 'Configured Preview Check',
                    url: defaultUrl,
                    steps: [
                      { action: 'goto' as const, url: defaultUrl, description: 'Load preview URL' },
                      { action: 'screenshot' as const, description: 'Capture screen preview' }
                    ]
                  }
                ];

          for (const check of checks) {
            const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
            const consoleErrors: string[] = [];
            const pageErrors: string[] = [];
            page.on('console', (msg) => {
              if (msg.type() === 'error') consoleErrors.push(redactSecrets(msg.text()));
            });
            page.on('pageerror', (err) => {
              pageErrors.push(redactSecrets(err.message));
            });

            const stepResults: BrowserCheckResult['stepResults'] = [];
            let screenshotDataUrl: string | null = null;
            let mobileScreenshotDataUrl: string | null = null;
            let checkError: string | null = null;
            const targetUrl = check.url || defaultUrl;

            try {
              if (targetUrl) {
                await page.goto(targetUrl, { waitUntil: 'networkidle', timeout: 30000 });
              }
              for (const step of check.steps) {
                try {
                  if (step.action === 'goto') {
                    const u = step.url || targetUrl;
                    if (!u) throw new Error('No URL provided for goto step.');
                    await page.goto(u, { waitUntil: 'networkidle', timeout: 30000 });
                  } else if (step.action === 'click') {
                    if (!step.selector) throw new Error('Missing selector for click step.');
                    await page.click(step.selector, { timeout: 15000 });
                  } else if (step.action === 'fill') {
                    if (!step.selector) throw new Error('Missing selector for fill step.');
                    await page.fill(step.selector, step.value ?? '', { timeout: 15000 });
                  } else if (step.action === 'select') {
                    if (!step.selector) throw new Error('Missing selector for select step.');
                    await page.selectOption(step.selector, step.value ?? '', { timeout: 15000 });
                  } else if (step.action === 'waitForText') {
                    await page.waitForFunction(
                      (txt) => document.body.innerText.includes(txt),
                      step.value ?? '',
                      { timeout: 15000 }
                    );
                  } else if (step.action === 'reload') {
                    await page.reload({ waitUntil: 'networkidle', timeout: 30000 });
                  } else if (step.action === 'screenshot') {
                    const buf = await page.screenshot({ type: 'png', fullPage: false });
                    screenshotDataUrl = `data:image/png;base64,${buf.toString('base64')}`;
                  }
                  stepResults.push({ description: step.description, passed: true, error: null });
                } catch (err) {
                  const msg = redactSecrets(err instanceof Error ? err.message : String(err));
                  stepResults.push({ description: step.description, passed: false, error: msg });
                  throw err;
                }
              }
              if (!screenshotDataUrl) {
                const buf = await page.screenshot({ type: 'png', fullPage: false });
                screenshotDataUrl = `data:image/png;base64,${buf.toString('base64')}`;
              }
              // Verify responsive mobile layout without triggering state-mutating reloads
              await page.setViewportSize({ width: 390, height: 844 });
              const mobileText = (await page.locator('body').innerText({ timeout: 5000 }).catch(() => '')).trim();
              if (!mobileText) {
                stepResults.push({
                  description: 'Mobile viewport (390x844) renders visible content',
                  passed: false,
                  error: 'Page rendered empty body at 390x844 mobile viewport.'
                });
                throw new Error('Mobile viewport (390x844) rendered empty content.');
              }
              const mobileBuf = await page.screenshot({ type: 'png', fullPage: false });
              mobileScreenshotDataUrl = `data:image/png;base64,${mobileBuf.toString('base64')}`;
              stepResults.push({
                description: 'Mobile viewport (390x844) renders visible content',
                passed: true,
                error: null
              });
            } catch (err) {
              checkError = redactSecrets(err instanceof Error ? err.message : String(err));
              try {
                const buf = await page.screenshot({ type: 'png', fullPage: false });
                screenshotDataUrl = screenshotDataUrl ?? `data:image/png;base64,${buf.toString('base64')}`;
              } catch {
                // Ignore screenshot failure after page crash
              }
            } finally {
              await page.close();
            }

            const checkPassed =
              !checkError &&
              stepResults.every((s) => s.passed) &&
              pageErrors.length === 0 &&
              consoleErrors.length === 0;

            browserResults.push({
              title: check.title,
              url: targetUrl,
              passed: checkPassed,
              error: checkError,
              screenshotDataUrl,
              mobileScreenshotDataUrl,
              consoleErrors,
              pageErrors,
              stepResults
            });
          }
        } finally {
          input.signal?.removeEventListener('abort', closeBrowser);
          await browser.close();
        }
      } catch (err) {
        browserResults.push({
          title: 'Browser Verification Startup',
          url: defaultUrl,
          passed: false,
          error: redactSecrets(err instanceof Error ? err.message : String(err)),
          screenshotDataUrl: null,
          consoleErrors: [],
          pageErrors: [],
          stepResults: []
        });
      } finally {
        if (devProc) {
          try {
            devProc.kill();
          } catch {
            // Ignore cleanup errors
          }
        }
      }
    }
  }

  const allCommandsPassed = commandResults.every((c) => c.passed);
  const allBrowserPassed = browserResults.every((b) => b.passed);

  return {
    passed: allCommandsPassed && allBrowserPassed,
    commands: commandResults,
    browserChecks: browserResults,
    verifiedAt: new Date().toISOString()
  };
}
