import { execFileSync } from 'node:child_process';
import { closeSync, fchmodSync, fstatSync, openSync, readFileSync, statSync, writeSync } from 'node:fs';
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

function isMissing(error: unknown): boolean {
  return (error as { code?: string }).code === 'ENOENT';
}

export function readSecretsFile(path: string): Map<string, string> {
  try {
    return parseEnvFile(readFileSync(path, 'utf8'));
  } catch (error) {
    if (isMissing(error)) return new Map();
    throw error;
  }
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
  if (process.platform === 'win32') return false;
  try {
    return (statSync(path).mode & 0o077) !== 0;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

const HEADER = '# SafeTrust testnet scenario keys. TESTNET ONLY. Never commit this file.\n';

/**
 * Adds keys that are not in the file yet. An existing key is never changed:
 * the caller gets the stored value back. The file is opened once, created
 * with mode 0600 if missing, and read and appended through that one handle,
 * so it cannot be swapped between the check and the write.
 */
export function addMissingSecrets(
  path: string,
  entries: Array<{ name: string; value: string; comment?: string }>
): { added: string[]; kept: string[] } {
  const fd = openSync(path, 'a+', 0o600);
  try {
    if (process.platform !== 'win32') fchmodSync(fd, 0o600);
    const current = readFileSync(fd, 'utf8');
    const existing = parseEnvFile(current);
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
    if (lines.length > 0) {
      const empty = fstatSync(fd).size === 0;
      const prefix = empty ? HEADER : current.endsWith('\n') ? '' : '\n';
      const data = Buffer.from(`${prefix}${lines.join('\n')}\n`, 'utf8');
      let offset = 0;
      while (offset < data.length) {
        const written = writeSync(fd, data, offset, data.length - offset);
        if (written <= 0) throw new Error('Failed to write secrets file');
        offset += written;
      }
    }
    return { added, kept };
  } finally {
    closeSync(fd);
  }
}
