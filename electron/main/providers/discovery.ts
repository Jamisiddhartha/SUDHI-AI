import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AppSettings, DiscoveredBinaries } from '../../shared/types';

const execFileAsync = promisify(execFile);

async function whichExecutable(names: string[]): Promise<string | null> {
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  for (const name of names) {
    try {
      const { stdout } = await execFileAsync(cmd, [name], { windowsHide: true });
      const first = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s && fs.existsSync(s));
      if (first) return first;
    } catch {
      // Not on PATH
    }
  }
  return null;
}

function firstExistingFile(candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

export async function discoverBinaries(settings: AppSettings): Promise<DiscoveredBinaries> {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
  const appData = process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming');
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';

  const git = (await whichExecutable(['git'])) ?? firstExistingFile([
    path.join(programFiles, 'Git', 'cmd', 'git.exe')
  ]);

  const antigravity =
    firstExistingFile([settings.antigravityCliPath]) ??
    (await whichExecutable(['agy'])) ??
    firstExistingFile([
      path.join(home, '.gemini', 'bin', 'agy.exe'),
      path.join(localAppData, 'Programs', 'antigravity', 'bin', 'agy.exe'),
      path.join(appData, 'npm', 'agy.cmd')
    ]);

  const codexFromPath = await whichExecutable(['codex']);
  const codexCandidates = [
    codexFromPath,
    path.join(home, '.codex', 'plugins', '.plugin-appserver', 'codex.exe'),
    path.join(appData, 'npm', 'codex.cmd'),
    path.join(home, '.codex', '.sandbox-bin', 'codex.exe')
  ].filter((c): c is string => Boolean(c && fs.existsSync(c) && fs.statSync(c).isFile()));

  // On Windows, prefer Codex builds that include sibling helper executables (e.g. codex-code-mode-host.exe)
  const codexWithHelpers = codexCandidates.find((c) => {
    if (!c.toLowerCase().endsWith('.exe')) return true;
    return fs.existsSync(path.join(path.dirname(c), 'codex-code-mode-host.exe'));
  });

  const codex =
    firstExistingFile([settings.codexCliPath]) ??
    codexWithHelpers ??
    codexCandidates[0] ??
    null;

  const browser =
    firstExistingFile([settings.browserExecutablePath]) ??
    (await whichExecutable(['chrome', 'msedge', 'chromium'])) ??
    firstExistingFile([
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    ]);

  return { git, antigravity, codex, browser };
}
