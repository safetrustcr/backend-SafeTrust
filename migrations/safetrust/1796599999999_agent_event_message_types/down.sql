-- Restore the original automated message event types.
-- Agent messages may already exist; map them to the closest legacy type before
-- restoring the narrower constraint so the rollback never fails or deletes
-- conversation history.
UPDATE safetrust.messages
   SET event_type = CASE event_type
     WHEN 'agent_hold_placed'      THEN 'booking_inquiry'
     WHEN 'agent_booking_created'  THEN 'booking_confirmed'
     WHEN 'agent_deposit_approved' THEN 'escrow_funded'
     WHEN 'agent_deposit_declined' THEN 'booking_inquiry'
     ELSE event_type
   END
 WHERE event_type IN (
   'agent_hold_placed',
   'agent_booking_created',
   'agent_deposit_approved',
   'agent_deposit_declined'
 );

ALTER TABLE safetrust.messages
  DROP CONSTRAINT IF EXISTS event_type_requires_automated;

ALTER TABLE safetrust.messages
  ADD CONSTRAINT event_type_requires_automated
  CHECK (
    (is_automated = false AND event_type IS NULL) OR
    (is_automated = true AND event_type IS NOT NULL AND event_type IN (
      'booking_inquiry',
      'booking_confirmed',
      'escrow_funded',
      'milestone_approved',
      'funds_released',
      'dispute_opened',
      'dispute_resolved',
      'check_in_reminder',
      'checkout_reminder'
    ))
  );

COMMENT ON COLUMN safetrust.messages.event_type IS
  'Escrow lifecycle event that triggered this message. NULL for manual messages.';
