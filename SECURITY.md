# Security Policy

SafeTrust handles escrow funds and payments, so we take security reports seriously and ask that you report them privately.

## Supported versions

The `main` branch is the only supported version. Fixes land on `main`; there are no maintained release branches or tags.

## Reporting a vulnerability

**Do not open a public issue for a security problem.** Use GitHub's private vulnerability reporting instead:

1. Open a private advisory: https://github.com/safetrustcr/backend-SafeTrust/security/advisories/new
2. Describe the issue with enough detail to reproduce it (affected component, steps, impact, and any proof of concept).

If the private advisory form is unavailable, contact a maintainer listed in [.github/CODEOWNERS](.github/CODEOWNERS) to get a private channel opened before sharing details.

## What to expect

- Acknowledgement of your report within 3 business days.
- An initial assessment (severity, whether it is in scope) within 7 business days.
- Updates as we work on a fix, and credit in the advisory once it is published, unless you prefer to stay anonymous.

Please give us a reasonable window to ship a fix before any public disclosure.

## Scope

In scope:

- The webhook service (`webhook/`): auth sync, escrow events, and its HTTP endpoints.
- Hasura metadata and permissions (`metadata/`): roles, row/column permissions, actions, and tenant isolation.
- The agent and x402 payment flow (`agent/`, `x402/`).
- Smart-contract integration: escrow lifecycle, TrustlessWork calls, and on-chain transaction handling.

Out of scope: issues in third-party dependencies (report those upstream) and anything requiring access to secrets that are already known to be compromised.
