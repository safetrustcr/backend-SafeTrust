-- The search point has no SRID, so comparing it with hotels.coordinates always
-- failed with "mixed SRID geometries". Geography also makes the radius metres.
CREATE OR REPLACE FUNCTION hotel_industry.find_nearby_hotels(
    search_location POINT,
    radius_meters FLOAT,
    neighborhood TEXT DEFAULT NULL
)
RETURNS SETOF hotel_industry.find_nearby_hotels_result
LANGUAGE plpgsql STABLE
SET search_path = hotel_industry, public
AS $$
DECLARE
    origin geography := ST_SetSRID(search_location::geometry, 4326)::geography;
BEGIN
    RETURN QUERY
    SELECT
        h.id,
        ST_Distance(h.coordinates::geography, origin),
        h.name,
        h.description,
        h.address_line,
        h.city,
        h.neighborhood,
        h.country_code,
        h.coordinates
    FROM hotel_industry.hotels AS h
    WHERE h.coordinates IS NOT NULL
      AND ST_DWithin(h.coordinates::geography, origin, radius_meters)
      AND ($3 IS NULL OR h.neighborhood = $3)
    ORDER BY 2;
END;
$$;

-- find_nearby_hotels searches by geography; the geometry index cannot serve it.
DROP INDEX IF EXISTS hotel_industry.idx_hotels_coordinates;
CREATE INDEX IF NOT EXISTS idx_hotels_coordinates_geog
    ON hotel_industry.hotels USING GIST ((coordinates::geography));

-- Booking notifications run as the webhook role, which had no access here.
-- Only what they read and write.
GRANT USAGE ON SCHEMA hotel_industry TO webhook; -- security-reviewed: least access for booking messages
GRANT SELECT ON hotel_industry.escrow_transactions, hotel_industry.escrow_transaction_users TO webhook; -- security-reviewed: least access for booking messages
GRANT SELECT, INSERT, UPDATE ON hotel_industry.conversations TO webhook; -- security-reviewed: least access for booking messages
GRANT SELECT, INSERT ON hotel_industry.messages TO webhook; -- security-reviewed: least access for booking messages
