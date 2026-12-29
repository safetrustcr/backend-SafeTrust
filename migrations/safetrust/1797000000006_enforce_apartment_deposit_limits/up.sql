-- Hosts choose their own deposit and can write it through Hasura as well as the
-- webhook, so the limits are enforced here. Keep them in step with
-- webhook/src/lib/deposit.ts.
--
-- A trigger is used instead of a CHECK constraint so that existing listings
-- outside the limits can still be edited until their deposit is changed.
CREATE FUNCTION safetrust.enforce_apartment_deposit_limits()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = safetrust, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.warranty_deposit IS NOT DISTINCT FROM OLD.warranty_deposit THEN
    RETURN NEW;
  END IF;

  IF NEW.warranty_deposit NOT BETWEEN 10 AND 5000 THEN
    RAISE EXCEPTION 'warranty_deposit must be between 10 and 5000 USDC'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER enforce_apartment_deposit_limits
  BEFORE INSERT OR UPDATE OF warranty_deposit ON safetrust.apartments
  FOR EACH ROW EXECUTE FUNCTION safetrust.enforce_apartment_deposit_limits();

COMMENT ON COLUMN safetrust.apartments.warranty_deposit
  IS 'Refundable security deposit in USDC, set by the host. Flat amount per stay, not per night.';
