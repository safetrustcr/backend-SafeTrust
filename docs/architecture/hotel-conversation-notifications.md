# Hotel Conversation Notifications

When a `hotel_industry` escrow is funded or its funds are released, the
reconciliation poller posts an automated message into the reservation's
host–guest conversation. This document describes how that message is delivered
and the guarantees it does and does not give.

## Delivery path

```mermaid
graph LR
  A["reconciliation transition<br/>escrow transaction COMMIT"] --> B["notifyHotelEscrowConversation<br/>3 s time budget, never throws"]
  B --> C["resolveHotelEscrowParties<br/>reservation, host, guest"]
  C --> D["sendHotelConversationMessage<br/>one DB transaction"]
  D --> E["upsert conversation<br/>ON CONFLICT unique_hotel_conversation"]
  E --> F["insert message"]
  B -. "failure or timeout: logged only" .-> G["polling summary unchanged<br/>escrow state already committed"]
```

| File | Responsibility |
|---|---|
| `webhook/src/services/hotel-conversation-notify.ts` | Resolves the parties for a contract and enforces the time budget |
| `webhook/src/services/hotel-conversation.service.ts` | Shared, in-process conversation write; reuse it from any future internal caller |
| `webhook/src/repositories/hotel-conversation.repository.ts` | Idempotent conversation upsert and message insert |

Reconciliation calls the notifier only after the escrow transaction has
committed and does not await it. A failure or timeout is logged and the
polling summary is unaffected, so reconciliation never depends on messaging.
The tests in `webhook/tests/reconciliation/transitions.test.ts` cover this.

## Database access

The webhook connects to the `hotel_industry` database as the `webhook` role.
Migration `1796300000000_fix_hotel_access` grants that role only what this path
needs: read `escrow_transactions` and `escrow_transaction_users`, and read and
write `conversations` and `messages`. `tests/db/assert-webhook-role.sh` checks
that it cannot read hotel users or change reservations.

## Time budget

`NOTIFICATION_TIMEOUT_MS` (3 seconds) caps how long the notifier waits for the
message write. Reconciliation does not await that wait, so the budget limits
only the background delivery. It does not cancel the write, whose transaction
commits or rolls back on its own, so a slow write can still land later.

## Idempotent conversation creation

Conversations are unique on `(reservation_id, host_id, guest_id)`
(`unique_hotel_conversation`). The repository relies on that constraint with
`INSERT … ON CONFLICT ON CONSTRAINT unique_hotel_conversation DO UPDATE …
RETURNING id`, not a find-then-create in application code:

- Parallel deliveries for the same reservation get the same conversation id.
  The second transaction waits for the first and takes the conflict path.
- `DO UPDATE` is used instead of `DO NOTHING` because `RETURNING` then yields
  the id on the conflict path too. The update only fills a missing
  `escrow_transaction_id` and never changes existing values.
- The insert sets `host_id` and `guest_id`, which are `NOT NULL`. The previous
  Hasura mutation omitted them, so creating a conversation always failed.

The conversation upsert and the message insert run in one transaction, so a
message is never written without its conversation.

## Delivery guarantee and when to strengthen it

Delivery is best effort: a message lost to a failure or timeout is not
retried. If reliable delivery becomes a requirement, the minimal addition is a
small durable notification record written in the same transaction as the
escrow transition, which a retrying worker sends and marks as delivered. This
is an outbox table, not a message broker.
