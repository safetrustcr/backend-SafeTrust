import { z } from 'zod';
import { DEFAULT_SAFETRUST_API_URL } from './api';
import {
  decimalCapToMaxAtomic,
  loadSpendingConfigFromEnv,
  type AgentSpendingConfig,
} from './payments';

/**
 * GET /api/v1/agent/limits response (webhook/src/routes/v1/agent/limits.handler.ts).
 * Amounts are decimal strings with exactly 7 fractional digits.
 */
export const agentSpendingLimitsResponseSchema = z.object({
  max_per_call: z.string(),
  session_budget: z.string(),
  max_deposit: z.string(),
  currency: z.string(),
  updated_at: z.string().nullable(),
});

export type ServerAgentSpendingLimits = z.infer<
  typeof agentSpendingLimitsResponseSchema
>;

/** Sink for the "which limit was used" notes; defaults to stderr. */
export interface SpendingLimitLogger {
  info(message: string): void;
  warn(message: string): void;
}

const stderrLogger: SpendingLimitLogger = {
  info: (message) => process.stderr.write(`${message}\n`),
  warn: (message) => process.stderr.write(`${message}\n`),
};

interface PickedLimit {
  value: number;
  /** Where the winning value came from. */
  source: 'env' | 'server';
  /** Exact 7-decimal atomic value of the winning limit. */
  atomic: bigint;
}

/** Parse a positive decimal cap into its exact 7-decimal atomic bigint. */
function toAtomicOrNull(value: number | string): bigint | null {
  try {
    const atomic = decimalCapToMaxAtomic(value);
    return atomic > 0n ? atomic : null;
  } catch {
    return null;
  }
}

/**
 * Pick the lower of an environment limit and the matching server limit. Logs
 * which one was used; the server only wins when it is strictly lower (and a
 * valid positive amount), so a server that echoes the env value or is larger
 * never loosens the agent's own limit.
 *
 * The comparison runs on exact atomic integers, never through Number(): two
 * large decimal caps that round to the same float must still be ordered by
 * their real values.
 */
function pickLower(
  envValue: number,
  envAtomic: bigint,
  serverText: string,
  name: string,
  logger: SpendingLimitLogger
): PickedLimit {
  const serverAtomic = toAtomicOrNull(serverText);
  if (serverAtomic !== null && serverAtomic < envAtomic) {
    const serverValue = Number(serverText);
    if (Number.isFinite(serverValue)) {
      logger.info(
        `${name}: using server limit ${serverText} USDC (lower than env ${envValue})`
      );
      return { value: serverValue, source: 'server', atomic: serverAtomic };
    }
  }
  logger.info(
    `${name}: using env limit ${envValue} USDC (server ${serverText} is not lower)`
  );
  return { value: envValue, source: 'env', atomic: envAtomic };
}

/**
 * Upper bound for the advisory limits request. Keeps a stalled endpoint (or a
 * body that never finishes) from blocking agent startup past this deadline.
 */
export const SPENDING_LIMITS_REQUEST_TIMEOUT_MS = 5000;

/**
 * Set each SpendingLedger limit (per-call fee, session fee budget and max
 * deposit) to the lower of the env value and the value stored on the server.
 * Logs which one was used for each limit.
 */
export function applyServerSpendingLimits(
  envConfig: AgentSpendingConfig,
  limits: ServerAgentSpendingLimits,
  logger: SpendingLimitLogger = stderrLogger
): AgentSpendingConfig {
  const envPerCallAtomic = BigInt(
    envConfig.maxFeePerCallAtomic ??
      decimalCapToMaxAtomic(envConfig.maxFeePerCallUsdc).toString()
  );
  const envBudgetAtomic = BigInt(
    envConfig.feeBudgetAtomic ??
      decimalCapToMaxAtomic(envConfig.feeBudgetUsdc).toString()
  );
  const envDepositAtomic = BigInt(
    envConfig.maxDepositAtomic ??
      decimalCapToMaxAtomic(envConfig.maxDepositUsdc).toString()
  );
  const perCall = pickLower(
    envConfig.maxFeePerCallUsdc,
    envPerCallAtomic,
    limits.max_per_call,
    'AGENT_MAX_FEE_PER_CALL',
    logger
  );
  const budget = pickLower(
    envConfig.feeBudgetUsdc,
    envBudgetAtomic,
    limits.session_budget,
    'AGENT_FEE_BUDGET',
    logger
  );
  const deposit = pickLower(
    envConfig.maxDepositUsdc,
    envDepositAtomic,
    limits.max_deposit,
    'AGENT_MAX_DEPOSIT',
    logger
  );

  return {
    ...envConfig,
    maxFeePerCallUsdc: perCall.value,
    feeBudgetUsdc: budget.value,
    maxDepositUsdc: deposit.value,
    // Keep the exact 7-decimal stroop caps in step with the chosen limits:
    // the atomic comparison already keeps the winning value exact, so a large
    // server cap is not rounded back up through Number().
    maxFeePerCallAtomic: perCall.atomic.toString(),
    feeBudgetAtomic: budget.atomic.toString(),
    maxDepositAtomic: deposit.atomic.toString(),
  };
}

