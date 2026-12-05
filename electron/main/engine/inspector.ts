import fs from 'node:fs';
import path from 'node:path';
import type { ProjectAttachment, ProjectInspection } from '../../shared/types';
import { inspectGitRepository } from '../git/git-service';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-electron',
  'build',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
  '.venv',
  'venv',
  '__pycache__'
]);

const INSTRUCTION_CANDIDATES = [
  'AGENTS.md',
  'CLAUDE.md',
  'README.md',
  '.github/copilot-instructions.md'
];

function walkTreeSample(rootDir: string, maxFiles = 350): string[] {
  const results: string[] = [];
  const queue: string[] = [''];

  while (queue.length > 0 && results.length < maxFiles) {
    const relDir = queue.shift()!;
    const absDir = path.join(rootDir, relDir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          queue.push(relPath);
        }
      } else if (entry.isFile()) {
        results.push(relPath.replace(/\\/g, '/'));
      }
    }
  }
  return results;
}

export async function inspectProjectWorkspace(
  projectPath: string,
  gitBin = 'git'
): Promise<ProjectInspection> {
  const gitInfo = await inspectGitRepository(projectPath, gitBin);

  const packageScripts: Record<string, string> = {};
  const pkgJsonPath = path.join(projectPath, 'package.json');
  if (fs.existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
        scripts?: Record<string, unknown>;
      };
      if (pkg.scripts && typeof pkg.scripts === 'object') {
        for (const [k, v] of Object.entries(pkg.scripts)) {
          if (typeof v === 'string') packageScripts[k] = v;
        }
      }
    } catch {
      // Ignore malformed package.json during inspection
    }
  }

  const instructionSnippets: Array<{ path: string; excerpt: string }> = [];
  for (const rel of INSTRUCTION_CANDIDATES) {
    const abs = path.join(projectPath, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      try {
        const text = fs.readFileSync(abs, 'utf8').slice(0, 4000);
        instructionSnippets.push({ path: rel, excerpt: text });
      } catch {
        // Ignore unreadable file
      }
    }
  }

  return {
    projectPath,
    isGitRepo: gitInfo.isGitRepo,
    gitBranch: gitInfo.branch,
    baseCommit: gitInfo.headCommit,
    dirtyFiles: gitInfo.dirtyFiles,
    packageScripts,
    instructionSnippets,
    fileTreeSample: walkTreeSample(projectPath, 350),
    inspectedAt: new Date().toISOString()
  };
}

export function buildAttachmentContextForPrompt(attachments: ProjectAttachment[]): string {
  if (attachments.length === 0) return 'No external design or specification attachments.';
  const sections: string[] = [];

  for (const att of attachments) {
    if (!fs.existsSync(att.filePath)) {
      sections.push(`- ${att.label} (${att.filePath}): [MISSING ON DISK]`);
      continue;
    }
    if (att.mediaType.startsWith('text/') || att.mediaType === 'application/json') {
      const raw = fs.readFileSync(att.filePath, 'utf8').slice(0, 24000);
      sections.push(
        `### Read-Only Attachment: ${att.label} (${att.mediaType})\nSource Path (keep outside repository): ${att.filePath}\n\`\`\`\n${raw}\n\`\`\``
      );
    } else {
      sections.push(
        `### Read-Only Attachment: ${att.label} (${att.mediaType}, ${att.byteSize} bytes)\nSource Path (keep outside repository): ${att.filePath}`
      );
    }
  }
  return sections.join('\n\n');
}
