CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS postgis;

-- Demo hotels. Both are owned by Bob (bob.owner@example.com, seeded in
-- 01_users_seed.sql), who is also the OWNER party on every seeded escrow
-- (09_escrow_transaction_users.sql).
--
-- Idempotent by name: hotels.id is random and hotels.name has no unique
-- constraint, so `ON CONFLICT DO NOTHING` would add another "Grand Hotel" on
-- every seed run and break the name lookups in the later seeds.
INSERT INTO hotel_industry.hotels (
    id, name, description, address_line, city, neighborhood, country_code,
    coordinates, created_by_user_id
)
SELECT
    uuid_generate_v4(),
    seed.name,
    seed.description,
    seed.address_line,
    seed.city,
    seed.neighborhood,
    seed.country_code,
    ST_SetSRID(ST_MakePoint(seed.lng, seed.lat), 4326),
    owner.id
FROM (
    VALUES
        ('Grand Hotel', 'Luxury hotel in the city', '123 Main St', 'San José', 'Downtown', 'CR', -84.0833, 9.9333),
        ('Cozy Inn',    'Small and comfortable',    '456 Elm St',  'San José', 'Suburb',   'CR', -84.1,    9.935)
) AS seed(name, description, address_line, city, neighborhood, country_code, lng, lat)
LEFT JOIN hotel_industry.users owner ON owner.email = 'bob.owner@example.com'
WHERE NOT EXISTS (
    SELECT 1 FROM hotel_industry.hotels h WHERE h.name = seed.name
);

-- Databases seeded before the address split or before hotel ownership existed
-- keep their rows; bring them up to date.
UPDATE hotel_industry.hotels h
SET city = COALESCE(h.city, 'San José'),
    country_code = COALESCE(h.country_code, 'CR'),
    created_by_user_id = COALESCE(
        h.created_by_user_id,
        (SELECT id FROM hotel_industry.users WHERE email = 'bob.owner@example.com')
    )
WHERE h.name IN ('Grand Hotel', 'Cozy Inn')
  AND (h.city IS NULL OR h.country_code IS NULL OR h.created_by_user_id IS NULL);

-- The hotels_create_owner_membership trigger adds the OWNER row for hotels
-- inserted above; this covers hotels that existed before the trigger did.
INSERT INTO hotel_industry.hotel_members (hotel_id, user_id, role)
SELECT h.id, h.created_by_user_id, 'OWNER'
FROM hotel_industry.hotels h
WHERE h.name IN ('Grand Hotel', 'Cozy Inn')
  AND h.created_by_user_id IS NOT NULL
  AND NOT EXISTS (
      SELECT 1 FROM hotel_industry.hotel_members m
      WHERE m.hotel_id = h.id AND m.role = 'OWNER'
  )
ON CONFLICT (hotel_id, user_id) DO NOTHING;
