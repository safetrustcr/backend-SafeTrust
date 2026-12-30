# SafeTrust Booking Agent (MCP Server)

An MCP (Model Context Protocol) server that lets any AI assistant search, hold, and book SafeTrust properties with **in-code spending limits**, **automatic `@x402/fetch` fee payments**, and **verified Stellar escrow deposit signing**.

## How It Works

### 1. Session (wallet sign-in)
Every SafeTrust `/api` route requires a session. The agent opens its own with only its wallet: it signs a one-time challenge from `/api/auth/wallet-session`, exchanges the result for a Firebase ID token, and renews that token before it expires. With a session, discovery calls (`search_properties`, `check_availability`) are **free** (`0.00 USDC`).

- The wallet must be a funded, single-signer account. SafeTrust creates a separate account for it with the guest role only.
- A wallet that already belongs to a person's SafeTrust account is refused (`wallet_belongs_to_account`). Give the agent its own wallet.
- The agent signs only a sign-in challenge for its own wallet and network, whose domain is the host name of `SAFETRUST_API_URL`. Set `SAFETRUST_WALLET_DOMAIN` if the server's `WALLET_CHALLENGE_DOMAIN` is a different name.
- Tokens stay in memory and are never logged.

To book for an existing account instead, set `SAFETRUST_API_TOKEN` to a Firebase ID token of that account. It takes precedence over wallet sign-in, and the agent cannot renew it: it stops working after about an hour.

#### Deposit approvals need an agent session on the guest's account

A wallet session is an agent session on the agent's own account: its holds and bookings are recorded as `created_via = 'agent'`, it pays deposits from its own wallet, and it needs no deposit approval. To use approvals, the supplied `SAFETRUST_API_TOKEN` has to be an **agent session**, not the guest's ordinary login: SafeTrust reads `actor` from the verified token claims only (`webhook/src/middleware/auth.middleware.ts`) and a token without `actor: "agent"` is treated as a user session, which pays its own deposit and therefore never sees an approval prompt. Provisioning a session on a guest's account is not shipped yet (see `docs/architecture/agent-deposit-approvals.md`, "Delegated agent sessions are not provisioned yet"), so one is currently minted by an operator with the Firebase Admin SDK, e.g. `admin.auth().setCustomUserClaims(guestUid, { ...customClaims, actor: 'agent', wallet })`, with the wallet linked to that account, and the client then refreshes its ID token.

A **dedicated agent account does not delegate the guest's deposit** under the current owner-UID checks: creating a request requires the session uid to be the reservation's guest (`reservations.guest_id`, `createApprovalRequest`), and reading one requires the session uid to own it (`agent_approval_requests.user_id`, `getApprovalRequest`), so an agent on any other account gets `403 Not your reservation` when it asks and cannot read the request back. In practice the claim has to be set on the guest's own account, where refreshed guest sessions become agent sessions: the create call succeeds, but `approve`/`decline` refuse any agent session (`403 user_session_required`) and listing refuses one too, so the guest has to decide from a token without the claim. Guest delegation needs the ownership checks to accept a separate agent identity; until then treat the flow as a guardrail being exercised by one account, not as delegation to a third-party agent. A plain guest token keeps working for everything a user session does; it simply is not an agent session.

### Backend routes used

| Tool | Route (webhook) |
| :--- | :--- |
| `search_properties` | `GET /api/v1/properties/search?check_in&check_out&guests[&location&min_bedrooms&min_price&max_price&max_total_price&property_type&pet_friendly&page&limit]` |
| `check_availability` | `GET /api/v1/properties/:id/availability?check_in&check_out&guests` |
| `hold_dates` | `POST /api/v1/bookings/hold` (x402 0.01 USDC) |
| `release_hold` | `DELETE /api/v1/bookings/hold/:id` |
| `create_booking` | `POST /api/v1/bookings` (x402 0.10 USDC) |
| `fund_deposit` / `confirm_deposit` | `POST /api/v1/bookings/:id/submit` |
| `booking_status` | `GET /api/reservations/:id` |
| `reconcile_fee_reservation` | `GET /api/v1/payments/settlements/:proof_hash` |

Every response is validated with Zod against the route's contract. A missing or malformed required field fails the call (`ApiContractError`); nothing falls back to `0`, `true` or an empty string. Search needs dates and guests, and only supports the filters the backend has (`location`, `min_bedrooms`, `max_price` per night with at most two decimals). Each result carries `available` for the requested stay.

### 2. In-Code Spending Limits & x402 Payments
Paid endpoints (`hold_dates`, `create_booking`) are wrapped with `@x402/fetch` + `@x402/stellar` (`ExactStellarScheme`) and guarded by `SpendingLedger` **before** any payment payload is signed:

