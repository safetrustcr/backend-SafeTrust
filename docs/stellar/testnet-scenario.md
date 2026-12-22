# Live Testnet Booking Scenario

The booking agent's full scenario, run against a **real** SafeTrust webhook and **Stellar testnet**. Nothing in this run is mocked. The offline transcript that used to be called `demo:testnet` is now `npm run demo:mock`, so the two cannot be confused.

> **Status:** groundwork for [#931](https://github.com/safetrustcr/backend-SafeTrust/issues/931). Wallet setup, the seed, the runner and the CI workflow are in place. A full funded run waits on the backend issues listed under [What the run still waits on](#what-the-run-still-waits-on). Until they land, the runner stops at the first missing step and names the issues blocking it.

## The scenario

A guest's agent books a 5-night stay for 4 guests in La Fortuna:

| Phase | Action | Cost (USDC) |
|---|---|---|
| 1 Discovery | `search_properties` (La Fortuna, 4 guests) | free |
| 2 Checks | `verify_property_details` | 0.005 |
| 2 Checks | `check_booking_conditions` | 0.005 |
| 3 Hold | `hold_dates` | 0.010 |
| 4 Approval | the human says yes or no | free |
| 5 Booking | `create_booking` | 0.100 |
| 6 Escrow | `fund_deposit`: the agent signs the 45.00 USDC deposit | 45.00 into escrow |

Expected result:

- agent fees: **0.120 USDC** (checks 0.010, hold 0.010, booking 0.100);
- escrow holds exactly **45.00 USDC**;
- stay total 150.00 USDC (5 × 30.00), with **105.00 USDC** of rental balance due later.

Check-in is today + 14 days and check-out 5 nights later. The dates are always relative to the day of the run, so they never fall in the past. The run uses `AGENT_FEE_BUDGET=0.15` unless you set another value.

Every step prints its cost and, when there is an on-chain transaction, a `stellar.expert` testnet link. The run ends with the spending summary.

### Variants

| Variant | How to run it | Expected outcome |
|---|---|---|
| Happy path | `SCENARIO_APPROVE=yes` | `FUNDED`, fees 0.120, escrow 45.00 |
| User declines | `SCENARIO_APPROVE=no SCENARIO_EXPECT=declined` | no booking fee, nothing deposited, hold released |
| Tight budget | `AGENT_FEE_BUDGET=0.10 SCENARIO_EXPECT=budget_stopped` | stops **before** the 0.100 booking fee: 0.020 spent, nothing booked, the human is never asked |

When `SCENARIO_APPROVE` is not set, the runner asks on the terminal. Without a terminal (for example in CI), it declines.

Exit codes: `0` when the outcome matches `SCENARIO_EXPECT` (default `funded`), `2` when the run is blocked by unfinished backend work, and `1` for anything else.

## 1. Wallets: `npm run setup:testnet`

```bash
cd agent
npm ci
npm run setup:testnet
```

This creates three wallets, or reuses them if they already exist:

| Key in `agent/.env.testnet` | Wallet |
|---|---|
| `AGENT_STELLAR_SECRET_KEY` | The guest's agent: pays the x402 fees and signs the escrow deposit |
| `HOST_STELLAR_SECRET_KEY` | The host: receives the rental through the escrow |
| `PLATFORM_STELLAR_SECRET_KEY` | SafeTrust: receives the x402 fees (`SAFETRUST_PLATFORM_WALLET`) |

For each wallet, the setup funds the account with XLM from Friendbot if it does not exist yet and adds a trustline to Circle's testnet USDC (`GBBD47IF…LLFLA5`, contract `CBIELTK6…XQDAMA`). It then prints each **public** key with its XLM and USDC balances.

Safety rules, each covered by a test:

- **Testnet only.** If `STELLAR_NETWORK` is anything other than `testnet`, it refuses before it creates a key or makes a network call.
- **Never overwrites a key.** An existing key is reused as it is. Only missing keys are added. A malformed key stops the setup without being printed or replaced.
- **Secrets stay in one git-ignored file.** `agent/.env.testnet` is covered by `.env.*` in the root `.gitignore`. The setup refuses to write to a path git would track, and creates the file with mode `600`. If the file is readable by other users, the setup refuses to continue.
- **No secret is printed.** All output passes through a redactor that replaces anything shaped like a Stellar secret key with `[REDACTED]`.

Set `SAFETRUST_TESTNET_SECRETS_FILE` to use a different file. That file must also be ignored by git.

## 2. Testnet USDC from the Circle faucet

Friendbot only gives XLM. The agent wallet also needs USDC:

1. Open <https://faucet.circle.com>.
2. Select **USDC** and the **Stellar Testnet** network.
3. Paste the **agent** public key that `setup:testnet` printed. Never paste a secret key.
4. Request tokens. The faucet limits how much you get per request and per day. The run needs at least **45.12 USDC** (0.12 of fees plus the 45.00 deposit), and each further happy-path run needs another 45.12, so request more than once if needed.
5. Run `npm run setup:testnet` again to see the balance.

The USDC trustline must exist before the faucet can pay the wallet. `setup:testnet` adds it.

## 3. Seed the La Fortuna properties

`seeds/safetrust/1796700000000_la_fortuna_scenario_seed.sql` upserts:

| Property | Bedrooms | Guests | Per night | Deposit |
|---|---|---|---|---|
| Villa Arenal Vista | 3 | 6 | 30.00 | 45.00 |
| Casa Bosque | 2 | 4 | 24.00 | 36.00 |

Both properties are in La Fortuna (`address.city`). Their availability window runs from yesterday to 12 months from now, so the relative scenario dates always fall inside it. They belong to the demo owner (`demo-owner-uid-002`), which the existing user seeds create. The file is applied with the normal `hasura seed apply` for the `safetrust` tenant.

## 4. Run it

The agent uses the local `@safetrust/mpp` package, so build that first on a fresh checkout:

```bash
(cd x402/mpp && npm ci --legacy-peer-deps && npm run build)
cd agent
npm ci --legacy-peer-deps
SAFETRUST_API_URL=https://your-webhook.example \
SAFETRUST_API_TOKEN=<firebase-id-token> \
SCENARIO_APPROVE=yes \
npm run scenario:testnet
```

The runner reads the agent key from `agent/.env.testnet`, or from `AGENT_STELLAR_SECRET_KEY` in the environment (as CI does). It sets `SAFETRUST_PLATFORM_WALLET` from the platform key unless you set it yourself. The agent's normal spending checks apply to every fee: network, payee, asset, the per-call maximum and the session budget.

## CI

`.github/workflows/agent-testnet-scenario.yml` runs the scenario **only** on demand (`workflow_dispatch`, where you pick the variant) and on a weekly schedule. It never runs on pushes or pull requests, because it spends real testnet funds and needs a deployed webhook.

Repository configuration:

| Name | Kind | Value |
|---|---|---|
| `TESTNET_AGENT_SECRET_KEY` | secret | the agent wallet's secret key |
| `TESTNET_PLATFORM_WALLET` | variable | the platform public key |
| `TESTNET_SAFETRUST_API_URL` | variable | the webhook under test |
| `TESTNET_SAFETRUST_API_TOKEN` | secret | Firebase ID token of the account the agent books for; it expires after an hour, so refresh it before a run |

The job masks the secret key and passes it only through the environment. The runner's redactor is a second safeguard. Without the secret and the URL, the job skips with a notice instead of failing.

## What the run still waits on

| Step | Waiting on |
|---|---|
| Wallet-session search in La Fortuna | #922, #923 |
| `verify_property_details`, `check_booking_conditions` (paid checks) | #926 |
| `hold_dates` priced at 0.010 with an x402 receipt | #918, #919, #920, #922, #924 |
| `create_booking` at 0.100, then escrow funding | #918, #920, #922, #924 |
| The MPP-session variant | #930 |

Until a step is available, the runner reports `BLOCKED` with the step and its issues, and exits with code `2`. The scenario logic itself is tested offline in `agent/src/__tests__/testnet-scenario.test.ts`. That test runs the full path against a backend that behaves like the finished API, with fees paid through the agent's real spending ledger, and checks the happy path, the decline, the 0.10 budget stop, exact fee and escrow amounts, and redaction.

Transaction links for the x402 fee payments appear once the webhook returns settlement receipts (#920). The deposit transaction is linked as soon as it is submitted.
