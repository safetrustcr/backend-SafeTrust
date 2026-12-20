REVOKE ALL PRIVILEGES ON hotel_industry.messages, hotel_industry.conversations,
    hotel_industry.escrow_transaction_users, hotel_industry.escrow_transactions FROM webhook;
REVOKE USAGE ON SCHEMA hotel_industry FROM webhook;

DROP INDEX IF EXISTS hotel_industry.idx_hotels_coordinates_geog;
CREATE INDEX IF NOT EXISTS idx_hotels_coordinates
    ON hotel_industry.hotels USING GIST (coordinates);

CREATE OR REPLACE FUNCTION hotel_industry.find_nearby_hotels(
    search_location POINT,
    radius_meters FLOAT,
    neighborhood TEXT DEFAULT NULL
)
RETURNS SETOF hotel_industry.find_nearby_hotels_result
LANGUAGE plpgsql STABLE
SET search_path = hotel_industry, public
AS $$
BEGIN
    RETURN QUERY
    SELECT
        h.id,
        ST_Distance(h.coordinates::geometry, search_location::geometry),
        h.name,
        h.description,
        h.address_line,
        h.city,
        h.neighborhood,
        h.country_code,
        h.coordinates
    FROM hotel_industry.hotels AS h
    WHERE h.coordinates IS NOT NULL
      AND ST_DWithin(h.coordinates::geometry, search_location::geometry, radius_meters)
      AND ($3 IS NULL OR h.neighborhood = $3)
    ORDER BY 2;
END;
$$;
