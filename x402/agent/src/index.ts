#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createBookingAgentServer } from './server';
import { DEFAULT_SAFETRUST_API_URL } from './api';
import { loadSpendingConfigFromEnv } from './payments';
import { loadEffectiveSpendingConfig } from './spending-limits';
import { WalletSession } from './wallet-session';

async function main(): Promise<void> {
  const secretKey = process.env.STELLAR_SECRET_KEY?.trim();
  if (!secretKey) {
    process.stderr.write(
      'Error: STELLAR_SECRET_KEY environment variable is required.\n'
    );
    process.exit(1);
  }

  // Used only when SAFETRUST_API_TOKEN is unset: the wallet signs in by itself.
  const walletSession = new WalletSession({
    baseUrl: process.env.SAFETRUST_API_URL ?? DEFAULT_SAFETRUST_API_URL,
    secretKey,
    network: loadSpendingConfigFromEnv().network,
  });

  // Read the server-side limits before building the ledger and take the lower
  // of each against the env values (issue #944). If the call fails, the env
  // values are kept and a warning is logged.
  const spendingConfig = await loadEffectiveSpendingConfig({
    baseUrl: process.env.SAFETRUST_API_URL,
    walletSession,
  });

  const { server } = createBookingAgentServer({
    secretKey,
    apiBaseUrl: process.env.SAFETRUST_API_URL,
    spendingConfig,
    walletSession,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Fatal MCP server error: ${message}\n`);
  process.exit(1);
});
