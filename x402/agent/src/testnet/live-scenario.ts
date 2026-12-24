import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { SafeTrustApiClient } from '../api';
import { SpendingLedger, loadSpendingConfigFromEnv } from '../payments';
import { createLiveScenarioApi } from './live-api';
import { createSafeWriter } from './redact';
import { runBookingScenario, SCENARIO, type ScenarioStatus } from './scenario';
import { DEFAULT_SECRETS_FILE, readSecretsFile } from './secrets-file';
import { assertTestnet, WALLET_KEYS } from './setup';

/**
 * `npm run scenario:testnet` — the La Fortuna booking scenario against a REAL
 * SafeTrust webhook and Stellar testnet. No mocks. (The offline mock is
 * `npm run demo:mock`.)
 *
 *   SAFETRUST_API_URL=https://...   webhook under test (required)
 *   SCENARIO_APPROVE=yes|no         answer to the approval step (asked on a TTY otherwise)
 *   SCENARIO_EXPECT=funded|declined|budget_stopped   expected outcome; exit 1 otherwise
 *   AGENT_FEE_BUDGET                defaults to 0.15 for this scenario
 */
async function main(): Promise<ScenarioStatus> {
  const out = createSafeWriter();
  assertTestnet(process.env);

  const baseUrl = process.env.SAFETRUST_API_URL?.trim();
  if (!baseUrl) throw new Error('Set SAFETRUST_API_URL to the webhook under test (this scenario never uses a mock).');

  const secrets = readSecretsFile(resolve(process.env.SAFETRUST_TESTNET_SECRETS_FILE ?? DEFAULT_SECRETS_FILE));
  const secretOf = (role: keyof typeof WALLET_KEYS): string | undefined =>
    process.env[WALLET_KEYS[role].env]?.trim() || secrets.get(WALLET_KEYS[role].env);
  const agentSecret = secretOf('agent');
  if (!agentSecret) throw new Error('No agent wallet. Run `npm run setup:testnet` first (or set AGENT_STELLAR_SECRET_KEY in CI secrets).');
  const platformSecret = secretOf('platform');

  const env = {
    ...process.env,
    STELLAR_NETWORK: 'testnet',
    AGENT_FEE_BUDGET: process.env.AGENT_FEE_BUDGET ?? String(SCENARIO.feeBudgetUsdc),
    ...(process.env.SAFETRUST_PLATFORM_WALLET || !platformSecret
      ? {}
      : { SAFETRUST_PLATFORM_WALLET: Keypair.fromSecret(platformSecret).publicKey() }),
  };
  const config = loadSpendingConfigFromEnv(env);
  const ledger = new SpendingLedger(config);
  const client = new SafeTrustApiClient({ baseUrl, ledger, secretKey: agentSecret });
  const api = createLiveScenarioApi({
    client,
    ledger,
    secretKey: agentSecret,
    rpcUrl: process.env.STELLAR_RPC_URL ?? 'https://soroban-testnet.stellar.org',
    usdcContract: ledger.getConfig().expectedAssetContract,
  });

  const preset = process.env.SCENARIO_APPROVE?.trim().toLowerCase();
  const approve = async (prompt: string): Promise<boolean> => {
    if (preset) return preset === 'yes';
    if (!process.stdin.isTTY) return false; // No human and no preset answer: decline.
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return (await rl.question(`${prompt} [yes/no] `)).trim().toLowerCase() === 'yes';
    } finally {
      rl.close();
    }
  };

  out(`SafeTrust live testnet scenario — ${baseUrl}`);
  out(`Agent wallet ${client.getWalletPublicKey()}, fee budget ${config.feeBudgetUsdc} USDC, platform ${config.expectedPayTo}`);
  const result = await runBookingScenario({ api, budget: {
    feesSpentUsdc: () => ledger.getFeesSpentUsdc(),
    remainingFeeBudgetUsdc: () => ledger.getRemainingFeeBudgetUsdc(),
    feeBudgetUsdc: () => config.feeBudgetUsdc,
  }, approve });
  return result.status;
}

main()
  .then((status) => {
    const expected = process.env.SCENARIO_EXPECT?.trim().toLowerCase() || 'funded';
    if (status !== expected) {
      createSafeWriter((line) => process.stderr.write(`${line}\n`))(`Expected ${expected}, got ${status}.`);
      process.exit(status === 'blocked' ? 2 : 1);
    }
  })
  .catch((error: unknown) => {
    createSafeWriter((line) => process.stderr.write(`${line}\n`))(
      `Scenario failed: ${error instanceof Error ? error.message : String(error)}`
    );
    process.exit(1);
  });
