import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const SECRET_PATTERNS = [
  { name: 'OpenAI API Key', regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: 'Google API Key', regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { name: 'GitHub Token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: 'AWS Access Key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  {
    name: 'PostgreSQL URI with Password',
    regex: /\bpostgres(?:ql)?:\/\/[^:\s]+:(?!PASSWORD\b)[^@\s]+@[^\s"'`]+/gi
  },
  { name: 'Private Key', regex: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g }
];

const requiredOutputs = [
  path.join(rootDir, 'dist', 'index.html'),
  path.join(rootDir, 'dist-electron', 'main.cjs'),
  path.join(rootDir, 'dist-electron', 'preload.cjs'),
  ...fs.readdirSync(path.join(rootDir, 'electron', 'main', 'db', 'migrations')).filter(name => name.endsWith('.sql')).map(name => path.join(rootDir,'dist-electron','migrations',name))
];

for (const file of requiredOutputs) {
  if (!fs.existsSync(file)) {
    console.error(`Missing built release artifact: ${file}`);
    process.exit(1);
  }
}

// Verify .env is ignored by Git
try {
  execFileSync('git', ['check-ignore', '-q', '.env'], { cwd: rootDir });
} catch {
  console.error('Security check failed: .env must be ignored by .gitignore!');
  process.exit(1);
}

const scanRoots = ['src', 'electron', 'scripts', 'dist', 'dist-electron'];
const findings = [];

function walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (/\.(ts|tsx|js|mjs|cjs|html|css|sql|json)$/i.test(entry.name)) {
      const content = fs.readFileSync(full, 'utf8');
      for (const p of SECRET_PATTERNS) {
        p.regex.lastIndex = 0;
        if (p.regex.test(content)) {
          findings.push(`${path.relative(rootDir, full)} matched ${p.name}`);
        }
      }
    }
  }
}

for (const r of scanRoots) {
  walk(path.join(rootDir, r));
}

if (findings.length > 0) {
  console.error('Release security scan failed:\n' + findings.join('\n'));
  process.exit(1);
}

console.log('Release verification passed: build artifacts present, .env gitignored, 0 secrets found.');
