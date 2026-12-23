# Agent deposit approvals (issue #943)

An agent may pay its own x402 fees, but a deposit is the guest's money. This
document describes how the backend makes the agent ask before it moves any of
it, and what that protection does *not* cover.

## The flow

1. The agent calls `request_deposit_approval` (`booking_id` only). It hits
   `POST /api/v1/agent/approvals` from an **agent session**.
   The amounts (`deposit`, `remaining`, `total` as `NUMERIC(20, 7)`, asset
   `USDC`) are snapshotted from the reservation and the apartment's warranty
   deposit. The body cannot carry amounts, so a confused or compromised agent
   cannot ask the guest to approve less than is charged.
2. The guest sees the request on the website (`GET /api/v1/agent/approvals`
   lists their live requests) and answers it with
   `POST /api/v1/agent/approvals/:id/approve` or `.../decline` from a **user
   session**. An agent session is refused with `403`, even when it presents a
   token for the same guest: an agent that answers its own request has not asked
   anyone.
3. The agent polls `get_deposit_approval` (`GET /api/v1/agent/approvals/:id`)
   and submits with `POST /api/v1/bookings/:id/submit` only when the request is
   `approved`.
4. `/submit` from an agent session claims the approval with a single
   conditional `UPDATE ... WHERE status = 'approved' AND expires_at > NOW()`
   that flips it to `used`, so an approval funds at most one deposit. Without a
   live approval the response is `403` with `error: "approval_required"` and the
   `approval_id` the agent should be waiting on. A user session pays its own
   deposit and is unchanged.
5. A submission that never landed puts the claim back to `approved` (while it is
   still inside its window), so a network blip does not cost the guest a second
   approval.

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
