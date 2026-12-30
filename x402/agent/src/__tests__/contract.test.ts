/**
 * Contract test: the agent's SafeTrustApiClient against the real webhook
 * Express app (`webhook/src/app.ts`, real routes, middleware, handlers and
 * services). Only the database (`webhook/src/db/pool`) and external services
 * are faked: Firebase token verification (`firebase-admin/auth`),
 * the x402 facilitator (`setX402Engine`), and Stellar transaction submission
 * (`processHelperSubmission`). Trustless Work runs in its test mode.
 *
 * Requires the webhook's dependencies (`npm ci` in ../webhook).
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { SafeTrustApiClient } from '../api';
import { buildUnsignedFundEscrowXdr, verifyAndSignDeposit } from '../deposit';
import {
  SpendingLedger,
  SpendingLimitError,
  createPaymentFetch,
  getDefaultUsdcContract,
  getPaymentRecordForResponse,
  paymentProofHash,
} from '../payments';

const PLATFORM_WALLET = 'GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57';
const TESTNET_USDC = getDefaultUsdcContract('testnet');
const OWNER_ID = 'host-contract-1';
const OWNER_WALLET = Keypair.random().publicKey();
const VILLA_ID = '11111111-1111-4111-8111-111111111111';
const BOOKED_ID = '22222222-2222-4222-8222-222222222222';
const PRICEY_ID = '33333333-3333-4333-8333-333333333333';
const CHECK_IN = '2099-03-10';
const CHECK_OUT = '2099-03-13';

process.env.X402_ENABLED = 'true';
process.env.STELLAR_NETWORK = 'testnet';
process.env.SAFETRUST_PLATFORM_WALLET = PLATFORM_WALLET;
process.env.POSTGRES_PASSWORD = process.env.POSTGRES_PASSWORD ?? 'contract-test';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'silent';
process.env.DOTENV_CONFIG_QUIET = 'true';
process.env.WALLET_CHALLENGE_DOMAIN = '127.0.0.1';
process.env.FIREBASE_WEB_API_KEY = 'contract-web-api-key';
process.env.WALLET_SESSION_RATE_LIMIT_MAX = '100';

// ── In-memory database ────────────────────────────────────────────────────────

type Row = Record<string, any>;

const mockDb = {
  apartments: new Map<string, Row>(),
  holds: new Map<string, Row>(),
  reservations: new Map<string, Row>(),
  escrows: new Map<string, Row>(),
  settlements: new Map<string, Row>(),
  wallets: new Map<string, string>(),
  sessionChallenges: new Map<string, Row>(),
  users: new Set<string>(),
  /** Roles granted by wallet sign-in, by Firebase UID. */
  roles: new Map<string, string[]>(),
  /** Claims Firebase would put in the ID tokens of a custom-token session. */
  claims: new Map<string, Row>(),
  /** Hold activations to fail before one succeeds (a lost DB write). */
  failActivations: 0,
  unhandled: [] as string[],
};

function mockOverlaps(aIn: any, aOut: any, bIn: any, bOut: any): boolean {
  return new Date(aIn).getTime() < new Date(bOut).getTime() &&
    new Date(aOut).getTime() > new Date(bIn).getTime();
}

function mockIsLive(hold: Row): boolean {
  return ['pending_payment', 'active'].includes(hold.status) &&
    new Date(hold.expires_at).getTime() > Date.now();
}

function mockAvailable(apt: Row, checkIn: string, checkOut: string, guests?: number): boolean {
  if (apt.is_available !== true) return false;
  if (guests !== undefined && apt.max_guests != null && apt.max_guests < guests) return false;
  for (const r of mockDb.reservations.values()) {
    if (r.apartment_id === apt.id && r.status !== 'cancelled' &&
      mockOverlaps(r.check_in_date, r.check_out_date, checkIn, checkOut)) return false;
  }
  for (const h of mockDb.holds.values()) {
    if (h.apartment_id === apt.id && mockIsLive(h) &&
      mockOverlaps(h.check_in, h.check_out, checkIn, checkOut)) return false;
  }
  return true;
}

function mockPropertyRow(apt: Row, available: boolean): Row {
  return {
    id: apt.id,
    name: apt.name,
    description: apt.description,
    address: apt.address,
    nightly_price: apt.price,
    warranty_deposit: apt.warranty_deposit,
    bedrooms: apt.bedrooms,
    max_guests: apt.max_guests,
    available,
  };
}

