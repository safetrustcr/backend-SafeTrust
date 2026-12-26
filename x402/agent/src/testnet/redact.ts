/**
 * Output must never contain a Stellar secret key, in a terminal or in CI logs.
 * Every line the testnet tools print goes through `redactSecrets`.
 */
const SECRET_SEED = /S[A-Z2-7]{55}/g;
export const REDACTED = '[REDACTED]';

export function redactSecrets(text: string): string {
  return text.replace(SECRET_SEED, REDACTED);
}

export function containsSecret(text: string): boolean {
  return new RegExp(SECRET_SEED.source).test(text);
}

/** A line writer that redacts before printing. */
export function createSafeWriter(
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`)
): (line: string) => void {
  return (line) => write(redactSecrets(line));
}
