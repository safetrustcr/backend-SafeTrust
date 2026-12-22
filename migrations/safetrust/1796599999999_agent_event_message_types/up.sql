-- Extend automated message event types with agent booking events.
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
      'checkout_reminder',
      'agent_hold_placed',
      'agent_booking_created',
      'agent_deposit_approved',
      'agent_deposit_declined'
    ))
  );

COMMENT ON COLUMN safetrust.messages.event_type IS
  'Automated event that triggered this message. NULL for manual messages.';