async function mockQuery(rawSql: string, params: any[] = []): Promise<{ rows: Row[]; rowCount: number }> {
  const sql = rawSql.replace(/\s+/g, ' ').trim().toLowerCase();
  const rows = (list: Row[]) => ({ rows: list, rowCount: list.length });
  const count = (n: number) => ({ rows: [], rowCount: n });

  // wallet-session: sign-in with only a wallet
  if (sql.startsWith('delete from safetrust.wallet_session_challenges where expires_at')) return count(0);
  if (sql.startsWith('insert into safetrust.wallet_session_challenges')) {
    const [id, wallet_address, tenant_id, domain, network, nonce, expires_at] = params;
    mockDb.sessionChallenges.set(id, { wallet_address, tenant_id, domain, network, nonce, expires_at });
    return count(1);
  }
  if (sql.includes('from safetrust.wallet_session_challenges where challenge_id = $1 for update')) {
    const challenge = mockDb.sessionChallenges.get(params[0]);
    return rows(challenge ? [challenge] : []);
  }
  if (sql.startsWith('delete from safetrust.wallet_session_challenges where challenge_id')) {
    return count(mockDb.sessionChallenges.delete(params[0]) ? 1 : 0);
  }
  if (sql.includes('from safetrust.agent_spending_limits')) return rows([]);
  // Message to the host about an agent action: no listing, so none is posted.
  if (sql.startsWith('select name, owner_id from safetrust.apartments')) return rows([]);
  if (sql.includes('from safetrust.agent_wallet_links')) return rows([{ claimed: false }]);
  if (sql.startsWith('select id from safetrust.users where id = $1 or firebase_uid = $1')) {
    return rows(mockDb.users.has(params[0]) ? [{ id: params[0] }] : []);
  }
  if (sql.startsWith('insert into safetrust.users')) {
    mockDb.users.add(params[0]);
    return count(1);
  }
  if (sql.startsWith('insert into safetrust.user_roles')) {
    mockDb.roles.set(params[0], ['guest']);
    return count(1);
  }
  if (sql.startsWith('select user_id from safetrust.user_wallets where wallet_address = $1')) {
    const owner = [...mockDb.wallets].find(([, address]) => address === params[0]);
    return rows(owner ? [{ user_id: owner[0] }] : []);
  }
  if (sql.startsWith('insert into safetrust.user_wallets')) {
    mockDb.wallets.set(params[0], params[1]);
    return count(1);
  }

  // auth.middleware: role lookup
  if (sql.includes('from safetrust.user_roles')) return rows([{ name: 'guest' }]);

  // property.repository: search
  if (sql.includes('safetrust.search_apartments(')) {
    const [, , maxPrice, guests, minBedrooms, checkIn, checkOut, , , , limit, offset] = params;
    const list = [...mockDb.apartments.values()]
      .filter((a) => a.max_guests == null || a.max_guests >= guests)
      .filter((a) => minBedrooms == null || (a.bedrooms ?? 0) >= minBedrooms)
      .filter((a) => maxPrice == null || Number(a.price) <= Number(maxPrice))
      .map((a) => mockPropertyRow(a, mockAvailable(a, checkIn, checkOut)));
    return rows(list.slice(offset, offset + limit));
  }
  // property.repository: availability
  if (sql.includes('as available from safetrust.apartments a where a.id = $1')) {
    const apt = mockDb.apartments.get(params[0]);
    return rows(apt ? [mockPropertyRow(apt, mockAvailable(apt, params[1], params[2], params[3]))] : []);
  }

  // apartments
  if (sql.startsWith('select id, price, warranty_deposit, max_guests, is_available from safetrust.apartments') ||
    sql.startsWith('select id, name, price, warranty_deposit, owner_id, is_available, bedrooms from safetrust.apartments') ||
    sql.startsWith('select is_available from safetrust.apartments')) {
    const apt = mockDb.apartments.get(params[0]);
    return rows(apt ? [apt] : []);
  }
  if (sql.includes('from safetrust.user_wallets')) {
    const address = mockDb.wallets.get(params[0]);
    return rows(address ? [{ wallet_address: address, is_primary: true }] : []);
  }

  // hold.repository
  if (sql.startsWith("update safetrust.booking_holds set status = 'expired'")) return count(0);
  if (sql.includes('pg_advisory_xact_lock')) return rows([]);
  if (sql.startsWith('select count(*) as n from safetrust.booking_holds')) {
    const n = [...mockDb.holds.values()].filter((h) => h.user_id === params[0] && mockIsLive(h)).length;
    return rows([{ n: String(n) }]);
  }
  if (sql.startsWith('select 1 from safetrust.reservations where apartment_id = $1')) {
    const [aptId, a, b] = sql.includes('tenant_id = $2') ? [params[0], params[2], params[3]] : params;
    const hit = [...mockDb.reservations.values()].some((r) =>
      r.apartment_id === aptId && !['cancelled', 'resolved'].includes(r.status) &&
      mockOverlaps(r.check_in_date, r.check_out_date, a, b));
    return rows(hit ? [{ '?column?': 1 }] : []);
  }
  if (sql.startsWith('select 1 from safetrust.booking_holds where apartment_id = $1')) {
    const [aptId, , checkIn, checkOut, excludeId] = params;
    const hit = [...mockDb.holds.values()].some((h) =>
      h.apartment_id === aptId && h.id !== excludeId && mockIsLive(h) &&
      mockOverlaps(h.check_in, h.check_out, checkIn, checkOut));
    return rows(hit ? [{ '?column?': 1 }] : []);
  }
  if (sql.startsWith('insert into safetrust.booking_holds')) {
    const hold = {
      id: randomUUID(),
      tenant_id: params[0],
      apartment_id: params[1],
      user_id: params[2],
      check_in: new Date(`${params[3]}T00:00:00.000Z`),
      check_out: new Date(`${params[4]}T00:00:00.000Z`),
      guests: params[5],
      status: 'pending_payment',
      quote_total: params[6],
      quote_deposit: params[7],
      asset_code: 'USDC',
      payer_address: params[8],
      created_via: params[10],
      agent_wallet: params[11],
      expires_at: new Date(Date.now() + Number(params[9])),
    };
    mockDb.holds.set(hold.id, hold);
    return rows([hold]);
  }
  if (sql.startsWith("update safetrust.booking_holds set status = 'active'")) {
    if (mockDb.failActivations > 0) {
      mockDb.failActivations -= 1;
      throw new Error('connection terminated');
    }
    const hold = mockDb.holds.get(params[0]);
    if (!hold || hold.status !== 'pending_payment') return count(0);
    hold.status = 'active';
    return count(1);
  }
  if (sql.startsWith("update safetrust.booking_holds set status = 'released'")) {
    const hold = mockDb.holds.get(params[0]);
    const allowed = sql.includes("in ('pending_payment', 'active')") ? ['pending_payment', 'active'] : ['pending_payment'];
    if (!hold || !allowed.includes(hold.status)) return count(0);
    hold.status = 'released';
    return count(1);
  }
  if (sql.startsWith("update safetrust.booking_holds set status = 'converted'")) {
    const hold = mockDb.holds.get(params[0]);
    if (!hold || !['active', 'pending_payment'].includes(hold.status)) return count(0);
    hold.status = 'converted';
    return count(1);
  }
  if (sql.startsWith('select user_id, status from safetrust.booking_holds') ||
    sql.startsWith('select id, tenant_id, apartment_id, user_id, check_in, check_out, guests, status, quote_total')) {
    const hold = mockDb.holds.get(params[0]);
    return rows(hold && hold.tenant_id === params[1] ? [hold] : []);
  }
  if (sql.startsWith('select id, status, expires_at, (expires_at <= clock_timestamp()) as is_expired')) {
    const hold = mockDb.holds.get(params[0]);
    return rows(hold ? [{ ...hold, is_expired: new Date(hold.expires_at).getTime() <= Date.now() }] : []);
  }
  if (sql.includes('from safetrust.booking_holds h left join safetrust.reservations r')) {
    const hold = mockDb.holds.get(params[0]);
    if (!hold || hold.tenant_id !== params[1]) return rows([]);
    const res = [...mockDb.reservations.values()].find((r) => r.booking_hold_id === hold.id);
    const escrow = res?.escrow_id ? mockDb.escrows.get(res.escrow_id) : undefined;
    return rows([{
      ...hold,
      is_expired: new Date(hold.expires_at).getTime() <= Date.now(),
      reservation_id: res?.id ?? null,
      reservation_status: res?.status ?? null,
      contract_id: escrow?.contract_id ?? null,
      unsigned_xdr: escrow?.unsigned_xdr ?? null,
    }]);
  }

  // reservations / escrows
  if (sql.startsWith('insert into safetrust.reservations')) {
    const res = {
      id: randomUUID(),
      apartment_id: params[0],
      guest_id: params[1],
      booking_hold_id: params[2],
      check_in_date: new Date(`${params[3]}T00:00:00.000Z`),
      check_out_date: new Date(`${params[4]}T00:00:00.000Z`),
      total_amount: String(params[5]),
      asset_code: params[6],
      status: 'escrow_created',
      tenant_id: params[7],
      created_via: params[8],
      agent_wallet: params[9],
      escrow_id: null as string | null,
    };
    mockDb.reservations.set(res.id, res);
    return rows([{ id: res.id }]);
  }
  if (sql.startsWith('insert into safetrust.trustless_work_escrows')) {
    const escrow = { id: randomUUID(), contract_id: params[0], amount: params[5], unsigned_xdr: null as string | null };
    mockDb.escrows.set(escrow.id, escrow);
    return rows([{ id: escrow.id, contract_id: escrow.contract_id }]);
  }
  if (sql.startsWith('insert into safetrust.escrow_transactions')) {
    for (const escrow of mockDb.escrows.values()) {
      if (escrow.contract_id === params[0]) escrow.unsigned_xdr = params[6];
    }
    return count(1);
  }
  if (sql.startsWith('update safetrust.reservations set escrow_id = $1')) {
    const res = mockDb.reservations.get(params[1]);
    if (!res || res.escrow_id) return count(0);
    res.escrow_id = params[0];
    return count(1);
  }
  if (sql.includes('from safetrust.reservations r left join safetrust.trustless_work_escrows e on e.id = r.escrow_id where r.id = $1 and r.tenant_id = $2')) {
    const res = mockDb.reservations.get(params[0]);
    if (!res || res.tenant_id !== params[1]) return rows([]);
    return rows([{ ...res, contract_id: res.escrow_id ? mockDb.escrows.get(res.escrow_id)?.contract_id : null }]);
  }
  if (sql.includes('from safetrust.reservations r join safetrust.apartments a on a.id = r.apartment_id')) {
    const res = mockDb.reservations.get(params[0]);
    if (!res) return rows([]);
    const apt = mockDb.apartments.get(res.apartment_id)!;
    return rows([{
      ...res,
      apartment_name: apt.name,
      owner_id: apt.owner_id,
      contract_id: res.escrow_id ? mockDb.escrows.get(res.escrow_id)?.contract_id : null,
    }]);
  }

  // x402-settlement.service
  if (sql.startsWith('select status, tx_hash, network, payer_address, user_id, hold_id, reservation_id, updated_at from safetrust.x402_settlements')) {
    const row = mockDb.settlements.get(params[0]);
    return rows(row ? [row] : []);
  }
  if (sql.startsWith('insert into safetrust.x402_settlements')) {
    if (mockDb.settlements.has(params[0])) return count(0);
    mockDb.settlements.set(params[0], {
      idempotency_key: params[0],
      purpose: params[1],
      amount_usdc: Number(params[2]).toFixed(7),
      network: params[3],
      payer_address: params[4],
      hold_id: params[5],
      status: 'pending',
      tx_hash: null,
      reservation_id: null,
      user_id: params[6],
      proof_hash: params[7],
      claim_token: randomUUID(),
      updated_at: new Date(),
    });
    return rows([{ id: randomUUID(), claim_token: mockDb.settlements.get(params[0])!.claim_token }]);
  }
  if (sql.startsWith("update safetrust.x402_settlements set status = 'settled'")) {
    const row = mockDb.settlements.get(params[0]);
    if (!row) return count(0);
    Object.assign(row, { status: 'settled', tx_hash: params[1], hold_id: params[4] ?? row.hold_id, updated_at: new Date() });
    return count(1);
  }
  if (sql.startsWith("update safetrust.x402_settlements set status = 'failed'")) {
    const row = mockDb.settlements.get(params[0]);
    if (!row || row.status === 'settled') return count(0);
    Object.assign(row, { status: 'failed', updated_at: new Date() });
    return count(1);
  }
  if (sql.includes('from safetrust.x402_settlements where proof_hash = $1 and user_id = $2')) {
    const list = [...mockDb.settlements.values()]
      .filter((s) => s.proof_hash === params[0] && s.user_id === params[1])
      .map((s) => ({ ...s, amount_usdc: s.amount_usdc }));
    return rows(list.slice(0, 1));
  }

  mockDb.unhandled.push(rawSql);
  throw new Error(`contract test database has no fake for: ${sql.slice(0, 160)}`);
}

