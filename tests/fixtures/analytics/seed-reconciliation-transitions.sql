-- seed-reconciliation-transitions.sql
-- Transitions applied by reconciliation, one processed row per change, plus a
-- legacy duplicate delivery from the webhook era (processed = false).
-- Tests that each escrow metric counts its transition once, on the UTC day it
-- was applied, and that unprocessed rows are not counted.

DELETE FROM safetrust.trustless_work_webhook_events WHERE contract_id LIKE 'test-ana-%';
DELETE FROM safetrust.trustless_work_escrows WHERE contract_id LIKE 'test-ana-%';

INSERT INTO safetrust.trustless_work_webhook_events (
  contract_id, event_type, event_identity, payload, processed, processed_at, created_at, tenant_id
) VALUES
  -- 2026-10-12: both escrows funded
  ('test-ana-rec-001', 'escrow.funded',    'test-ana-rec-001-funded',   '{"contractId": "test-ana-rec-001", "status": "funded", "ledgerSeq": "1001", "source": "reconciliation"}',    true,  '2026-10-12 10:00:00+00', '2026-10-12 10:00:00+00', 'safetrust'),
  ('test-ana-rec-002', 'escrow.funded',    'test-ana-rec-002-funded',   '{"contractId": "test-ana-rec-002", "status": "funded", "ledgerSeq": "1002", "source": "reconciliation"}',    true,  '2026-10-12 11:00:00+00', '2026-10-12 11:00:00+00', 'safetrust'),
  -- 2026-10-12: legacy duplicate delivery of rec-001 funding, never processed
  ('test-ana-rec-001', 'escrow.funded',    'test-ana-rec-001-dup',      '{"contract_id": "test-ana-rec-001", "delivery": 2}',                                                           false, NULL,                     '2026-10-12 10:05:00+00', 'safetrust'),
  -- 2026-10-13: rec-002 disputed
  ('test-ana-rec-002', 'dispute.raised',   'test-ana-rec-002-disputed', '{"contractId": "test-ana-rec-002", "status": "disputed", "ledgerSeq": "1003", "source": "reconciliation"}',  true,  '2026-10-13 08:00:00+00', '2026-10-13 08:00:00+00', 'safetrust'),
  -- 2026-10-14: rec-001 released, rec-002 resolved
  ('test-ana-rec-001', 'funds.released',   'test-ana-rec-001-released', '{"contractId": "test-ana-rec-001", "status": "completed", "ledgerSeq": "1004", "source": "reconciliation"}', true,  '2026-10-14 09:00:00+00', '2026-10-14 09:00:00+00', 'safetrust'),
  ('test-ana-rec-002', 'dispute.resolved', 'test-ana-rec-002-resolved', '{"contractId": "test-ana-rec-002", "status": "resolved", "ledgerSeq": "1005", "source": "reconciliation"}',  true,  '2026-10-14 12:00:00+00', '2026-10-14 12:00:00+00', 'safetrust');

INSERT INTO safetrust.trustless_work_escrows (
  contract_id, marker, approver, releaser, escrow_type, status, amount, balance, asset_code, tenant_id, created_at
) VALUES
  ('test-ana-rec-001', 'GDQERENWDDSQZS7R7WQZKGESDRXL525W65XHIVZO4QPQCHRILIUQ2J7Z', 'GAPPROVER111WALLETADDRESS111111111111111111111111111111111', 'GRELEASER111WALLETADDRESS111111111111111111111111111111111', 'single_release', 'completed', 350.00, 0.00, 'USDC', 'safetrust', '2026-10-12 09:00:00+00'),
  ('test-ana-rec-002', 'GDQERENWDDSQZS7R7WQZKGESDRXL525W65XHIVZO4QPQCHRILIUQ2J7Z', 'GAPPROVER111WALLETADDRESS111111111111111111111111111111111', 'GRELEASER111WALLETADDRESS111111111111111111111111111111111', 'single_release', 'resolved',  200.00, 0.00, 'USDC', 'safetrust', '2026-10-12 09:30:00+00');