export interface LoadEffectiveSpendingConfigOptions {
  /** SafeTrust API base URL (default: SAFETRUST_API_URL or http://localhost:3000). */
  baseUrl?: string;
  /** Firebase ID token for SafeTrust /api routes (default: SAFETRUST_API_TOKEN). */
  sessionToken?: string;
  /** Session to use when there is no token, so the wallet signs in instead. */
  walletSession?: { getToken(): Promise<string> };
  /** Optional custom fetch (for testing or a mock transport). */
  fetch?: typeof globalThis.fetch;
  /** Environment to read the base config and fallbacks from (default: process.env). */
  env?: NodeJS.ProcessEnv;
  /** Optional logger override (default: stderr). */
  logger?: SpendingLimitLogger;
}

/**
 * Stop waiting for `work` when `signal` aborts. The work itself goes on, so a
 * slow sign-in still completes for the other users of the shared session.
 */
function beforeAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('SafeTrust sign-in timed out')), {
      once: true,
    });
  });
  return Promise.race([work, aborted]);
}

async function fetchAgentSpendingLimits(
  options: LoadEffectiveSpendingConfigOptions
): Promise<ServerAgentSpendingLimits> {
  // Use the supplied environment as the single source when one is given, so a
  // test or caller that passes `env: {}` is not silently re-checked against
  // process.env afterwards.
  const env = options.env ?? process.env;
  const baseUrl = (
    options.baseUrl ?? env.SAFETRUST_API_URL ?? DEFAULT_SAFETRUST_API_URL
  ).replace(/\/+$/, '');
  const doFetch = options.fetch ?? globalThis.fetch;
  // One deadline covers signing in, the request and reading the response body,
  // so a server that stalls at any point cannot hang agent startup.
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    SPENDING_LIMITS_REQUEST_TIMEOUT_MS
  );
  try {
    const token =
      (options.sessionToken ?? env.SAFETRUST_API_TOKEN ?? '').trim() ||
      (options.walletSession &&
        (await beforeAbort(options.walletSession.getToken(), controller.signal)));
    if (!token) {
      throw new Error('A SafeTrust session is required to read agent spending limits');
    }

    const response = await doFetch(`${baseUrl}/api/v1/agent/limits`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      // Cancel the unread body so a stalled error response cannot hold its
      // connection open past the deadline. Keep the HTTP error either way.
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`GET /api/v1/agent/limits failed (${response.status})`);
    }

    const parsed = agentSpendingLimitsResponseSchema.safeParse(
      await response.json()
    );
    if (!parsed.success) {
      throw new Error('GET /api/v1/agent/limits returned an unexpected body');
    }
    return parsed.data;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Load the environment spending config, then lower each limit to the server's
 * stored value when `GET /api/v1/agent/limits` returns a smaller one. On any
 * failure (missing session token, network error, malformed body) the env values
 * are kept unchanged and a warning is logged.
 */
export async function loadEffectiveSpendingConfig(
  options: LoadEffectiveSpendingConfigOptions = {}
): Promise<AgentSpendingConfig> {
  const env = options.env ?? process.env;
  const logger = options.logger ?? stderrLogger;
  const envConfig = loadSpendingConfigFromEnv(env);

  try {
    const limits = await fetchAgentSpendingLimits(options);
    return applyServerSpendingLimits(envConfig, limits, logger);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn(
      `Could not load server agent spending limits (${message}); keeping environment limits.`
    );
    return envConfig;
  }
}