jest.mock('../../../../webhook/src/db/pool', () => {
  const query = (sql: string, params?: any[]) => mockQuery(sql, params);
  const client = { query, release: () => undefined };
  return {
    __esModule: true,
    query,
    connect: async () => client,
    withTransaction: async (cb: (c: typeof client) => Promise<unknown>) => cb(client),
    pool: { query, connect: async () => client },
    default: {
      query,
      connect: async () => client,
      withTransaction: async (cb: (c: typeof client) => Promise<unknown>) => cb(client),
      pool: { query, connect: async () => client },
    },
  };
});

// Firebase is an external service: each test token stands for one user.
jest.mock(
  require.resolve('firebase-admin/app', {
    paths: [require('node:path').resolve(__dirname, '../../../../webhook')],
  }),
  () => ({ getApp: () => ({}) })
);
jest.mock(
  require.resolve('firebase-admin/auth', {
    paths: [require('node:path').resolve(__dirname, '../../../../webhook')],
  }),
  () => ({
    getAuth: () => ({
      verifyIdToken: async (token: string) => {
        const match = /^(\w+)-token$/.exec(token);
        if (!match) throw new Error('invalid token');
        return { ...mockDb.claims.get(match[1]), uid: match[1], email: `${match[1]}@example.com` };
      },
      createCustomToken: async (uid: string, claims: Row) => {
        mockDb.claims.set(uid, claims);
        return `custom:${uid}`;
      },
    }),
  })
);

