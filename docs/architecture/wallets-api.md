# Wallet Registry API Architecture

This document describes the API endpoints, state transitions, security guarantees, and error specifications for managing user Stellar wallets in SafeTrust.

---

## 1. Overview

Users authenticate with SafeTrust via email, Google, or direct Stellar wallet signature. Verified wallets associated with a user are persisted in `safetrust.user_wallets`.

The wallet registry API allows authenticated users to:
1. Issue a cryptographic challenge (`POST /api/auth/wallet/challenge`).
2. Verify Ed25519 signature to prove ownership and register the wallet (`POST /api/auth/wallet/verify`).
3. List all verified wallets belonging to their account (`GET /api/auth/wallets`).
4. Unlink a wallet from their account (`DELETE /api/auth/wallets/:address`).
5. Designate a wallet as primary (`POST /api/auth/wallets/:address/primary`).

---

## 2. Endpoints

### 2.1 Issue Challenge
- **Endpoint**: `POST /api/auth/wallet/challenge`
- **Auth**: Required (`authMiddleware` via `/api` boundary)
- **Request Body**:
  ```json
  {
    "wallet_address": "GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57"
  }
  ```
- **Success (200 OK)**:
  ```json
  {
    "challengeId": "uuid-v4",
    "challenge": "{\"purpose\":\"SafeTrust wallet ownership verification\",...}",
    "expiresAt": "2026-10-22T12:00:00.000Z"
  }
  ```
- **Error Codes**:
  - `400 INVALID_STELLAR_ACCOUNT`: Malformed Stellar public key.
  - `400 UNSUPPORTED_STELLAR_ACCOUNT_TYPE`: Multi-signer or contract accounts are rejected.
  - `503 Service unavailable`: `error` is `"Service unavailable"`, with machine-readable `code` set to `wallet_challenge_not_configured`, `wallet_signature_verifier_unavailable`, or `stellar_account_lookup_failed`.

---

### 2.2 Verify Challenge and Link Wallet
- **Endpoint**: `POST /api/auth/wallet/verify`
- **Auth**: Required
- **Request Body**:
  ```json
  {
    "challengeId": "uuid-v4",
    "signature": "<128-hex Ed25519 signature>",
    "is_primary": false
  }
  ```
- **Success (200 OK)**:
  ```json
  {
    "success": true,
    "wallet_address": "GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57"
  }
  ```
- **Error Codes**:
  - `400 INVALID_WALLET_CHALLENGE_REQUEST`
  - `401 INVALID_WALLET_SIGNATURE` / `WALLET_CHALLENGE_EXPIRED` / `WALLET_CHALLENGE_USER_MISMATCH`
  - `409 WALLET_ALREADY_REGISTERED` / `WALLET_CHALLENGE_ALREADY_USED_OR_UNKNOWN`

---

### 2.3 List Wallets
- **Endpoint**: `GET /api/auth/wallets`
- **Auth**: Required
- **Success (200 OK)**:
  ```json
  {
    "wallets": [
      {
        "address": "GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57",
        "chain": "STELLAR",
        "isPrimary": true,
        "createdAt": "2026-10-20T10:00:00.000Z"
      }
    ],
    "signInWallet": "GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57"
  }
  ```
