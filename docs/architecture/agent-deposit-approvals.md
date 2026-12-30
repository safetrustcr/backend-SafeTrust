# Agent deposit approvals (issue #943)

An agent may pay its own x402 fees, but a deposit is the guest's money. This
document describes how the backend makes the agent ask before it moves any of
it, and what that protection does *not* cover.

## The flow

1. The agent calls `request_deposit_approval` (`booking_id` only). It hits
   `POST /api/v1/agent/approvals` from an **agent session**.
   The amounts (`deposit`, `remaining`, `total` as `NUMERIC(20, 7)`, asset
   `USDC`) are snapshotted from the reservation: `deposit` is the amount already
   booked into the reservation's escrow (`trustless_work_escrows.amount`), not
   `apartments.warranty_deposit`, which the host can edit after booking. A
   reservation whose deposit was never booked is refused with `409
   deposit_not_booked` rather than asked to approve a number nothing backs. The
   body cannot carry amounts, so a confused or compromised agent cannot ask the
   guest to approve less than is charged. Amount arithmetic stays in integer
   `10^-7` units, so the number the guest approves is the number the contract
   settles.
2. The guest sees the request on the website (`GET /api/v1/agent/approvals`
   lists their live requests) and answers it with
   `POST /api/v1/agent/approvals/:id/approve` or `.../decline` from a **user
   session**. An agent session is refused with `403`, even when it presents a
   token for the same guest: an agent that answers its own request has not asked
   anyone.
3. The agent polls `get_deposit_approval` (`GET /api/v1/agent/approvals/:id`)
   and submits with `POST /api/v1/bookings/:id/submit` only when the request is
   `approved`. Reads are scoped to the guest who owns the request for both
   actors: an agent session presenting another guest's approval id gets `403`,
   the same answer the list endpoint gives by filtering on `user_id`.
4. `/submit` from an agent session claims the approval with a single
   conditional `UPDATE ... WHERE status = 'approved' AND expires_at > NOW()`
   that flips it to `used`, so an approval funds at most one deposit. Without a
   live approval the response is `403` whose `code` is `approval_required`
   (`error` carries the human-readable message, as `middleware/error-handler.ts`
   puts the discriminator in `code`), with `approval_id` and `approval_status`
   naming the request the agent should be waiting on. A user session pays its own
   deposit and is unchanged. A funded request whose claim is still inside its
   window is `409 approval_in_flight`: there is no room for a second live row
   until that claim settles.
5. A submission that never reached the network (`xdr_issued`) or terminally
   failed on-ledger (`dead_letter`) puts the claim back to `approved` while it is
   still inside its window, so a network blip does not cost the guest a second
   approval. `pending_confirmation` and `ledger_confirmed` keep the claim: the
   first is in flight and the second is queued for retry, and releasing either
   would let a second `/submit` fund the deposit twice from one approval.

Requests expire 15 minutes after creation. Expiry is enforced when the row is
read (`pending`/`approved` past `expires_at` is reported as `expired`) and swept
by the hold-expiry job, so a lapsed approval cannot fund a deposit even if
nobody polls it. Declined, expired and used rows are history: the partial unique
index `agent_approval_requests_one_live_per_reservation` only covers `pending`
and `approved`, so the agent may ask again after a decline.

`approval_url` is returned with a request only when `SAFETRUST_APP_URL` is set;
the link is `{SAFETRUST_APP_URL}/approvals/{id}`. Unset means the tools tell the
agent to point the guest at the SafeTrust website without inventing a URL.

## The limitation this does not fix

**This protects the SafeTrust flow, not Stellar transactions directly.** It
proves that the deposit submission the backend accepts was approved by the
guest. It cannot stop an agent that holds the guest's signing key: such an agent
could sign and submit a deposit transaction to the escrow contract itself,
without going through `/submit` at all.

Meaningful protection requires the agent to be unable to sign the deposit on its
own, for example by keeping the guest's key on the guest's device and signing
the deposit there, or by having the escrow contract accept only a signature the
agent cannot produce. Until then, this feature is a guardrail on the SafeTrust
API surface, not a cryptographic guarantee.

## Agents on their own account

An agent that signs in with only its wallet (#923) is an agent session on its
own account, `agent_<sha256(wallet)>`. It needs no approval to submit a deposit:
the guest on the reservation is the agent, the deposit comes from its own
wallet, and there is no other user who could answer. Asking for one is refused
with `409 approval_not_required`. The agent spending limits still apply.

The exemption needs the session uid to be the hash of the wallet in the same
verified token (`isAgentOwnAccount`), so it cannot be used on a person's account.

## Delegated agent sessions are not provisioned yet

The backend classifies a caller as an agent only from the verified Firebase claim
`actor: "agent"` (`middleware/auth.middleware.ts`), never from a header or body
field, and approvals are always bound to the guest on the reservation
(`agent_approval_requests.user_id = reservations.guest_id`). Wallet sign-in
mints that claim only for the agent's own account. What is missing is a way to
mint a session that acts on a *guest's* account: today that can only be produced
by an operator setting the claim by hand, with an active `agent_wallet_links`
row for the wallet. That leaves a real limitation
this PR does not close:

- an agent holding the guest's plain Firebase ID token is classified as `user`,
  which is indistinguishable from the guest using the website, and a user session
  submits its own deposit without an approval;
- a per-user claim cannot fix it: set on the guest account it also reclassifies
  refreshed guest sessions as agents, and a separate agent account moves the
  approval to that account's uid instead of the reservation guest.

Closing it needs server-issued agent sessions (a delegated credential minted for
a specific guest and agent wallet, revocable, with the guest session kept
distinct) and a guest-binding check on every delegated action. That is an auth
change with its own threat model, so it is tracked separately rather than
approximated here. Until it lands, `submit.handler.ts` keeps forwarding only the
verified classification and this document is the honest statement of the gap.
