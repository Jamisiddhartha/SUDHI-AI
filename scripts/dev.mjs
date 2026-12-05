import { spawn } from 'node:child_process';
import electronPath from 'electron';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to allocate a TCP port for Vite dev server.'));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

function waitForHttp(url, timeoutMs = 30000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = async () => {
      try {
        const res = await fetch(url);
        if (res.ok) {
          resolve();
          return;
        }
      } catch {
        // Retry until ready or timeout
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`Timed out waiting for renderer server at ${url}`));
        return;
      }
      setTimeout(poll, 250);
    };
    poll();
  });
}

const port = Number(process.env.SUDHI_DEV_PORT) || (await findFreePort());
const devUrl = `http://127.0.0.1:${port}`;
const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';

const buildProc = spawn(npmCmd, ['run', 'build:electron'], {
  cwd: rootDir,
  stdio: 'inherit',
  shell: isWin
});
await new Promise((resolve, reject) => {
  buildProc.on('exit', (code) => {
    if (code === 0) resolve();
    else reject(new Error(`Electron build failed with exit code ${code}`));
  });
});

const viteProc = spawn(
  isWin ? 'npx.cmd' : 'npx',
  ['vite', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
  { cwd: rootDir, stdio: 'inherit', shell: isWin }
);

await waitForHttp(devUrl);

const electronEnv = {
  ...process.env,
  ELECTRON_RENDERER_URL: devUrl
};
delete electronEnv.ELECTRON_RUN_AS_NODE;

const electronProc = spawn(String(electronPath), ['.'], {
  cwd: rootDir,
  stdio: 'inherit',
  env: electronEnv
});

const shutdown = () => {
  viteProc.kill();
  electronProc.kill();
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

electronProc.on('exit', (code) => {
  viteProc.kill();
  process.exit(code ?? 0);
});
