DROP TRIGGER IF EXISTS enforce_apartment_deposit_limits ON safetrust.apartments;
DROP FUNCTION IF EXISTS safetrust.enforce_apartment_deposit_limits();
COMMENT ON COLUMN safetrust.apartments.warranty_deposit IS NULL;