const mockStellarSubmission = jest.fn();
const CONFIRMATION_SERVICE = '../../../../webhook/src/services/confirmation.service';
jest.mock('../../../../webhook/src/services/confirmation.service', () => ({
  ...jest.requireActual('../../../../webhook/src/services/confirmation.service'),
  processHelperSubmission: (params: unknown) => mockStellarSubmission(params),
}));

// ── Test wiring ───────────────────────────────────────────────────────────────

/** Real modules, loaded after the mocks above (paths kept out of type-checking). */
const WEBHOOK_APP = '../../../../webhook/src/app';
const WEBHOOK_X402 = '../../../../webhook/src/middleware/x402-payment.middleware';

let server: Server;
let baseUrl = '';

/** The x402 facilitator's settle call (external); each test may override it. */
const mockFacilitatorSettle = jest.fn();
const settledByFacilitator = async () => ({
  settled: true,
  transaction_hash: randomUUID().replace(/-/g, ''),
  network: 'stellar:testnet',
  error: null,
});

/** `uid: null` signs in with the wallet instead of using a test token. */
function makeAgent(uid: string | null, keypair = Keypair.random()) {
  const ledger = new SpendingLedger({
    maxFeePerCallUsdc: 0.1,
    feeBudgetUsdc: 0.5,
    maxDepositUsdc: 50,
    network: 'testnet',
    expectedPayTo: PLATFORM_WALLET,
    expectedAssetContract: TESTNET_USDC,
  });
  const baseFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init);
  // eslint-disable-next-line prefer-const
  let api: SafeTrustApiClient;
  api = new SafeTrustApiClient({
    baseUrl,
    ledger,
    secretKey: keypair.secret(),
    sessionToken: uid === null ? '' : `${uid}-token`,
    baseFetch,
    paymentFetch: createPaymentFetch({
      baseFetch,
      ledger,
      signerOrSecret: keypair.secret(),
      schemeClient: {
        scheme: 'exact',
        createPaymentPayload: async (x402Version: number) => ({
          x402Version,
          payload: { transaction: `signed-x402-${uid}-${randomUUID()}` },
        }),
      },
      confirmSettlement: (proofHash) => api.getCompletedFeeSettlementStatus(proofHash),
      resumeDelayMs: 0,
    }),
  });
  return { api, ledger, keypair };
}

