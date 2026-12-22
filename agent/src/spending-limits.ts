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
  /** Where the winning value came from, so the deposit cap stays exact. */
  source: 'env' | 'server';
  /** Raw decimal text of the winning value. */
  text: string;
}

/**
 * Pick the lower of an environment limit and the matching server limit. Logs
 * which one was used; the server only wins when it is strictly lower (and a
 * valid positive amount), so a server that echoes the env value or is larger
 * never loosens the agent's own limit.
 */
function pickLower(
  envValue: number,
  serverText: string,
  name: string,
  logger: SpendingLimitLogger
): PickedLimit {
  const serverValue = Number(serverText);
  if (
    Number.isFinite(serverValue) &&
    serverValue > 0 &&
    serverValue < envValue
  ) {
    logger.info(
      `${name}: using server limit ${serverText} USDC (lower than env ${envValue})`
    );
    return { value: serverValue, source: 'server', text: serverText };
  }
  logger.info(
    `${name}: using env limit ${envValue} USDC (server ${serverText} is not lower)`
  );
  return { value: envValue, source: 'env', text: String(envValue) };
}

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
  const perCall = pickLower(
    envConfig.maxFeePerCallUsdc,
    limits.max_per_call,
    'AGENT_MAX_FEE_PER_CALL',
    logger
  );
  const budget = pickLower(
    envConfig.feeBudgetUsdc,
    limits.session_budget,
    'AGENT_FEE_BUDGET',
    logger
  );
  const deposit = pickLower(
    envConfig.maxDepositUsdc,
    limits.max_deposit,
    'AGENT_MAX_DEPOSIT',
    logger
  );

  return {
    ...envConfig,
    maxFeePerCallUsdc: perCall.value,
    feeBudgetUsdc: budget.value,
    maxDepositUsdc: deposit.value,
    // Keep the exact 7-decimal stroop cap in step with the chosen deposit
    // limit: parse the server decimal text directly (no Number round-trip),
    // and reuse the env-parsed value when the env limit wins.
    maxDepositAtomic:
      deposit.source === 'server'
        ? decimalCapToMaxAtomic(deposit.text).toString()
        : envConfig.maxDepositAtomic,
  };
}

export interface LoadEffectiveSpendingConfigOptions {
  /** SafeTrust API base URL (default: SAFETRUST_API_URL or http://localhost:3000). */
  baseUrl?: string;
  /** Firebase ID token for SafeTrust /api routes (default: SAFETRUST_API_TOKEN). */
  sessionToken?: string;
  /** Optional custom fetch (for testing or a mock transport). */
  fetch?: typeof globalThis.fetch;
  /** Environment to read the base config and fallbacks from (default: process.env). */
  env?: NodeJS.ProcessEnv;
  /** Optional logger override (default: stderr). */
  logger?: SpendingLimitLogger;
}

async function fetchAgentSpendingLimits(
  options: LoadEffectiveSpendingConfigOptions
): Promise<ServerAgentSpendingLimits> {
  const baseUrl = (
    options.baseUrl ??
    options.env?.SAFETRUST_API_URL ??
    process.env.SAFETRUST_API_URL ??
    DEFAULT_SAFETRUST_API_URL
  ).replace(/\/+$/, '');
  const token = (
    options.sessionToken ??
    options.env?.SAFETRUST_API_TOKEN ??
    process.env.SAFETRUST_API_TOKEN ??
    ''
  ).trim();
  if (!token) {
    throw new Error('SAFETRUST_API_TOKEN is required to read agent spending limits');
  }

  const doFetch = options.fetch ?? globalThis.fetch;
  const response = await doFetch(`${baseUrl}/api/v1/agent/limits`, {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
  });
  if (!response.ok) {
    throw new Error(`GET /api/v1/agent/limits failed (${response.status})`);
  }

  const parsed = agentSpendingLimitsResponseSchema.safeParse(
    await response.json()
  );
  if (!parsed.success) {
    throw new Error('GET /api/v1/agent/limits returned an unexpected body');
  }
  return parsed.data;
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
