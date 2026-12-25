-- Reverses 1796700000000_mpp_session_channels.
-- Payments reference channels, so they are dropped first.
DROP TABLE IF EXISTS safetrust.mpp_session_payments;
DROP TABLE IF EXISTS safetrust.mpp_session_channels;
DROP TABLE IF EXISTS safetrust.mpp_session_store;
