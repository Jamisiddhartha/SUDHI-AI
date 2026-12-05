import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') {
  throw new Error('Build the Windows installer on Windows.');
}

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = manifest.version;
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  throw new Error('A numeric release version is required.');
}

const hasWinCsc = Boolean(process.env.WIN_CSC_LINK?.trim());
if (hasWinCsc && !process.env.WIN_CSC_KEY_PASSWORD?.trim()) {
  throw new Error('WIN_CSC_KEY_PASSWORD must be provided alongside WIN_CSC_LINK.');
}
if (process.env.SUDHI_REQUIRE_SIGNATURE === '1' && !hasWinCsc) {
  throw new Error('Set WIN_CSC_LINK and WIN_CSC_KEY_PASSWORD for a signed Windows installer release.');
}

const outputDir = path.join(root, 'release');
fs.mkdirSync(outputDir, { recursive: true });

const ebCli = path.join(root, 'node_modules', 'electron-builder', 'cli.js');
if (!fs.existsSync(ebCli)) {
  throw new Error('electron-builder is not installed. Run npm install --save-dev electron-builder first.');
}

const extraArgs = [];
if (!hasWinCsc) {
  // Unsigned local dev/CI packaging skips winCodeSign download lookup when WIN_CSC_LINK is unset
  extraArgs.push('-c.win.signAndEditExecutable=false');
}

execFileSync(
  process.execPath,
  [ebCli, '--win', 'nsis', '--x64', '--config', path.join(root, 'electron-builder.yml'), ...extraArgs],
  {
    cwd: root,
    stdio: 'inherit',
    env: process.env
  }
);

const installerPath = path.join(outputDir, `Sudhi-AI-Setup-${version}.exe`);
if (!fs.existsSync(installerPath)) {
  throw new Error(`Expected installer was not produced at "${installerPath}"`);
}

const digest = createHash('sha256').update(fs.readFileSync(installerPath)).digest('hex');
fs.writeFileSync(`${installerPath}.sha256`, `${digest}  ${path.basename(installerPath)}\n`);

console.log(
  'Windows installer:',
  installerPath,
  'SHA256:',
  digest,
  hasWinCsc ? 'Signed release (WIN_CSC_LINK)' : 'Local unsigned build'
);
