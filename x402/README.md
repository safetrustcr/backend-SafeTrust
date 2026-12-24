# x402 Payment Packages

This directory contains SafeTrust's agent payment packages:

- [`agent/`](agent/README.md) is the MCP booking agent. It uses x402 for paid
  booking endpoints and can also use the local MPP client.
- `mpp/` contains the shared Stellar Machine Payments Protocol client imported
  by the agent as a local package.

The agent depends on the MPP package at `../mpp`, so build the MPP client before
building or running the agent. The payment middleware used by the webhook
remains in `webhook/src`; it is not part of this directory.