function seedApartments(): void {
  const base = {
    description: 'Contract test apartment',
    address: { city: 'La Fortuna', country: 'CR' },
    bedrooms: 2,
    max_guests: 4,
    is_available: true,
    owner_id: OWNER_ID,
  };
  mockDb.apartments.set(VILLA_ID, { ...base, id: VILLA_ID, name: 'Villa Arenal', price: '50.00', warranty_deposit: '45.00' });
  mockDb.apartments.set(BOOKED_ID, { ...base, id: BOOKED_ID, name: 'Casa Ocupada', price: '40.00', warranty_deposit: '30.00' });
  mockDb.apartments.set(PRICEY_ID, { ...base, id: PRICEY_ID, name: 'Penthouse', price: '90.00', warranty_deposit: '75.00' });
}

beforeAll(async () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const x402 = require(WEBHOOK_X402);
  const realEngine = x402.getX402Engine();
  // The facilitator is external: verification and settlement are faked, the
  // 402 challenge is built by the real engine.
  x402.setX402Engine({
    buildPaymentRequirement: realEngine.buildPaymentRequirement,
    validateX402Payment: (header: string, amount: number) =>
      JSON.stringify({
        is_valid: header.length > 0,
        payer_address: null,
        amount_usdc: amount,
        network: 'stellar:testnet',
      }),
    settleX402Payment: (header: string, amount: number) => mockFacilitatorSettle(header, amount),
  });

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const app = require(WEBHOOK_APP).default;
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  mockDb.apartments.clear();
  mockDb.holds.clear();
  mockDb.reservations.clear();
  mockDb.escrows.clear();
  mockDb.settlements.clear();
  mockDb.wallets.clear();
  mockDb.sessionChallenges.clear();
  mockDb.users.clear();
  mockDb.roles.clear();
  mockDb.claims.clear();
  mockDb.unhandled.length = 0;
  mockDb.failActivations = 0;
  mockDb.wallets.set(OWNER_ID, OWNER_WALLET);
  mockStellarSubmission.mockReset();
  mockFacilitatorSettle.mockReset();
  mockFacilitatorSettle.mockImplementation(settledByFacilitator);
  seedApartments();
  // An existing booking makes Casa Ocupada unavailable for the test stay.
  mockDb.reservations.set('44444444-4444-4444-8444-444444444444', {
    id: '44444444-4444-4444-8444-444444444444',
    apartment_id: BOOKED_ID,
    guest_id: 'someone-else',
    booking_hold_id: null,
    check_in_date: new Date(`${CHECK_IN}T00:00:00.000Z`),
    check_out_date: new Date(`${CHECK_OUT}T00:00:00.000Z`),
    total_amount: '120.00',
    asset_code: 'USDC',
    status: 'funded',
    tenant_id: 'safetrust',
    escrow_id: null,
  });
});

