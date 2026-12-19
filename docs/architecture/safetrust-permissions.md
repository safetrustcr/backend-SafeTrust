# Safetrust permissions

Safetrust JWTs use the `guest`, `host`, and `admin` roles. Authenticated
`guest` and `host` requests are scoped by `X-Hasura-User-Id`; there is no
`anonymous`, `user`, `tenant`, or `landlord` role in this tenant's metadata.

## Guest

| Table                  | Select                                                                                                                                                                                                                                                                             | Insert                                                                                                | Update                                                                              |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `users`                | Own row: `id`, `email`, `first_name`, `last_name`, `phone_number`, `country_code`, `location`, `last_seen`                                                                                                                                                                         | —                                                                                                     | Own row only: `first_name`, `last_name`, `phone_number`, `country_code`, `location` |
| `apartments`           | Available, non-deleted listings: `id`, `name`, `description`, `price`, `warranty_deposit`, `address`, `coordinates`, `bedrooms`, `bathrooms`, `max_guests`, `floor_area`, `furnished`, `pet_friendly`, `category`, `is_available`, `available_from`, `available_until`, `owner_id` | —                                                                                                     | —                                                                                   |
| `apartment_images`     | `id`, `apartment_id`, `image_url`, `uploaded_at` for available, non-deleted apartments                                                                                                                                                                                             | —                                                                                                     | —                                                                                   |
| `user_wallets`         | Own `id`, `user_id`, `wallet_address`, `chain_type`, `is_primary`, `created_at`, `updated_at`                                                                                                                                                                                      | —                                                                                                     | —                                                                                   |
| `bid_requests`         | Own `id`, `apartment_id`, `bidder_id`, `current_status`, `proposed_price`, `desired_move_in`, `created_at`, `updated_at`                                                                                                                                                           | `apartment_id`, `proposed_price`, `desired_move_in`; `bidder_id` is forced to the authenticated guest | Own pending/viewed offer: `proposed_price`, `desired_move_in`                       |
| `bid_status_histories` | Own-offer `id`, `bid_request_id`, `status`, `notes`, `changed_by`, `created_at`                                                                                                                                                                                                    | —                                                                                                     | —                                                                                   |
| `reservations`         | Own `id`, `apartment_id`, `guest_id`, `escrow_id`, `check_in_date`, `check_out_date`, `total_amount`, `asset_code`, `status`, `created_at`, `updated_at`                                                                                                                           | —                                                                                                     | —                                                                                   |
| `roles`                | Role `id` and `name`                                                                                                                                                                                                                                                               | —                                                                                                     | —                                                                                   |
| `user_roles`           | Own role assignments: `user_id`, `role_id`, `created_at`                                                                                                                                                                                                                           | —                                                                                                     | —                                                                                   |
| `pricing_rules`        | Active `id`, `rule_name`, `rule_type`, `token`, `base_amount`, `percentage`, `min_amount`, `max_amount`, `priority`, `is_active`, `created_at`                                                                                                                                     | —                                                                                                     | —                                                                                   |
| `pricing_overrides`    | Active `id`, `override_name`, `base_rule_id`, `override_percentage`, `override_base_amount`, `effective_from`, `effective_until`, `priority`, `is_active`, `user_tier`, `created_at`                                                                                               | —                                                                                                     | —                                                                                   |

## Host

