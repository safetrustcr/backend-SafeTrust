# SafeTrust schema normalization (issue #790)

Migration `1793400000000_normalize_duplicated_facts` gives each fact one home.

| Before | After |
| --- | --- |
| `users.role` and `user_roles` | `user_roles` only (a user can hold several roles). Existing `users.role` values are copied into `user_roles` before the column is dropped. |
| `apartments.capacity` and `apartments.max_guests` | `max_guests` only (larger of the two is kept). |
| `pricing_overrides.user_id_list` (text[]) | `pricing_override_users (override_id, user_id)`. Ids not present in `users` are dropped, duplicates collapse. |
| `bid_requests.tenant_id` (held the bidder's user id) | `bid_requests.bidder_id`. One active bid per bidder is still enforced. |

`users.id` and `users.firebase_uid` are intentionally untouched. Seeds and handlers that insert users must not set `role`.
The down migration restores the columns; a restored `users.role` holds only the highest role.

## Integrity pass (`1796300000000_safetrust_integrity`)

| Before | After |
| --- | --- |
| `escrow_pending_approvals`, with an event trigger calling a webhook route that does not exist | Dropped; nothing read or wrote it. |
| `trustless_work_escrows.booking_id`, `room_id`, `hotel_id`, `check_in_date`, `check_out_date`, `booking_created_at`, `booking_metadata` | Dropped. Booking facts live in `reservations`, linked by `reservations.escrow_id`. |
| Six identical `updated_at` functions, five of them in `public`; eight tables whose `updated_at` never changed | One `safetrust.set_updated_at()` trigger on every table with the column. |
| `check_active_bids` and `record_bid_status_change` in `public`, executable by anyone | In `safetrust`, with a pinned `search_path` and no `PUBLIC` execute. `verify-function-hardening.sql` now fails on any application function left in `public`. |
| `public.get_approximate_coordinates` | Dropped; never called. |
| Nullable `apartments.owner_id`, `bid_requests.apartment_id`/`bidder_id`, `bid_status_histories.bid_request_id` | `NOT NULL`. |
| `escrow_verification_events.escrow_id`/`reservation_id` with no foreign key | Foreign keys, `ON DELETE SET NULL` so the audit row survives. Added `NOT VALID` and validated by `1796300000001_validate_escrow_verification_events_fkeys`, so the scan of existing rows does not run under the first migration's locks. |
| Seven indexes duplicating a unique constraint | Dropped. |

The migration stops without changing anything if a step would lose data:
rows in `escrow_pending_approvals`, values in the dropped escrow columns, or
missing owners or bid links. It locks the two tables it drops data from before
checking them, so no row can be written between the check and the drop. The
validation migration stops the same way on verification events pointing at
missing rows.

Hasura relationships now cover these foreign keys too: `apartments.owner`,
`images`, `reservations`, `bid_requests`; `users.apartments`, `wallets`,
`user_roles`; `user_roles.user`, `role`; `reservations.booking_hold`;
`trustless_work_escrows.apartment`, `claims`; `booking_holds.apartment`,
`user`; `pricing_rules.overrides`; `pricing_overrides.override_users`. The
`bid_requests` relationship to the bidder keeps its old name, `tenant`,
because the dApp's API queries it.