afterEach(() => {
  expect(mockDb.unhandled).toEqual([]);
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('agent client against the real webhook routes', () => {
  it('searches, quotes, holds, books, submits and reads the final status', async () => {
    const { api, ledger, keypair } = makeAgent('alice');

    const search = await api.searchProperties({
      checkIn: CHECK_IN,
      checkOut: CHECK_OUT,
      guests: 2,
      maxPrice: 60,
    });
    expect(search.properties.map((p) => p.name).sort()).toEqual(['Casa Ocupada', 'Villa Arenal']);
    const villa = search.properties.find((p) => p.id === VILLA_ID)!;
    expect(villa).toMatchObject({
      available: true,
      nights: 3,
      nightlyPriceUsdc: 50,
      totalUsdc: 150,
      depositUsdc: 45,
      maxGuests: 4,
    });
    expect(search.properties.find((p) => p.id === BOOKED_ID)?.available).toBe(false);
    expect(search.hasMore).toBe(false);

    const quote = await api.checkAvailability({
      propertyId: VILLA_ID,
      checkIn: CHECK_IN,
      checkOut: CHECK_OUT,
      guests: 2,
    });
    expect(quote).toMatchObject({ available: true, totalUsdc: 150, depositUsdc: 45, propertyName: 'Villa Arenal' });

    const hold = await api.holdDates({ propertyId: VILLA_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, guests: 2 });
    expect(hold).toMatchObject({ propertyId: VILLA_ID, totalUsdc: 150, depositUsdc: 45, feePaidUsdc: 0.01 });
    expect(mockDb.holds.get(hold.holdId)?.status).toBe('active');

    const booking = await api.createBooking({
      propertyId: VILLA_ID,
      checkIn: CHECK_IN,
      checkOut: CHECK_OUT,
      guests: 2,
      holdId: hold.holdId,
    });
    expect(booking.bookingId).toEqual(expect.any(String));
    expect(mockDb.reservations.get(booking.bookingId)?.guest_id).toBe('alice');
    expect(booking).toMatchObject({
      depositUsdc: 45,
      totalUsdc: 150,
      status: 'escrow_created',
      feePaidUsdc: 0.1,
      assetContract: TESTNET_USDC,
    });
    expect(booking.contractId).toMatch(/^C[A-Z2-7]{55}$/);
    expect(booking.unsignedXdr.length).toBeGreaterThan(0);
    expect(ledger.getFeesSpentUsdc()).toBe(0.11);

    // Stellar submission is external; the route, service and response are real.
    mockStellarSubmission.mockResolvedValueOnce({
      success: true,
      stage: 'confirmed',
      txHash: 'c'.repeat(64),
      escrowId: booking.contractId,
      action: 'fund',
      network: 'testnet',
    });
    const submitted = await api.submitSignedDeposit({
      bookingId: booking.bookingId,
      contractId: booking.contractId,
      signedXdr: 'AAAA-signed-by-agent',
      txHash: 'd'.repeat(64),
      amountUsdc: 45,
    });
    expect(submitted).toMatchObject({
      status: 'submitted',
      confirmation: 'confirmed',
      reservationStatus: 'escrow_created',
      txHash: 'c'.repeat(64),
    });
    expect(mockStellarSubmission).toHaveBeenCalledWith(
      expect.objectContaining({ signedXdr: 'AAAA-signed-by-agent', escrowId: booking.contractId })
    );
    expect(api.getBooking(booking.bookingId)?.status).toBe('submitted');

    const pending = await api.getBookingStatus(booking.bookingId);
    expect(pending).toMatchObject({ status: 'escrow_created', depositFunded: false, contractId: booking.contractId });

    // Only the backend poller marks the deposit funded.
    mockDb.reservations.get(booking.bookingId)!.status = 'funded';
    const funded = await api.getBookingStatus(booking.bookingId);
    expect(funded).toMatchObject({ status: 'funded', depositFunded: true });
    expect(api.getBooking(booking.bookingId)?.status).toBe('funded');
    expect(keypair.publicKey()).toMatch(/^G/);
  });

  it('passes one signed deposit XDR through the agent check and the real submit validation', async () => {
    const { api, ledger, keypair } = makeAgent('alice');
    const hold = await api.holdDates({ propertyId: VILLA_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, guests: 2 });
    const booking = await api.createBooking({
      propertyId: VILLA_ID,
      checkIn: CHECK_IN,
      checkOut: CHECK_OUT,
      guests: 2,
      holdId: hold.holdId,
    });

    // Trustless Work test mode issues a synthetic contract id; give the escrow
    // a real one so a real fund_escrow transaction can target it.
    const contractId = StrKey.encodeContract(randomBytes(32));
    const escrow = [...mockDb.escrows.values()].find((e) => e.contract_id === booking.contractId)!;
    escrow.contract_id = contractId;

    // The agent's own check: fund_escrow on this contract for the exact deposit.
    const signed = verifyAndSignDeposit({
      bookingId: booking.bookingId,
      unsignedXdr: buildUnsignedFundEscrowXdr({
        contractId,
        signerPublicKey: keypair.publicKey(),
        amountUsdc: booking.depositUsdc,
        network: 'testnet',
      }),
      expectedContractId: contractId,
      expectedAmountUsdc: booking.depositUsdc,
      network: 'testnet',
      expectedAssetContract: TESTNET_USDC,
      secretKey: keypair.secret(),
      ledger,
      humanConfirmed: true,
    });

    // The webhook's own check, run on exactly what the submit route hands to
    // Stellar submission; only the network round trip is faked.
    const { validateSignedXdr } = jest.requireActual(CONFIRMATION_SERVICE);
    const checks: Array<{ valid: boolean; error?: string }> = [];
    mockStellarSubmission.mockImplementationOnce(async (p: any) => {
      const check = validateSignedXdr(p.signedXdr, p.network, p.escrowId, p.action, p.expectedSourceAccounts);
      checks.push(check);
      return check.valid
        ? { success: true, stage: 'confirmed', txHash: signed.txHash, escrowId: p.escrowId, action: p.action, network: p.network }
        : { success: false, stage: 'xdr_issued', txHash: '', escrowId: p.escrowId, action: p.action, network: p.network, error: check.error };
    });

    const submitted = await api.submitSignedDeposit({
      bookingId: booking.bookingId,
      contractId,
      signedXdr: signed.signedXdr,
      txHash: signed.txHash,
      amountUsdc: signed.amountUsdc,
    });
    expect(checks).toEqual([{ valid: true, sourceAccount: keypair.publicKey() }]);
    expect(mockStellarSubmission).toHaveBeenCalledWith(
      expect.objectContaining({ escrowId: contractId, action: 'fund' })
    );
    expect(submitted).toMatchObject({ confirmation: 'confirmed', txHash: signed.txHash });
  });

  it('keeps a fee pending when the facilitator reply is lost', async () => {
    const { api, ledger } = makeAgent('alice');
    mockFacilitatorSettle.mockRejectedValueOnce(new Error('socket hang up'));

    await expect(
      api.holdDates({ propertyId: VILLA_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, guests: 2 })
    ).rejects.toThrow('hold_dates failed (503)');

    // The payment may be on chain: SafeTrust does not record it as failed...
    expect([...mockDb.settlements.values()].map((s) => s.status)).toEqual(['pending']);
    // ...and the agent keeps the fee counted until non-payment is established.
    const [pending] = ledger.getPendingFeeReservations();
    expect((await api.reconcilePendingFee(pending.id)).status).toBe('pending');
    expect(ledger.getFeesReservedUsdc()).toBe(0.01);
  });

  it('refuses a hold that does not match the requested booking before paying', async () => {
    const alice = makeAgent('alice');
    const hold = await alice.api.holdDates({ propertyId: VILLA_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, guests: 2 });
    const settlementsAfterHold = mockDb.settlements.size;

    // A hold this session placed is checked locally.
    await expect(
      alice.api.createBooking({ propertyId: BOOKED_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, guests: 2, holdId: hold.holdId })
    ).rejects.toThrow('does not match the requested booking');

    // A hold the session does not know (another session of the same account)
    // is checked by the webhook before the fee settles.
    const other = makeAgent('alice');
    await expect(
      other.api.createBooking({ propertyId: VILLA_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, guests: 3, holdId: hold.holdId })
    ).rejects.toThrow(/create_booking failed \(409\).*hold_terms_mismatch/);

    expect(mockDb.settlements.size).toBe(settlementsAfterHold);
    expect(mockDb.holds.get(hold.holdId)?.status).toBe('active');
    expect([...mockDb.reservations.values()].filter((r) => r.guest_id === 'alice')).toEqual([]);
    expect(alice.ledger.getFeesSpentUsdc()).toBe(0.01);
    expect(other.ledger.getFeesSpentUsdc()).toBe(0);
    expect(other.ledger.getFeesReservedUsdc()).toBe(0);

    // The matching request still converts the hold.
    const booking = await other.api.createBooking({
      propertyId: VILLA_ID,
      checkIn: CHECK_IN,
      checkOut: CHECK_OUT,
      guests: 2,
      holdId: hold.holdId,
    });
    expect(mockDb.reservations.get(booking.bookingId)?.booking_hold_id).toBe(hold.holdId);
  });

  it('does not count a second booking fee when the webhook returns the existing booking', async () => {
    const { api, ledger } = makeAgent('alice');
    const hold = await api.holdDates({ propertyId: VILLA_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, guests: 2 });
    const stay = { propertyId: VILLA_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, guests: 2, holdId: hold.holdId };

    const first = await api.createBooking(stay);
    expect(first.feePaidUsdc).toBe(0.1);
    expect(ledger.getFeesSpentUsdc()).toBe(0.11);
    const settled = mockDb.settlements.size;

    // The retry pays a new 402 challenge, but the webhook answers with the
    // converted hold's booking without settling that new proof.
    const again = await api.createBooking(stay);
    expect(again.bookingId).toBe(first.bookingId);
    expect(mockDb.settlements.size).toBe(settled);
    expect(again.feePaidUsdc).toBe(0);
    expect(ledger.getFeesSpentUsdc()).toBe(0.11);
    expect(ledger.getFeesReservedUsdc()).toBe(0);
    expect(ledger.getSummary().paidCalls).toHaveLength(2);
  });

  it('resumes a paid hold whose activation is pending with the same payment', async () => {
    const { api, ledger } = makeAgent('alice');
    // Every in-request activation attempt fails; the hold fee has settled.
    mockDb.failActivations = 3;
    const payments: string[] = [];
    mockFacilitatorSettle.mockImplementation(async (header: string) => {
      payments.push(header);
      return settledByFacilitator();
    });

    const hold = await api.holdDates({ propertyId: VILLA_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, guests: 2 });

    expect(mockDb.holds.size).toBe(1);
    expect(mockDb.holds.get(hold.holdId)?.status).toBe('active');
    expect(payments).toHaveLength(1);
    expect([...mockDb.settlements.values()].map((s) => [s.status, s.hold_id])).toEqual([
      ['settled', hold.holdId],
    ]);
    expect(hold.feePaidUsdc).toBe(0.01);
    expect(ledger.getFeesSpentUsdc()).toBe(0.01);
    expect(ledger.getFeesReservedUsdc()).toBe(0);
  });

  it('shows an unavailable property as unavailable', async () => {
    const { api } = makeAgent('alice');
    const quote = await api.checkAvailability({
      propertyId: BOOKED_ID,
      checkIn: CHECK_IN,
      checkOut: CHECK_OUT,
      guests: 2,
    });
    expect(quote.available).toBe(false);
  });

  it('refuses a booking whose deposit is above AGENT_MAX_DEPOSIT before paying or signing', async () => {
    const { api, ledger } = makeAgent('alice');
    await expect(
      api.createBooking({ propertyId: PRICEY_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, guests: 2 })
    ).rejects.toThrow(SpendingLimitError);
    expect(ledger.getFeesSpentUsdc()).toBe(0);
    expect(mockDb.settlements.size).toBe(0);
    expect(mockDb.reservations.size).toBe(1);
  });

  it('releases a hold through the real route', async () => {
    const { api } = makeAgent('alice');
    const hold = await api.holdDates({ propertyId: VILLA_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, guests: 2 });
    const released = await api.releaseHold({ holdId: hold.holdId });
    expect(released).toEqual({ holdId: hold.holdId, released: true, status: 'released' });
    expect(mockDb.holds.get(hold.holdId)?.status).toBe('released');
  });

  it('reads only the caller’s own fee settlement by proof hash', async () => {
    const alice = makeAgent('alice');
    const bob = makeAgent('bob');

    const response = await alice.api['payFetch'](`${baseUrl}/api/v1/bookings/hold`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer alice-token' },
      body: JSON.stringify({ property_id: VILLA_ID, check_in: CHECK_IN, check_out: CHECK_OUT, guests: 2 }),
    });
    expect(response.status).toBe(201);
    const paid = getPaymentRecordForResponse(response)!;
    const proofHash = alice.ledger.getFeeReservation(paid.id)?.proofHash;
    expect(proofHash).toMatch(/^[0-9a-f]{64}$/);

    // The hash the agent recorded is the one SafeTrust stored for that fee.
    const stored = [...mockDb.settlements.values()];
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ user_id: 'alice', proof_hash: proofHash, status: 'settled' });

    expect(await alice.api.getFeeSettlementStatus(proofHash!)).toBe('settled');
    // Bob gets the same answer as for an unknown proof.
    expect(await bob.api.getFeeSettlementStatus(proofHash!)).toBe('unknown');
    const bobRaw = await fetch(`${baseUrl}/api/v1/payments/settlements/${proofHash}`, {
      headers: { Authorization: 'Bearer bob-token' },
    });
    const unknownRaw = await fetch(
      `${baseUrl}/api/v1/payments/settlements/${paymentProofHash('never-sent')}`,
      { headers: { Authorization: 'Bearer bob-token' } }
    );
    expect(bobRaw.status).toBe(404);
    expect(unknownRaw.status).toBe(404);
    const withoutRequestId = async (res: Response) => {
      const { requestId: _requestId, ...body } = (await res.json()) as Record<string, unknown>;
      return body;
    };
    expect(await withoutRequestId(bobRaw)).toEqual(await withoutRequestId(unknownRaw));

    // reconcile_fee_reservation reads the same endpoint for an ambiguous fee.
    const requirement = {
      scheme: 'exact',
      network: 'stellar:testnet',
      maxAmountRequired: 0.01,
      asset: { code: 'USDC', contract: TESTNET_USDC },
      pay_to: PLATFORM_WALLET,
    };
    const aliceFee = alice.ledger.reserveFeePayment(requirement, `${baseUrl}/api/v1/bookings/hold`);
    alice.ledger.setFeeReservationProofHash(aliceFee.id, proofHash!);
    alice.ledger.markFeeReservationPendingReconciliation(aliceFee.id);
    expect((await alice.api.reconcilePendingFee(aliceFee.id)).status).toBe('settled');

    const bobFee = bob.ledger.reserveFeePayment(requirement, `${baseUrl}/api/v1/bookings/hold`);
    bob.ledger.setFeeReservationProofHash(bobFee.id, proofHash!);
    bob.ledger.markFeeReservationPendingReconciliation(bobFee.id);
    expect((await bob.api.reconcilePendingFee(bobFee.id)).status).toBe('pending');
  });
});

