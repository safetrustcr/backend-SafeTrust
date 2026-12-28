#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createBookingAgentServer } from './server';
import { loadEffectiveSpendingConfig } from './spending-limits';

async function main(): Promise<void> {
  const secretKey = process.env.STELLAR_SECRET_KEY?.trim();
  if (!secretKey) {
    process.stderr.write(
      'Error: STELLAR_SECRET_KEY environment variable is required.\n'
    );
    process.exit(1);
  }

  // Read the server-side limits before building the ledger and take the lower
  // of each against the env values (issue #944). If the call fails, the env
  // values are kept and a warning is logged.
  const spendingConfig = await loadEffectiveSpendingConfig({
    baseUrl: process.env.SAFETRUST_API_URL,
  });

  const { server } = createBookingAgentServer({
    secretKey,
    apiBaseUrl: process.env.SAFETRUST_API_URL,
    spendingConfig,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Fatal MCP server error: ${message}\n`);
  process.exit(1);
});
