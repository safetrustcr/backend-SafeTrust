-- Restores the objects 1796300000000_safetrust_integrity removed. Data in the
-- dropped table and columns is not restored: the up migration refused to run
-- while there was any.

CREATE INDEX IF NOT EXISTS idx_webhook_events_tenant ON safetrust.trustless_work_webhook_events (tenant_id);
CREATE INDEX IF NOT EXISTS idx_conversations_apartment ON safetrust.conversations (apartment_id);
CREATE INDEX IF NOT EXISTS idx_milestones_escrow_id ON safetrust.escrow_milestones (escrow_id);
CREATE INDEX IF NOT EXISTS idx_user_roles_user_id ON safetrust.user_roles (user_id);
CREATE INDEX IF NOT EXISTS idx_reservations_escrow_id ON safetrust.reservations (escrow_id);
CREATE INDEX IF NOT EXISTS idx_roles_name ON safetrust.roles (name);
CREATE INDEX IF NOT EXISTS idx_users_email ON safetrust.users (email);

ALTER TABLE safetrust.escrow_verification_events
    DROP CONSTRAINT IF EXISTS escrow_verification_events_reservation_id_fkey,
    DROP CONSTRAINT IF EXISTS escrow_verification_events_escrow_id_fkey;

ALTER TABLE safetrust.bid_status_histories ALTER COLUMN bid_request_id DROP NOT NULL;
ALTER TABLE safetrust.bid_requests
    ALTER COLUMN apartment_id DROP NOT NULL,
    ALTER COLUMN bidder_id DROP NOT NULL;
ALTER TABLE safetrust.apartments ALTER COLUMN owner_id DROP NOT NULL;

ALTER FUNCTION safetrust.record_bid_status_change() RESET search_path;
ALTER FUNCTION safetrust.record_bid_status_change() SET SCHEMA public;
ALTER FUNCTION safetrust.check_active_bids() RESET search_path;
ALTER FUNCTION safetrust.check_active_bids() SET SCHEMA public;

DO $$
DECLARE
    t text;
BEGIN
    FOR t IN
        SELECT c.relname FROM pg_trigger tg JOIN pg_class c ON c.oid = tg.tgrelid
        WHERE tg.tgname = 'set_updated_at' AND c.relnamespace = 'safetrust'::regnamespace
    LOOP
        EXECUTE format('DROP TRIGGER set_updated_at ON safetrust.%I', t);
    END LOOP;
END
$$;

CREATE FUNCTION public.update_updated_at_column() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$;
CREATE FUNCTION public.set_escrow_transactions_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;
CREATE FUNCTION public.update_pricing_overrides_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;
CREATE FUNCTION public.set_trustless_work_escrows_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;
CREATE FUNCTION safetrust.set_escrow_claims_updated_at() RETURNS trigger LANGUAGE plpgsql
SET search_path = safetrust, public AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION safetrust.set_escrow_claims_updated_at() FROM PUBLIC;

CREATE TRIGGER update_apartments_updated_at BEFORE UPDATE ON safetrust.apartments
    FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE TRIGGER update_bid_requests_updated_at BEFORE UPDATE ON safetrust.bid_requests
    FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE TRIGGER trg_escrow_claims_updated_at BEFORE UPDATE ON safetrust.escrow_claims
    FOR EACH ROW EXECUTE FUNCTION safetrust.set_escrow_claims_updated_at();
CREATE TRIGGER escrow_transactions_set_updated_at BEFORE UPDATE ON safetrust.escrow_transactions
    FOR EACH ROW EXECUTE FUNCTION public.set_escrow_transactions_updated_at();
CREATE TRIGGER update_pricing_overrides_updated_at BEFORE UPDATE ON safetrust.pricing_overrides
    FOR EACH ROW EXECUTE FUNCTION public.update_pricing_overrides_updated_at();
CREATE TRIGGER trustless_work_escrows_set_updated_at BEFORE UPDATE ON safetrust.trustless_work_escrows
    FOR EACH ROW EXECUTE FUNCTION public.set_trustless_work_escrows_updated_at();

DROP FUNCTION IF EXISTS safetrust.set_updated_at();

ALTER TABLE safetrust.trustless_work_escrows
    ADD COLUMN booking_id character varying(255),
    ADD COLUMN room_id character varying(255),
    ADD COLUMN hotel_id character varying(255),
    ADD COLUMN check_in_date timestamp with time zone,
    ADD COLUMN check_out_date timestamp with time zone,
    ADD COLUMN booking_created_at timestamp with time zone,
    ADD COLUMN booking_metadata jsonb;
CREATE INDEX idx_trustless_escrows_booking_id ON safetrust.trustless_work_escrows (booking_id);
CREATE INDEX idx_trustless_escrows_hotel_id ON safetrust.trustless_work_escrows (hotel_id);

CREATE FUNCTION public.get_approximate_coordinates(lat double precision, lng double precision, precision_meters integer DEFAULT 500)
RETURNS point LANGUAGE sql IMMUTABLE AS $function$
  SELECT point(
    ROUND(lng / (precision_meters::double precision * (1.0 / (111320.0 * cos(radians(lat))))))
      * (precision_meters::double precision * (1.0 / (111320.0 * cos(radians(lat))))),
    ROUND(lat / (precision_meters::double precision * (1.0 / 111320.0)))
      * (precision_meters::double precision * (1.0 / 111320.0))
  );
$function$;

CREATE FUNCTION public.update_escrow_pending_approvals_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;

CREATE TABLE safetrust.escrow_pending_approvals (
    id uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
    escrow_id uuid NOT NULL REFERENCES safetrust.trustless_work_escrows (id) ON DELETE CASCADE,
    status character varying(50) DEFAULT 'pending' NOT NULL,
    requested_by character varying(255) NOT NULL,
    approved_by character varying(255),
    approval_notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    approved_at timestamp with time zone,
    tenant_id character varying(255) DEFAULT 'safetrust' NOT NULL,
    CONSTRAINT valid_approval_status CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled'))
);
CREATE INDEX idx_escrow_pending_approvals_created_at ON safetrust.escrow_pending_approvals (created_at);
CREATE INDEX idx_escrow_pending_approvals_escrow_id ON safetrust.escrow_pending_approvals (escrow_id);
CREATE INDEX idx_escrow_pending_approvals_requested_by ON safetrust.escrow_pending_approvals (requested_by);
CREATE INDEX idx_escrow_pending_approvals_status ON safetrust.escrow_pending_approvals (status);
CREATE INDEX idx_escrow_pending_approvals_tenant ON safetrust.escrow_pending_approvals (tenant_id);
CREATE TRIGGER trg_update_updated_at_on_escrow_pending_approvals BEFORE UPDATE ON safetrust.escrow_pending_approvals
    FOR EACH ROW EXECUTE FUNCTION public.update_escrow_pending_approvals_updated_at();
GRANT SELECT, INSERT, UPDATE, DELETE ON safetrust.escrow_pending_approvals TO webhook; -- security-reviewed: restores the grant the table had before the up migration
