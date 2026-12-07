import type { SecretFinding, SecretScanResult } from './types';

interface SecretPattern {
  rule: string;
  regex: RegExp;
}

const SECRET_PATTERNS: SecretPattern[] = [
  { rule: 'OpenAI API Key', regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g },
  { rule: 'Google API Key', regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { rule: 'GitHub Token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { rule: 'AWS Access Key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { rule: 'PostgreSQL Connection URI with Password', regex: /\bpostgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@[^\s"'`]+/gi },
  { rule: 'Bearer JWT / OAuth Token', regex: /Bearer\s+[A-Za-z0-9._-]{24,}/gi },
  { rule: 'Google OAuth Access Token', regex: /\bya29\.[A-Za-z0-9._-]{20,}\b/g },
  { rule: 'Google OAuth Refresh Token', regex: /\b1\/\/[0-9A-Za-z_-]{20,}\b/g },
  {
    rule: 'OAuth Token JSON Field',
    regex: /"(?:access_token|refresh_token|id_token|client_secret)"\s*:\s*"[^"]{8,}"/gi
  },
  { rule: 'Private Key Block', regex: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g },
  { rule: 'Generic Secret Assignment', regex: /(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|REFRESH_TOKEN|CLIENT_SECRET|PASSWORD|AUTH_TOKEN)\s*[:=]\s*["']?[A-Za-z0-9._/@+=-]{12,}["']?/gi }
];

export function redactSecrets(input: string): string {
  let output = input;
  for (const { regex } of SECRET_PATTERNS) {
    regex.lastIndex = 0;
    output = output.replace(regex, (match) => {
      if (match.toLowerCase().startsWith('postgres')) {
        return match.replace(/(:\/\/[^:\s]+:)([^@\s]+)(@)/, '$1***REDACTED***$3');
      }
      if (match.toLowerCase().startsWith('bearer ')) {
        return 'Bearer ***REDACTED***';
      }
      const prefix = match.slice(0, Math.min(6, match.length));
      return `${prefix}***REDACTED***`;
    });
  }
  return output;
}

export function redactRecord(obj: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!obj) return null;
  try {
    const serialized = JSON.stringify(obj);
    return JSON.parse(redactSecrets(serialized)) as Record<string, unknown>;
  } catch {
    return { redacted: true };
  }
}

export function scanUnifiedDiffForSecrets(diffText: string): SecretScanResult {
  const findings: SecretFinding[] = [];
  let currentFile = '<unknown>';
  let currentLine = 0;

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith('+++ b/')) {
      currentFile = rawLine.slice(6).trim();
      continue;
    }
    const hunkMatch = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
    if (hunkMatch) {
      currentLine = Number(hunkMatch[1]) - 1;
      continue;
    }
    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      currentLine += 1;
      const addedContent = rawLine.slice(1);
      for (const pattern of SECRET_PATTERNS) {
        pattern.regex.lastIndex = 0;
        if (pattern.regex.test(addedContent)) {
          findings.push({
            file: currentFile,
            line: Math.max(1, currentLine),
            rule: pattern.rule,
            excerpt: redactSecrets(addedContent.trim()).slice(0, 160)
          });
        }
      }
    } else if (!rawLine.startsWith('-')) {
      currentLine += 1;
    }
  }

  return {
    clean: findings.length === 0,
    findings,
    scannedAt: new Date().toISOString()
  };
}
