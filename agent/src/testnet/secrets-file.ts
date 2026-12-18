import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Git-ignored file holding the scenario's testnet secret keys. */
export const DEFAULT_SECRETS_FILE = '.env.testnet';

const LINE = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/;

/** Parses KEY=VALUE lines. Never logs values. */
export function parseEnvFile(content: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const raw of content.split(/\r?\n/)) {
    if (raw.trim().startsWith('#')) continue;
    const match = LINE.exec(raw);
    if (match?.[1]) values.set(match[1], (match[2] ?? '').replace(/^['"]|['"]$/g, ''));
  }
  return values;
}

export function readSecretsFile(path: string): Map<string, string> {
  return existsSync(path) ? parseEnvFile(readFileSync(path, 'utf8')) : new Map();
}

/**
 * Returns true when git would ignore `path`, false when it would track it, and
 * null when git cannot tell (not a repository, or git is missing).
 */
export function isGitIgnored(path: string): boolean | null {
  try {
    execFileSync('git', ['check-ignore', '-q', path], { cwd: dirname(path), stdio: 'ignore' });
    return true;
  } catch (error) {
    const status = (error as { status?: number }).status;
    return status === 1 ? false : null;
  }
}

/** True when group or others can read or write the file (POSIX only). */
export function isTooOpen(path: string): boolean {
  if (process.platform === 'win32' || !existsSync(path)) return false;
  return (statSync(path).mode & 0o077) !== 0;
}

/**
 * Adds keys that are not in the file yet. An existing key is never changed:
 * the caller gets the stored value back. New files are created with mode 0600.
 */
export function addMissingSecrets(
  path: string,
  entries: Array<{ name: string; value: string; comment?: string }>
): { added: string[]; kept: string[] } {
  const existing = readSecretsFile(path);
  const added: string[] = [];
  const kept: string[] = [];
  const lines: string[] = [];
  for (const entry of entries) {
    if (existing.has(entry.name)) {
      kept.push(entry.name);
      continue;
    }
    if (entry.comment) lines.push(`# ${entry.comment}`);
    lines.push(`${entry.name}=${entry.value}`);
    added.push(entry.name);
  }
  if (lines.length === 0) return { added, kept };

  if (!existsSync(path)) {
    writeFileSync(
      path,
      '# SafeTrust testnet scenario keys. TESTNET ONLY. Never commit this file.\n',
      { mode: 0o600, flag: 'wx' }
    );
  }
  const current = readFileSync(path, 'utf8');
  const prefix = current.length > 0 && !current.endsWith('\n') ? '\n' : '';
  appendFileSync(path, `${prefix}${lines.join('\n')}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(path, 0o600);
  return { added, kept };
}
