import { resolve } from 'node:path';
import { createSafeWriter } from './redact';
import { DEFAULT_SECRETS_FILE } from './secrets-file';
import { createHorizonNetwork, faucetInstructions, SetupRefusedError, setupTestnetWallets } from './setup';

/** `npm run setup:testnet` */
async function main(): Promise<void> {
  const log = createSafeWriter();
  const secretsFile = resolve(process.env.SAFETRUST_TESTNET_SECRETS_FILE ?? DEFAULT_SECRETS_FILE);
  log('SafeTrust testnet wallet setup (testnet only)');
  const result = await setupTestnetWallets({ secretsFile, network: createHorizonNetwork(), log });
  for (const line of faucetInstructions(result.wallets.agent.publicKey)) log(line);
  log(`Platform wallet for SAFETRUST_PLATFORM_WALLET (webhook and agent): ${result.wallets.platform.publicKey}`);
  log(`Host wallet to register for the seeded La Fortuna host: ${result.wallets.host.publicKey}`);
}

main().catch((error: unknown) => {
  const log = createSafeWriter((line) => process.stderr.write(`${line}\n`));
  log(error instanceof SetupRefusedError ? `Refused: ${error.message}` : `Setup failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
