-- 1797000000006 created this trigger function without revoking the default
-- grant to PUBLIC, which verify-function-hardening.sql forbids. Triggers run
-- without EXECUTE on their function, so the deposit limits still apply.
REVOKE EXECUTE ON FUNCTION safetrust.enforce_apartment_deposit_limits() FROM PUBLIC;