describe('sign-in with only a wallet (issue #923)', () => {
  const realFetch = globalThis.fetch;

  /** Horizon and Google are external; every SafeTrust call reaches the real app. */
  beforeEach(() => {
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.hostname === 'horizon-testnet.stellar.org') {
        const key = url.pathname.split('/').pop();
        return Response.json({
          thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
          signers: [{ key, weight: 1 }],
        });
      }
      if (url.hostname === 'identitytoolkit.googleapis.com') {
        expect(url.searchParams.get('key')).toBe('contract-web-api-key');
        const { token } = JSON.parse(String(init?.body));
        return Response.json({
          idToken: `${token.replace('custom:', '')}-token`,
          refreshToken: 'refresh',
          expiresIn: '3600',
        });
      }
      return realFetch(input, init);
    }) as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = realFetch; });

  it('lets an agent with a new wallet reach the 402 challenge of the hold route', async () => {
    seedApartments();
    const keypair = Keypair.random();
    const paid: number[] = [];
    const api = new SafeTrustApiClient({
      baseUrl,
      ledger: makeAgent('unused').ledger,
      secretKey: keypair.secret(),
      sessionToken: '',
      baseFetch: (input, init) => globalThis.fetch(input, init),
      // Stop at the challenge: this test is about the session, not the payment.
      paymentFetch: async (input, init) => {
        const response = await globalThis.fetch(input, init as RequestInit);
        paid.push(response.status);
        return response;
      },
    });

    const stay = { checkIn: CHECK_IN, checkOut: CHECK_OUT, guests: 2 };
    const quote = await api.checkAvailability({ propertyId: VILLA_ID, ...stay });
    expect(quote.available).toBe(true);
    await expect(api.holdDates({ propertyId: VILLA_ID, ...stay })).rejects.toThrow('(402)');

    expect(paid).toEqual([402]);
    expect([...mockDb.roles.values()]).toEqual([['guest']]);
    expect([...mockDb.wallets.values()]).toContain(keypair.publicKey());
    expect(mockDb.unhandled).toEqual([]);
  });

  it('records its hold and booking as made by the agent, and funds the deposit itself (#942)', async () => {
    seedApartments();
    const { api, keypair } = makeAgent(null);
    const stay = { propertyId: VILLA_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, guests: 2 };
    const origin = { created_via: 'agent', agent_wallet: keypair.publicKey() };

    const hold = await api.holdDates(stay);
    expect(mockDb.holds.get(hold.holdId)).toMatchObject(origin);

    const booking = await api.createBooking({ ...stay, holdId: hold.holdId });
    expect(mockDb.reservations.get(booking.bookingId)).toMatchObject(origin);

    mockStellarSubmission.mockResolvedValue({ success: true, stage: 'confirmed', txHash: 'tx-1' });
    await api.submitSignedDeposit({
      bookingId: booking.bookingId,
      contractId: booking.contractId,
      signedXdr: 'signed',
      txHash: 'tx-1',
      amountUsdc: booking.depositUsdc,
    });
    expect(mockStellarSubmission).toHaveBeenCalledTimes(1);
  });

  it('records a Firebase user session as web', async () => {
    seedApartments();
    const { api } = makeAgent('alice');
    const hold = await api.holdDates({ propertyId: VILLA_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, guests: 2 });
    expect(mockDb.holds.get(hold.holdId)).toMatchObject({ created_via: 'web', agent_wallet: null });
  });
});
