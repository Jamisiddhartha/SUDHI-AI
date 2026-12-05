import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outDir = path.join(rootDir, 'dist-electron');

fs.mkdirSync(outDir, { recursive: true });

await Promise.all([
  build({
    entryPoints: [path.join(rootDir, 'electron/main/index.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    outfile: path.join(outDir, 'main.cjs'),
    external: ['electron', 'pg-native', 'playwright-core', '@google/stitch-sdk'],
    sourcemap: true
  }),
  build({
    entryPoints: [path.join(rootDir, 'electron/preload/index.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    outfile: path.join(outDir, 'preload.cjs'),
    external: ['electron'],
    sourcemap: true
  })
]);

const migrationsSrc = path.join(rootDir, 'electron/main/db/migrations');
const migrationsDest = path.join(outDir, 'migrations');
if (fs.existsSync(migrationsSrc)) {
  fs.mkdirSync(migrationsDest, { recursive: true });
  for (const file of fs.readdirSync(migrationsSrc)) {
    if (file.endsWith('.sql')) {
      fs.copyFileSync(path.join(migrationsSrc, file), path.join(migrationsDest, file));
    }
  }
}

console.log('Built Electron main & preload bundles.');