| Table                  | Select                                                                                                                                                                                                                                                                                                                                        | Insert                                                                                                                 | Update                                                                                            |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `users`                | Own row: `id`, `email`, `first_name`, `last_name`, `phone_number`, `country_code`, `location`, `last_seen`                                                                                                                                                                                                                                    | —                                                                                                                      | Own row only: `first_name`, `last_name`, `phone_number`, `country_code`, `location`               |
| `apartments`           | Own listings and available, non-deleted listings: `id`, `name`, `description`, `price`, `warranty_deposit`, `address`, `coordinates`, `bedrooms`, `bathrooms`, `max_guests`, `floor_area`, `furnished`, `pet_friendly`, `category`, `is_available`, `available_from`, `available_until`, `owner_id`, `created_at`, `updated_at`, `deleted_at` | Create a listing with `owner_id` forced to the authenticated host; all listing fields except `owner_id` and timestamps | Own non-deleted listing fields, including `deleted_at` for soft deletion; `owner_id` is immutable |
| `apartment_images`     | `id`, `apartment_id`, `image_url`, `uploaded_at` for own apartments and available listings                                                                                                                                                                                                                                                    | `apartment_id`, `image_url` for own apartments                                                                         | `image_url` for own apartments                                                                    |
| `user_wallets`         | Own `id`, `user_id`, `wallet_address`, `chain_type`, `is_primary`, `created_at`, `updated_at`                                                                                                                                                                                                                                                 | —                                                                                                                      | —                                                                                                 |
| `bid_requests`         | Offers for own apartments: `id`, `apartment_id`, `bidder_id`, `current_status`, `proposed_price`, `desired_move_in`, `created_at`, `updated_at`                                                                                                                                                                                               | —                                                                                                                      | `current_status` for offers on own apartments                                                     |
| `bid_status_histories` | History for offers on own apartments: `id`, `bid_request_id`, `status`, `notes`, `changed_by`, `created_at`                                                                                                                                                                                                                                   | —                                                                                                                      | —                                                                                                 |
| `reservations`         | Own-apartment `id`, `apartment_id`, `guest_id`, `escrow_id`, `check_in_date`, `check_out_date`, `total_amount`, `asset_code`, `status`, `created_at`, `updated_at`                                                                                                                                                                            | —                                                                                                                      | —                                                                                                 |
| `roles`                | Role `id` and `name`                                                                                                                                                                                                                                                                                                                          | —                                                                                                                      | —                                                                                                 |
| `user_roles`           | Own role assignments: `user_id`, `role_id`, `created_at`                                                                                                                                                                                                                                                                                      | —                                                                                                                      | —                                                                                                 |
| `pricing_rules`        | Active `id`, `rule_name`, `rule_type`, `token`, `base_amount`, `percentage`, `min_amount`, `max_amount`, `priority`, `is_active`, `created_at`                                                                                                                                                                                                | —                                                                                                                      | —                                                                                                 |
| `pricing_overrides`    | Active `id`, `override_name`, `base_rule_id`, `override_percentage`, `override_base_amount`, `effective_from`, `effective_until`, `priority`, `is_active`, `user_tier`, `created_at`                                                                                                                                                          | —                                                                                                                      | —                                                                                                 |

## Admin

| Table or action        | Select                                                                                                                                                            | Insert                                                                             | Update                                                               |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `users`                | All columns and rows                                                                                                                                              | —                                                                                  | —                                                                    |
| `apartments`           | All columns and rows                                                                                                                                              | —                                                                                  | —                                                                    |
| `bid_requests`         | All columns and rows                                                                                                                                              | `apartment_id`, `bidder_id`, `proposed_price`, `desired_move_in`, `current_status` | `current_status`                                                     |
| `bid_status_histories` | History for offers attached to apartments                                                                                                                         | Record offer status history                                                        | —                                                                    |
| `reservations`         | `id`, `apartment_id`, `guest_id`, `escrow_id`, `check_in_date`, `check_out_date`, `total_amount`, `asset_code`, `status`, `created_at`, `updated_at` for all rows | —                                                                                  | —                                                                    |
| `apartment_images`     | All columns for images attached to apartments with a non-empty owner                                                                                              | `apartment_id`, `image_url` for apartments with a non-empty owner                  | `image_url` for images attached to apartments with a non-empty owner |
| `roles`                | All columns and rows                                                                                                                                              | —                                                                                  | —                                                                    |
| `user_roles`           | `user_id`, `role_id`, `created_at` for all users                                                                                                                  | Assign roles                                                                       | —                                                                    |
| `pricing_rules`        | All columns and rows                                                                                                                                              | Create pricing rules                                                               | Update pricing rules                                                 |
| `pricing_overrides`    | All columns and rows                                                                                                                                              | Create overrides                                                                   | Update overrides                                                     |

The Safetrust tenant defines no Hasura actions; the frontend calls the webhook's
REST API directly. Admins can delete user-role assignments.

Stellar wallet creation and unlinking are handled by the verified wallet
challenge flow and IC-09 endpoints, not direct Hasura wallet writes. Apartment
deletion is a soft delete through `deleted_at`, preserving offer and reservation
foreign-key targets. Profile values are additionally constrained in PostgreSQL:
names are 1–100 trimmed characters, phone numbers 7–32 trimmed characters,
country codes match `+` followed by 1–4 digits, and locations are 1–255 trimmed
characters. These fields may be `NULL`.

## Apartment chat

`safetrust.conversations`, `safetrust.messages` and the `safetrust.chat_participants`
view are exposed as `safetrust_conversations`, `safetrust_messages` and
`safetrust_chat_participants`, with the same rules for `guest` and `host`:

