UPDATE safetrust.apartments
SET category = COALESCE(NULLIF(LOWER(BTRIM(category)), ''), 'apartment')
WHERE category IS DISTINCT FROM COALESCE(NULLIF(LOWER(BTRIM(category)), ''), 'apartment');

ALTER TABLE safetrust.apartments
  ALTER COLUMN category SET DEFAULT 'apartment';

DROP FUNCTION IF EXISTS safetrust.search_apartments(
  TEXT, TEXT, NUMERIC, NUMERIC, INTEGER, INTEGER, BOOLEAN, BOOLEAN, INTEGER, INTEGER
);

CREATE FUNCTION safetrust.search_apartments(
  search_query        TEXT    DEFAULT NULL,
  city_filter         TEXT    DEFAULT NULL,
  min_price           NUMERIC DEFAULT NULL,
  max_price           NUMERIC DEFAULT NULL,
  bedrooms_filter     INTEGER DEFAULT NULL,
  capacity_filter     INTEGER DEFAULT NULL,
  pet_filter          BOOLEAN DEFAULT NULL,
  furnished_filter    BOOLEAN DEFAULT NULL,
  limit_input         INTEGER DEFAULT 20,
  offset_input        INTEGER DEFAULT 0,
  property_type_filter TEXT[] DEFAULT NULL,
  max_total_price     NUMERIC DEFAULT NULL,
  stay_nights         INTEGER DEFAULT NULL
)
RETURNS SETOF safetrust.apartments
LANGUAGE sql
STABLE
AS $$
  SELECT *
  FROM safetrust.apartments
  WHERE
    deleted_at IS NULL
    AND is_available = true
    AND (
      search_query IS NULL
      OR name ILIKE '%' || search_query || '%'
      OR description ILIKE '%' || search_query || '%'
    )
    AND (
      city_filter IS NULL
      OR address->>'city' ILIKE '%' || city_filter || '%'
      OR address->>'neighborhood' ILIKE '%' || city_filter || '%'
      OR address->>'location' ILIKE '%' || city_filter || '%'
    )
    AND (min_price IS NULL OR price >= min_price)
    AND (max_price IS NULL OR price <= max_price)
    AND (bedrooms_filter IS NULL OR bedrooms = bedrooms_filter)
    AND (
      capacity_filter IS NULL
      OR max_guests IS NULL
      OR max_guests >= capacity_filter
    )
    AND (pet_filter IS NULL OR pet_friendly = pet_filter)
    AND (furnished_filter IS NULL OR furnished = furnished_filter)
    AND (
      property_type_filter IS NULL
      OR LOWER(COALESCE(NULLIF(BTRIM(category), ''), 'apartment')) = ANY(property_type_filter)
    )
    AND (
      max_total_price IS NULL
      OR (
        stay_nights IS NOT NULL
        AND stay_nights > 0
        AND price * stay_nights <= max_total_price
      )
    )
  ORDER BY is_available DESC, created_at DESC, id DESC
  LIMIT limit_input
  OFFSET offset_input;
$$;

ALTER FUNCTION safetrust.search_apartments(
  TEXT, TEXT, NUMERIC, NUMERIC, INTEGER, INTEGER, BOOLEAN, BOOLEAN, INTEGER, INTEGER, TEXT[], NUMERIC, INTEGER
) SET search_path = safetrust, public;
REVOKE ALL PRIVILEGES ON FUNCTION safetrust.search_apartments(
  TEXT, TEXT, NUMERIC, NUMERIC, INTEGER, INTEGER, BOOLEAN, BOOLEAN, INTEGER, INTEGER, TEXT[], NUMERIC, INTEGER
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION safetrust.search_apartments(
  TEXT, TEXT, NUMERIC, NUMERIC, INTEGER, INTEGER, BOOLEAN, BOOLEAN, INTEGER, INTEGER, TEXT[], NUMERIC, INTEGER
) TO hasura, webhook, postgres;