- **Ordering**: Primary wallet first (`is_primary DESC`), then creation order (`created_at ASC`).
- **Sign-in Wallet Detection**:
  For wallet-authenticated accounts, the Firebase UID is `stellar_<sha256(address)>` for people and `agent_<sha256(address)>` for agents ([section 4](#4-wallet-sign-in-for-agents)). The endpoint matches the caller's UID hash against the wallets and returns the matching address as `signInWallet`, or `null` for email/Google sign-in.

---

### 2.4 Unlink Wallet
- **Endpoint**: `DELETE /api/auth/wallets/:address`
- **Auth**: Required
- **Success (204 No Content)**
- **Rules & Behavior**:
  1. **Address Validation**: Must match `/^[GC][A-Z2-7]{55}$/`; returns `400 INVALID_WALLET_ADDRESS` if invalid.
  2. **Sign-In Method Guard**: If the target address is the user's sign-in wallet (`stellar_<sha256(address)>` or `agent_<sha256(address)>` equals `uid`), unlinking is rejected with `409 WALLET_IS_SIGN_IN_METHOD` to prevent account lockout.
  3. **Isolation & Ownership**: Deletes only where `user_id = $1 AND wallet_address = $2`. If no row was deleted, returns `404 WALLET_NOT_FOUND`.
  4. **Primary Promotion**: When the unlinked wallet was marked `is_primary`, the oldest remaining wallet is atomically promoted to primary within the same database transaction:
     ```sql
     UPDATE safetrust.user_wallets SET is_primary = true, updated_at = NOW()
     WHERE id = (SELECT id FROM safetrust.user_wallets WHERE user_id = $1 ORDER BY created_at ASC LIMIT 1);
     ```

---

### 2.5 Set Primary Wallet
- **Endpoint**: `POST /api/auth/wallets/:address/primary`
- **Auth**: Required
- **Success (200 OK)**: Returns updated `ListWalletsResponse`.
- **Rules & Behavior**:
  1. Validates address format (`400 INVALID_WALLET_ADDRESS`).
  2. Queries row `FOR UPDATE` scoped to `user_id = $1 AND wallet_address = $2`. If not found, returns `404 WALLET_NOT_FOUND`.
  3. If already primary, the operation is idempotent and returns `200` with the current state.
  4. If not primary, demotes any existing primary (`UPDATE ... SET is_primary = false WHERE user_id = $1 AND is_primary = true`) and promotes the targeted wallet (`UPDATE ... SET is_primary = true WHERE user_id = $1 AND wallet_address = $2`) within an atomic transaction.
  5. Enforced at the database level by unique partial index `safetrust.user_wallets_one_primary`.

---

## 3. Database Constraints

```sql
CREATE UNIQUE INDEX IF NOT EXISTS user_wallets_one_primary
  ON safetrust.user_wallets(user_id)
  WHERE is_primary;
```

---

## 4. Wallet sign-in for agents

An agent that holds only a Stellar key can open its own SafeTrust session. Both endpoints are public and are mounted before the `/api` authentication boundary. They share a limit of 10 requests per IP every 15 minutes (`WALLET_SESSION_RATE_LIMIT_MAX`); one sign-in uses two.

1. `POST /api/auth/wallet-session/challenge` with `{ "wallet_address": "G..." }` returns `{ challengeId, challenge, expiresAt }`.
2. The agent signs the exact `challenge` text with its Ed25519 key.
3. `POST /api/auth/wallet-session/verify` with `{ "challengeId": "...", "signature": "<128 hex>" }` returns `{ customToken, firebaseApiKey, uid, wallet_address }`.
4. The agent exchanges `customToken` at Firebase's `accounts:signInWithCustomToken` for an ID token and a refresh token, and renews the ID token before its one hour is over.

`firebaseApiKey` is the project's web API key (`FIREBASE_WEB_API_KEY`). It identifies the project and is not a secret. If the key is restricted in Google Cloud, it must allow the Identity Toolkit and Token Service APIs and must not require a browser referrer.

### Rules

- **Single use, five minutes.** A challenge is deleted when it is redeemed, in the same transaction that creates the account.
- **Bound to its context.** The signed text names the wallet, tenant, domain (`WALLET_CHALLENGE_DOMAIN`) and network. Its purpose is `SafeTrust agent sign-in`, so a wallet-linking or agent-link signature is not accepted here, or the reverse.
- **Single-signer accounts only.** The account must exist on the network (be funded) and be controlled by its own key alone.
- **Marked as an agent.** The ID token carries the claims `actor: "agent"` and `wallet`, so `req.context.actor` is `agent` and `req.context.agentWallet` is the wallet. Holds and bookings are recorded with `created_via = 'agent'`, and the agent spending limits apply (the platform defaults, because an agent session cannot change them).
- **Guest only.** The account is `agent_<sha256(address)>` and gets the `guest` role. If it ever has any other set of roles, sign-in is refused.
- **Never a person's account.** Sign-in is refused with `409 WALLET_BELONGS_TO_ACCOUNT` when the wallet is registered to another account, is an active agent wallet of one, or is a person's own website sign-in. Opening that account would give anyone holding the wallet key access to all of it.

### Errors

| Status | `code` |
| --- | --- |
| `400` | `validation_failed` (in `error`), `invalid_stellar_account`, `unsupported_stellar_account_type` |
| `401` | `invalid_wallet_signature`, `wallet_challenge_expired`, `wallet_challenge_context_mismatch` |
| `403` | `wallet_session_role_not_allowed` |
| `409` | `wallet_challenge_already_used_or_unknown`, `wallet_belongs_to_account` |
| `429` | Rate limit |
| `503` | `wallet_session_not_configured`, `wallet_challenge_not_configured`, `stellar_account_lookup_failed` |
