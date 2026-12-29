/**
 * Response builders shaped like the SafeTrust webhook routes, so unit-test
 * mocks speak the same contract as the real backend. The contract test in
 * `../contract.test.ts` runs the client against the real Express routes.
 */

export const TEST_SESSION_TOKEN = 'test-firebase-id-token';

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export interface SearchItemInput {
  id: string;
  name: string;
  propertyType?: string;
  description?: string | null;
  available?: boolean;
  nights?: number;
  nightlyPrice?: string;
  total?: string;
  deposit?: string;
  bedrooms?: number | null;
  maxGuests?: number | null;
  /** Stored JSONB value; any JSON shape (default: a city/country object). */
  address?: unknown;
}

/** GET /api/v1/properties/search */
export function searchBody(items: SearchItemInput[], hasMore = false) {
  return {
    properties: items.map((item) => ({
      id: item.id,
      name: item.name,
      property_type: item.propertyType,
      description: item.description ?? null,
      address: 'address' in item ? item.address : { city: 'La Fortuna', country: 'CR' },
      bedrooms: item.bedrooms ?? 2,
      max_guests: item.maxGuests ?? 4,
      available: item.available ?? true,
      nights: item.nights ?? 3,
      nightly_price: item.nightlyPrice ?? '50.00',
      total: item.total ?? '150.00',
      deposit: item.deposit ?? '45.00',
      asset: 'USDC',
    })),
    page: 1,
    limit: 20,
    has_more: hasMore,
  };
}

/** GET /api/v1/properties/:id/availability */
export function availabilityBody(input: {
  propertyId: string;
  available?: boolean;
  nights?: number;
  nightlyPrice?: string;
  total?: string;
  deposit?: string;
}) {
  return {
    property_id: input.propertyId,
    available: input.available ?? true,
    nights: input.nights ?? 3,
    nightly_price: input.nightlyPrice ?? '50.00',
    total: input.total ?? '150.00',
    deposit: input.deposit ?? '45.00',
    asset: 'USDC',
  };
}

/** POST /api/v1/bookings/hold (201) */
export function holdBody(input: {
  holdId: string;
  total?: string;
  deposit?: string;
  expiresAt?: string;
}) {
  return {
    hold_id: input.holdId,
    expires_at: input.expiresAt ?? '2026-12-01T14:32:00.000Z',
    quote: {
      total: input.total ?? '150.00',
      deposit: input.deposit ?? '45.00',
      asset: 'USDC',
    },
  };
}

/** POST /api/v1/bookings (201) */
export function bookingBody(input: {
  reservationId: string;
  contractId: string;
  deposit: string;
  unsignedXdr: string;
}) {
  return {
    reservation_id: input.reservationId,
    contract_id: input.contractId,
    deposit: input.deposit,
    asset: 'USDC',
    unsigned_xdr: input.unsignedXdr,
  };
}

/** POST /api/v1/bookings/:id/submit (200) */
export function submitBody(input: { reservationId: string; contractId: string }) {
  return {
    success: true,
    reservation_id: input.reservationId,
    contract_id: input.contractId,
    tx_hash: 'b'.repeat(64),
    status: 'escrow_created',
  };
}

/** GET /api/reservations/:id */
export function reservationBody(input: {
  reservationId: string;
  status: string;
  contractId?: string | null;
  propertyName?: string;
}) {
  return {
    id: input.reservationId,
    status: input.status,
    checkIn: '2026-12-15T00:00:00.000Z',
    checkOut: '2026-12-20T00:00:00.000Z',
    amount: '150.00',
    asset: 'USDC',
    apartment: { id: 'p1', name: input.propertyName ?? 'Villa' },
    contractId: input.contractId ?? null,
    party: 'guest',
    allowedActions: ['view'],
  };
}
