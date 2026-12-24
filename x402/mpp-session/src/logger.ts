/**
 * Minimal structured logger that can never print a Stellar secret key.
 *
 * The closing key signs every channel close, so it must stay out of logs even
 * when an error message or a library object happens to contain it. Every log
 * line is serialised, then any Stellar secret seed (`S` + 55 base32 chars) and
 * any value under a secret-looking key is replaced before it is written.
 */

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
  error(message: string, fields?: Record<string, unknown>): void
}

const SECRET_SEED = /S[A-Z2-7]{55}/g
const SECRET_FIELD = /secret|seed|private|password|mnemonic/i
export const REDACTED = '[REDACTED]'

/** Returns a copy of `value` that is safe to log. */
export function redact(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return value.replace(SECRET_SEED, REDACTED)
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Error) {
    return { name: value.name, message: redact(value.message, seen) }
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[Circular]'
    seen.add(value)
    return value.map((item) => redact(item, seen))
  }
  if (value && typeof value === 'object') {
    if (seen.has(value)) return '[Circular]'
    seen.add(value)
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      out[key] = SECRET_FIELD.test(key) ? REDACTED : redact(item, seen)
    }
    return out
  }
  return value
}

type Level = 'debug' | 'info' | 'warn' | 'error'
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export function createLogger(options: {
  level?: Level
  write?: (line: string) => void
  base?: Record<string, unknown>
} = {}): Logger {
  const min = ORDER[options.level ?? 'info']
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`))
  const log = (level: Level, message: string, fields?: Record<string, unknown>): void => {
    if (ORDER[level] < min) return
    try {
      const entry = redact({
        level,
        time: new Date().toISOString(),
        service: 'mpp-session',
        ...options.base,
        message,
        ...fields,
      })
      write(JSON.stringify(entry))
    } catch {
      // Logging must never break a payment or a close.
    }
  }
  return {
    debug: (message, fields) => log('debug', message, fields),
    info: (message, fields) => log('info', message, fields),
    warn: (message, fields) => log('warn', message, fields),
    error: (message, fields) => log('error', message, fields),
  }
}

/** Adapts this logger to the `Logger` shape `@stellar/mpp` accepts. */
export function toMppLogger(logger: Logger): {
  debug: (message: string, ...args: unknown[]) => void
  info: (message: string, ...args: unknown[]) => void
  warn: (message: string, ...args: unknown[]) => void
  error: (message: string, ...args: unknown[]) => void
} {
  const fieldsOf = (args: unknown[]): Record<string, unknown> | undefined =>
    args.length === 0 ? undefined : { details: args.length === 1 ? args[0] : args }
  return {
    debug: (message, ...args) => logger.debug(message, fieldsOf(args)),
    info: (message, ...args) => logger.info(message, fieldsOf(args)),
    warn: (message, ...args) => logger.warn(message, fieldsOf(args)),
    error: (message, ...args) => logger.error(message, fieldsOf(args)),
  }
}