| Limit | Env Variable | Default (Testnet) | Behavior When Reached |
| :--- | :--- | :--- | :--- |
| Maximum fee per call | `AGENT_MAX_FEE_PER_CALL` | `0.10` USDC | Refused before paying |
| Session fee budget | `AGENT_FEE_BUDGET` | `0.50` USDC | Paid calls refused; free calls still work |
| Maximum deposit | `AGENT_MAX_DEPOSIT` | `50.00` USDC | Checked before paying against the server's quote, and against the `deposit` the booking returns; an over-limit booking is refused before signing |
| Stellar network | `STELLAR_NETWORK` | `testnet` | Rejects 402s or XDRs for any other network |

Every standard `PAYMENT-REQUIRED` challenge is checked in `onBeforePaymentCreation` against the configured network, `SAFETRUST_PLATFORM_WALLET` (`payTo`), USDC SEP-41 contract and amount before signing; the SDK `maxAmountPerPayment` spend cap is also set to `AGENT_MAX_FEE_PER_CALL` as a second barrier. The `PAYMENT-RESPONSE` transaction hash is saved in the ledger when the server sends it.

### 3. Human Confirmation & XDR Verification (`fund_deposit`)
`fund_deposit` **never** signs without human confirmation for that booking:
- **MCP Elicitation (preferred):** If the connected MCP client supports form elicitation, `fund_deposit` sends an `elicitation/create` prompt asking the human to confirm locking the exact USDC deposit into the escrow `contract_id`.
- **Two-Step Fallback (`prepare_deposit` / `confirm_deposit`):** If the MCP client does not support form elicitation, `fund_deposit` (or `prepare_deposit`) returns a `confirmation_id` and prompt text to show to the human. Because a caller-supplied `human_confirmed` boolean alone cannot be independently verified by the server, **two-step fallback signing is disabled by default**. To enable it safely, either supply a server-verifiable `verifyHumanApproval` hook or configure your MCP host to require explicit human approval before calling `confirm_deposit` / `fund_deposit` and then set `AGENT_ALLOW_HOST_FALLBACK_CONFIRMATION=true`.

Before signing, `verifyFundEscrowXdr` decodes the unsigned transaction XDR and verifies:
- Single `invokeHostFunction` (`hostFunctionTypeInvokeContract`) operation (no fee-bump or multi-op transactions)
- Transaction source/fee payer matches the user's wallet and Stellar network fee does not exceed `AGENT_MAX_TX_FEE_XLM`
- Target contract equals the `contract_id` returned by `create_booking`
- Invoked function name is `fund_escrow`
- Deposit amount equals the exact quoted USDC deposit (in 7-decimal stroops) with no conflicting arguments
- Asset contract matches the configured network's USDC contract (`SAFETRUST_USDC_CONTRACT` or network default)

### 4. Deposit Status
After the signed deposit is accepted, `fund_deposit` reports `submitted`. The reservation stays `escrow_created` until SafeTrust's on-chain poller confirms the deposit; call `booking_status` (`GET /api/reservations/:id`) to read when it becomes `funded`. A deposit already submitted is never signed twice. When a submission's outcome is uncertain (5xx or network error), the agent only treats it as done once SafeTrust reports the reservation funded, and does not sign a second deposit in the meantime.

### 5. Fee Reconciliation
When a paid x402 call ends ambiguously, the fee stays reserved in the session ledger. `reconcile_fee_reservation` asks SafeTrust for the settlement of that exact payment proof (`GET /api/v1/payments/settlements/:proof_hash`, where the hash is the hex SHA-256 of the `PAYMENT-SIGNATURE` header the agent sent). SafeTrust only returns the caller's own fees. `settled` commits the fee, `failed` releases it, and `pending` or not found keeps it reserved.

### 6. Secret Key Handling
- Provide the wallet's secret key via the `STELLAR_SECRET_KEY` environment variable (`testnet` is the default when `STELLAR_NETWORK` is unset).
- The secret key is kept strictly in memory for signing x402 authorizations and verified `fund_escrow` transactions. It is **never** logged to stdout/stderr or returned by any MCP tool.

---

## Configuration

| Variable | Description | Default |
| :--- | :--- | :--- |
| `STELLAR_SECRET_KEY` | Stellar secret key (`S...`) for the user's wallet | **Required** |
| `STELLAR_NETWORK` | `testnet` or `mainnet` | `testnet` |
| `STELLAR_RPC_URL` | Soroban RPC URL for x402 signing | Testnet SDK default; **required on mainnet** (agent refuses to start without it) |
| `AGENT_PAYMENT_PROTOCOL` | Payment protocol for paid endpoints: `x402` or `mpp` | `x402` |
| `SAFETRUST_API_URL` | Base URL of the SafeTrust backend API | `http://localhost:3000` |
| `SAFETRUST_API_TOKEN` | Firebase ID token of an existing SafeTrust account to book for, instead of signing in with the wallet; expires after about an hour | Wallet sign-in |
| `SAFETRUST_WALLET_DOMAIN` | Domain the sign-in challenge must name | Host name of `SAFETRUST_API_URL` |
| `SAFETRUST_PLATFORM_WALLET` | Expected SafeTrust `payTo` address for x402 fees | Testnet platform wallet |
| `AGENT_MAX_FEE_PER_CALL` | Max x402 fee per API call (USDC) | `0.10` |
| `AGENT_FEE_BUDGET` | Max cumulative x402 fees per session (USDC) | `0.50` |
| `AGENT_MAX_DEPOSIT` | Max escrow deposit amount (USDC) | `50.00` |
| `AGENT_MAX_TX_FEE_XLM` | Max Stellar transaction fee (XLM) allowed when signing a deposit XDR | `1.0` |
| `AGENT_ALLOW_HOST_FALLBACK_CONFIRMATION` | Set to `true` only after configuring host-enforced human approval for `confirm_deposit` / `fund_deposit` in clients without form elicitation | `false` |

