-- La Fortuna booking scenario seed (#931): the two properties the live
-- Stellar testnet scenario (agent: npm run scenario:testnet) searches for.
--
--   Villa Arenal Vista  3 bedrooms, 6 guests, 30.00 USDC/night, 45.00 USDC deposit
--   Casa Bosque         2 bedrooms, 4 guests, 24.00 USDC/night, 36.00 USDC deposit
--
-- A 5-night stay at Villa Arenal Vista is 150.00 USDC: 45.00 deposit into
-- escrow now, 105.00 remaining rental balance later.
--
-- Availability is relative to NOW() so the scenario's relative check-in dates
-- (today + 14 days) always fall inside it. Upserted by fixed id, like the
-- apartments seed, so re-applying never breaks dependent reservations.

INSERT INTO safetrust.apartments (
    id, owner_id, name, description, bedrooms, bathrooms, max_guests,
    price, warranty_deposit, coordinates, address,
    is_available, available_from, available_until
)
SELECT
    '9b1e4c6a-0f31-4d2e-9a77-931000000001'::uuid,
    u.id,
    'Villa Arenal Vista',
    'Villa with a view of Arenal Volcano, 3 bedrooms for up to 6 guests. Testnet booking scenario property.',
    3, 2, 6,
    30.00, 45.00,
    point(-84.6427, 10.4678),
    '{"street": "Calle Arenal", "neighborhood": "La Fortuna", "city": "La Fortuna", "location": "La Fortuna, San Carlos", "country": "Costa Rica"}',
    true,
    NOW() - INTERVAL '1 day',
    NOW() + INTERVAL '12 months'
FROM safetrust.users u WHERE u.firebase_uid = 'demo-owner-uid-002'
ON CONFLICT (id) DO UPDATE SET
    owner_id         = EXCLUDED.owner_id,
    name             = EXCLUDED.name,
    description      = EXCLUDED.description,
    bedrooms         = EXCLUDED.bedrooms,
    bathrooms        = EXCLUDED.bathrooms,
    max_guests       = EXCLUDED.max_guests,
    price            = EXCLUDED.price,
    warranty_deposit = EXCLUDED.warranty_deposit,
    coordinates      = EXCLUDED.coordinates,
    address          = EXCLUDED.address,
    is_available     = EXCLUDED.is_available,
    available_from   = EXCLUDED.available_from,
    available_until  = EXCLUDED.available_until;

INSERT INTO safetrust.apartments (
    id, owner_id, name, description, bedrooms, bathrooms, max_guests,
    price, warranty_deposit, coordinates, address,
    is_available, available_from, available_until
)
SELECT
    '9b1e4c6a-0f31-4d2e-9a77-931000000002'::uuid,
    u.id,
    'Casa Bosque',
    'Forest house near La Fortuna, 2 bedrooms for up to 4 guests. Testnet booking scenario property.',
    2, 1, 4,
    24.00, 36.00,
    point(-84.6395, 10.4712),
    '{"street": "Camino al Bosque", "neighborhood": "La Fortuna", "city": "La Fortuna", "location": "La Fortuna, San Carlos", "country": "Costa Rica"}',
    true,
    NOW() - INTERVAL '1 day',
    NOW() + INTERVAL '12 months'
FROM safetrust.users u WHERE u.firebase_uid = 'demo-owner-uid-002'
ON CONFLICT (id) DO UPDATE SET
    owner_id         = EXCLUDED.owner_id,
    name             = EXCLUDED.name,
    description      = EXCLUDED.description,
    bedrooms         = EXCLUDED.bedrooms,
    bathrooms        = EXCLUDED.bathrooms,
    max_guests       = EXCLUDED.max_guests,
    price            = EXCLUDED.price,
    warranty_deposit = EXCLUDED.warranty_deposit,
    coordinates      = EXCLUDED.coordinates,
    address          = EXCLUDED.address,
    is_available     = EXCLUDED.is_available,
    available_from   = EXCLUDED.available_from,
    available_until  = EXCLUDED.available_until;