| Object                        | Select                                                                                               | Insert                                                                                                                 | Update                                                        |
| ----------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `safetrust_conversations`     | The caller is the conversation's guest or host (limit 100)                                           | `guest` only, column `apartmentId`; `guestId` is preset to the caller, and the apartment must not be deleted           | `status` (`active`, `archived`, `blocked`), participants only |
| `safetrust_messages`          | Messages of the caller's conversations (limit 200)                                                   | `conversationId`, `body`; `senderId` is preset to the caller; the conversation must be `active` and include the caller | `readAt`, only by the recipient (not the sender)              |
| `safetrust_chat_participants` | `conversationId`, `userId`, `participantRole`, `firstName` of the caller's conversations (limit 200) | none                                                                                                                   | none                                                          |

The database enforces what Hasura permissions cannot express
(migration `1796200000000_apartment_chat`):

- `host_id` is set from the apartment's `owner_id` on insert, so a guest cannot
  choose the host; an apartment without an active owner is rejected.
- The apartment, host and guest of a conversation cannot change after insert.
- `last_message_at` is maintained by the `conversations_update_last_message`
  trigger, and `is_automated` / `event_type` are not writable by users.

`safetrust.users` stays self-only, so the `guest`, `host` and `sender`
relationships return `null` for the other participant; the chat shows names
from `safetrust_chat_participants`, which exposes the first name only, never
email or phone. `tests/karate/features/chat/apartment-chat.feature` covers these
rules.

## Agent payments

`safetrust.x402_settlements` is tracked and read-only for `guest` and `host`.
It records one row per x402 settlement attempt, so it holds the bookkeeping a
client must never see or change: `claim_token` (the ownership token of the
request currently settling the row), `idempotency_key`, `error`, `attempts` and
`metadata`.

| Role    | Select                                                                                                                                                                                                                | Insert                                                      | Update                                                      | Delete                                                      |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------- |
| `guest` | Settlements of the caller's own holds, through the `hold` relationship where `hold.user_id = X-Hasura-User-Id`: `id`, `purpose`, `amount_usdc`, `network`, `hold_id`, `status`, `tx_hash`, `created_at`, `updated_at` | none                                                        | none                                                        | none                                                        |
| `host`  | none                                                                                                                                                                                                                  | none                                                        | none                                                        | none                                                        |
| `admin` | All columns and rows, including the settlement bookkeeping columns                                                                                                                                                    | none declared; the built-in admin role bypasses permissions | none declared; the built-in admin role bypasses permissions | none declared; the built-in admin role bypasses permissions |

Writes happen only in the webhook settlement service; no `guest` or `host`
permission grants an insert, update or delete, so a client cannot claim a
settlement, mark one as settled or retry one on its own. `admin` is different:
Hasura's built-in `admin` role performs any operation on any table, and
`metadata/deploy-tenant.sh` treats it as the full-access role, so an
admin-secret request or an `admin`-role token can update `status`,
`claim_token` or `attempts` and write bypasses the permission blocks above
entirely. That is why the admin secret stays in the settlement service. The
role is not granted by this change, but it is not out of reach either:
`/sync-user` admits admin users, and `syncClaims` copies the caller's roles
into `x-hasura-allowed-roles` and writes the claims to Firebase
(`webhook/src/routes/auth/index.ts`, `webhook/src/services/claims.ts`), so a
client whose account already carries the `admin` assignment receives the
bypass described above. Restricting an operator to updating `status` only
would need a non-reserved role, the same bypass `escrow-claims-api.md` records
for `safetrust_escrow_claims`.

A settlement that is not attached to a hold (`hold_id IS NULL`, for example a
booking fee paid by a public visitor) is not visible to guests. Linking those
rows to a user through `x402_settlements.user_id` is the change described in
[#941](https://github.com/safetrustcr/backend-SafeTrust/issues/941); until that
column exists the guest filter goes through the hold.

`metadata/tenants/*/databases/tables` is checked by
`scripts/check-metadata-permissions.mjs` in CI: a table file missing from
`tables.yaml`, a write permission on a read-only table, a hidden column leaking
into a guest select, or a guest filter that is not exactly
`hold.user_id = X-Hasura-User-Id` fails the `Hasura Metadata Permissions` job
before the Docker stack starts. The script reads the metadata files directly
rather than through a YAML library, so it reports column lists and filters it
cannot parse as failures instead of treating them as empty.

The agent approval and spending-limit tables (`agent_approval_requests`,
`agent_spending_limits`) are not tracked yet because their migrations land with
[#943](https://github.com/safetrustcr/backend-SafeTrust/issues/943) and
[#944](https://github.com/safetrustcr/backend-SafeTrust/issues/944). They are
added to the same rules in `scripts/check-metadata-permissions.mjs` (guest
select only, no `claim_token`, no writes) in the follow-up that tracks them.