---

## Testnet Funding

1. Generate or pick a Stellar testnet keypair (`G...` / `S...`).
2. Fund the account with testnet XLM using Stellar Friendbot:
   ```bash
   curl "https://friendbot.stellar.org?addr=<YOUR_PUBLIC_KEY>"
   ```
3. Obtain testnet USDC (contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`) from the Stellar Testnet faucet / SAC dispenser so your wallet can pay x402 fees and fund escrow deposits.

---

## Build & Test

Install and build the MPP client package first, then build and test the agent:

```bash
(cd webhook && npm ci --ignore-scripts)   # needed by the contract test

cd x402/mpp
npm install
npm run build

cd ../agent
npm install
npm run build
npm run type-check
npm test
npm run demo:mock        # offline mock transcript, no backend, no Stellar
```

`src/__tests__/contract.test.ts` runs the agent client against the real webhook Express app (`webhook/src/app.ts`) with only the database, Firebase token verification, the x402 facilitator and Stellar submission faked. A route, parameter or field that drifts on either side fails it.

---

## Setup with Claude Desktop / Claude Code

First build the MPP client and agent packages (`cd x402/mpp && npm install && npm run build && cd ../agent && npm install && npm run build`), then add the server to your MCP configuration.

If you already configured this agent before it moved, update the path in your
Claude configuration from `agent/dist/index.js` to `x402/agent/dist/index.js`.

### Claude Desktop (`claude_desktop_config.json`)
```json
{
  "mcpServers": {
    "safetrust-booking": {
      "command": "node",
      "args": ["/absolute/path/to/backend-SafeTrust/x402/agent/dist/index.js"],
      "env": {
        "STELLAR_SECRET_KEY": "S...",
        "STELLAR_NETWORK": "testnet",
        "SAFETRUST_API_URL": "http://localhost:3000",
        "AGENT_MAX_FEE_PER_CALL": "0.10",
        "AGENT_FEE_BUDGET": "0.50",
        "AGENT_MAX_DEPOSIT": "50.00"
      }
    }
  }
}
```

### Claude Code
```bash
claude mcp add safetrust-booking \
  -e STELLAR_SECRET_KEY=S... \
  -e STELLAR_NETWORK=testnet \
  -e SAFETRUST_API_URL=http://localhost:3000 \
  -- node /absolute/path/to/backend-SafeTrust/x402/agent/dist/index.js
```

## Available MCP Tools

- `search_properties` — Search SafeTrust properties for a stay; dates and guests are required, with optional location, bedroom, pet-friendly, nightly-price, total-stay-price, property-type, page, and limit filters (free session)
- `check_availability` — Check dates and get total + deposit quote (free session)
- `hold_dates` — Place a temporary hold on dates (paid via x402)
- `release_hold` — Release a date hold (free)
- `create_booking` — Create booking and deploy escrow contract (paid via x402)
- `fund_deposit` — Verify XDR, confirm with human, sign, and submit deposit (reports `submitted`)
- `booking_status` — Read the reservation status; `funded` once SafeTrust confirms the deposit on-chain
- `prepare_deposit` / `confirm_deposit` — Two-step confirmation fallback for clients without elicitation
- `spending_summary` — View session x402 fees spent, remaining budget, pending fee reservations, locked deposits, and deposits SafeTrust accepted as `pending_confirmation` but has not reported funded yet (`depositsPendingUsdc`; moved to locked when `booking_status` reports funded)
- `reconcile_fee_reservation` — Query SafeTrust for the settlement of a pending x402 fee by its payment proof hash after an ambiguous paid retry (commits if settled, releases if it failed, keeps pending otherwise)

---

## Live testnet scenario (#931)

`npm run demo:mock` is a mock. The live run is a separate command that talks to a real SafeTrust webhook and Stellar testnet, with no mocks:

```bash
cd x402/agent
npm run setup:testnet      # agent, host and platform wallets: XLM from Friendbot + USDC trustline
# fund the agent wallet with testnet USDC from https://faucet.circle.com (see the guide)
SAFETRUST_API_URL=https://your-webhook.example npm run scenario:testnet
```

The full guide, including wallet safety, the Circle faucet, the La Fortuna seed, expected costs and which backend issues the run still waits on, is in [docs/stellar/testnet-scenario.md](../docs/stellar/testnet-scenario.md).
