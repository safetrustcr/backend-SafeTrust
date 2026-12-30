import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ApiContractError, DEFAULT_SAFETRUST_API_URL, SafeTrustApiClient } from '../api';
import { buildUnsignedFundEscrowXdr } from '../deposit';
import {
  SpendingLedger,
  SpendingLimitError,
  createPaymentFetch,
  getDefaultUsdcContract,
  paymentProofHash,
} from '../payments';
import { createBookingAgentServer } from '../server';
import {
  TEST_SESSION_TOKEN,
  availabilityBody,
  bookingBody,
  holdBody,
  jsonResponse,
  searchBody,
} from './helpers/backend-contract';

// Plain @x402/express-style challenge: standard PAYMENT-REQUIRED header, no
// SafeTrust fields (the client reads this since #965).
function standard402Response(challenge: unknown): Response {
  const body = JSON.stringify(challenge);
  return new Response(body, {
    status: 402,
    headers: {
      'Content-Type': 'application/json',
      'PAYMENT-REQUIRED': Buffer.from(body, 'utf8').toString('base64'),
    },
  });
}

const PLATFORM_WALLET = 'GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57';
const TESTNET_USDC = getDefaultUsdcContract('testnet');
/** 0.01 USDC hold fee, in the asset's 7-decimal base units. */
const TESTNET_HOLD_CHALLENGE = {
  error: 'Payment Required',
  x402Version: 2,
  accepts: [
    {
      scheme: 'exact',
      network: 'stellar:testnet',
      amount: '100000',
      asset: TESTNET_USDC,
      payTo: PLATFORM_WALLET,
      maxTimeoutSeconds: 60,
      extra: { areFeesSponsored: true },
    },
  ],
};
const BASE_URL = 'https://testnet.safetrust.local';

function makeLedger(): SpendingLedger {
  return new SpendingLedger({
    maxFeePerCallUsdc: 0.1,
    feeBudgetUsdc: 0.5,
    maxDepositUsdc: 50,
    network: 'testnet',
    expectedPayTo: PLATFORM_WALLET,
    expectedAssetContract: TESTNET_USDC,
  });
}

function urlOf(input: Parameters<typeof globalThis.fetch>[0]): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
}

describe('SafeTrustApiClient contract with the webhook', () => {
  const originalUrl = process.env.SAFETRUST_API_URL;
  const originalToken = process.env.SAFETRUST_API_TOKEN;

  afterEach(() => {
    if (originalUrl === undefined) delete process.env.SAFETRUST_API_URL;
    else process.env.SAFETRUST_API_URL = originalUrl;
    if (originalToken === undefined) delete process.env.SAFETRUST_API_TOKEN;
    else process.env.SAFETRUST_API_TOKEN = originalToken;
  });

  it('defaults to the webhook on port 3000', async () => {
    delete process.env.SAFETRUST_API_URL;
    const urls: string[] = [];
    const api = new SafeTrustApiClient({
      ledger: makeLedger(),
      secretKey: Keypair.random().secret(),
      sessionToken: TEST_SESSION_TOKEN,
      baseFetch: async (input) => {
        urls.push(urlOf(input));
        return jsonResponse(searchBody([]));
      },
    });

    await api.searchProperties({ checkIn: '2026-12-15', checkOut: '2026-12-18', guests: 2 });
    expect(DEFAULT_SAFETRUST_API_URL).toBe('http://localhost:3000');
    expect(urls[0].startsWith('http://localhost:3000/api/v1/properties/search?')).toBe(true);
  });

  it('signs in with the wallet when there is no token, and never invents one', async () => {
    delete process.env.SAFETRUST_API_TOKEN;
    const urls: string[] = [];
    const baseFetch = jest.fn(async (input: Parameters<typeof globalThis.fetch>[0]) => {
      urls.push(urlOf(input));
      return new Response(JSON.stringify({ code: 'wallet_belongs_to_account' }), { status: 409 });
    });
    const api = new SafeTrustApiClient({
      baseUrl: BASE_URL,
      ledger: makeLedger(),
      secretKey: Keypair.random().secret(),
      baseFetch,
    });

    await expect(
      api.searchProperties({ checkIn: '2026-12-15', checkOut: '2026-12-18', guests: 2 })
    ).rejects.toThrow('wallet_belongs_to_account');
    expect(urls).toEqual([`${BASE_URL}/api/auth/wallet-session/challenge`]);
  });

  it('reports a deposit as not submitted when signing in fails first', async () => {
    delete process.env.SAFETRUST_API_TOKEN;
    const api = new SafeTrustApiClient({
      baseUrl: BASE_URL,
      ledger: makeLedger(),
      secretKey: Keypair.random().secret(),
      baseFetch: async () => { throw new TypeError('fetch failed'); },
    });

    await expect(
      api.submitSignedDeposit({ bookingId: 'b1', contractId: 'c1', signedXdr: 'x', txHash: 't', amountUsdc: 1 })
    ).rejects.toMatchObject({ name: 'DepositSubmissionError', definitive: true });
  });

  it('sends only the search filters the backend supports, with its parameter names', async () => {
    let requested: URL | undefined;
    let auth: string | null = null;
    const api = new SafeTrustApiClient({
      baseUrl: BASE_URL,
      ledger: makeLedger(),
      secretKey: Keypair.random().secret(),
      sessionToken: TEST_SESSION_TOKEN,
      baseFetch: async (input, init) => {
        requested = new URL(urlOf(input));
        auth = new Headers(init?.headers).get('Authorization');
        return jsonResponse(searchBody([{ id: 'p1', name: 'Villa' }]));
      },
    });

    await api.searchProperties({
      checkIn: '2026-12-15',
      checkOut: '2026-12-18',
      guests: 3,
      location: 'Arenal',
      minBedrooms: 2,
      maxPrice: 120.5,
      page: 2,
      limit: 10,
    });

    expect(requested?.pathname).toBe('/api/v1/properties/search');
    expect(Object.fromEntries(requested!.searchParams)).toEqual({
      check_in: '2026-12-15',
      check_out: '2026-12-18',
      guests: '3',
      location: 'Arenal',
      min_bedrooms: '2',
      max_price: '120.50',
      page: '2',
      limit: '10',
    });
    expect(auth).toBe(`Bearer ${TEST_SESSION_TOKEN}`);

    await expect(
      api.searchProperties({
        checkIn: '2026-12-15',
        checkOut: '2026-12-18',
        guests: 3,
        maxPrice: 10.005,
      })
    ).rejects.toThrow('max_price supports at most two decimals');
  });

  it('reads the backend field names and keeps unavailable properties unavailable', async () => {
    const api = new SafeTrustApiClient({
      baseUrl: BASE_URL,
      ledger: makeLedger(),
      secretKey: Keypair.random().secret(),
      sessionToken: TEST_SESSION_TOKEN,
      baseFetch: async (input) => {
        const url = urlOf(input);
        if (url.includes('/availability')) {
          return jsonResponse(availabilityBody({ propertyId: 'p2', available: false, deposit: '30.00' }));
        }
        return jsonResponse(
          searchBody([
            { id: 'p1', name: 'Open Villa', nightlyPrice: '55.00', total: '165.00', deposit: '40.00' },
            { id: 'p2', name: 'Booked Villa', available: false },
          ])
        );
      },
    });

    const result = await api.searchProperties({ checkIn: '2026-12-15', checkOut: '2026-12-18', guests: 2 });
    expect(result.properties[0]).toMatchObject({
      id: 'p1',
      available: true,
      nightlyPriceUsdc: 55,
      totalUsdc: 165,
      depositUsdc: 40,
    });
    expect(result.properties[1].available).toBe(false);

    const quote = await api.checkAvailability({
      propertyId: 'p2',
      checkIn: '2026-12-15',
      checkOut: '2026-12-18',
      guests: 2,
    });
    expect(quote).toMatchObject({ available: false, depositUsdc: 30, propertyName: 'Booked Villa' });
  });

  it('keeps every listing whatever JSON its stored address holds', async () => {
    const api = new SafeTrustApiClient({
      baseUrl: BASE_URL,
      ledger: makeLedger(),
      secretKey: Keypair.random().secret(),
      sessionToken: TEST_SESSION_TOKEN,
      baseFetch: async () =>
        jsonResponse(
          searchBody([
            { id: 'p1', name: 'Object', address: { city: 'La Fortuna' } },
            { id: 'p2', name: 'Text', address: 'Monteverde, CR' },
            { id: 'p3', name: 'Array', address: ['Calle 1', 'Tamarindo'] },
            { id: 'p4', name: 'Null', address: null },
          ])
        ),
    });

    const result = await api.searchProperties({ checkIn: '2026-12-15', checkOut: '2026-12-18', guests: 2 });
    expect(result.properties.map((p) => p.address)).toEqual([
      { city: 'La Fortuna' },
      'Monteverde, CR',
      ['Calle 1', 'Tamarindo'],
      null,
    ]);
  });

  it('fails on a missing required field instead of falling back', async () => {
    const legacy = {
      properties: [{ id: 'p1', name: 'Villa', price: 50, is_available: true, bedrooms: 2 }],
      total: 1,
    };
    const api = new SafeTrustApiClient({
      baseUrl: BASE_URL,
      ledger: makeLedger(),
      secretKey: Keypair.random().secret(),
      sessionToken: TEST_SESSION_TOKEN,
      baseFetch: async () => jsonResponse(legacy),
    });

    await expect(
      api.searchProperties({ checkIn: '2026-12-15', checkOut: '2026-12-18', guests: 2 })
    ).rejects.toThrow(ApiContractError);
  });

  it('refuses a booking whose returned deposit is above AGENT_MAX_DEPOSIT before signing', async () => {
    const kp = Keypair.random();
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 71));
    const submitCalls: string[] = [];
    const baseFetch: typeof globalThis.fetch = async (input) => {
      const url = urlOf(input);
      if (url.includes('/availability')) {
        // The quote is within the limit; the booking route returns more.
        return jsonResponse(availabilityBody({ propertyId: 'p1', deposit: '45.00' }));
      }
      if (url.endsWith('/api/v1/bookings')) {
        return jsonResponse(
          bookingBody({
            reservationId: 'res_over',
            contractId,
            deposit: '75.00',
            unsignedXdr: buildUnsignedFundEscrowXdr({
              contractId,
              signerPublicKey: kp.publicKey(),
              amountUsdc: 75,
              network: 'testnet',
            }),
          }),
          201
        );
      }
      if (url.includes('/submit')) {
        submitCalls.push(url);
        return jsonResponse({ error: 'should not be called' }, 500);
      }
      return jsonResponse({ error: 'unexpected' }, 404);
    };

    const { server, api, ledger } = createBookingAgentServer({
      secretKey: kp.secret(),
      apiBaseUrl: BASE_URL,
      sessionToken: TEST_SESSION_TOKEN,
      baseFetch,
      allowFallbackConfirmation: true,
      spendingConfig: {
        maxFeePerCallUsdc: 0.1,
        feeBudgetUsdc: 0.5,
        maxDepositUsdc: 50,
        network: 'testnet',
        expectedPayTo: PLATFORM_WALLET,
        expectedAssetContract: TESTNET_USDC,
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'cap-client', version: '1.0.0' }, { capabilities: {} });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const booked = await client.callTool({
      name: 'create_booking',
      arguments: { property_id: 'p1', check_in: '2026-12-15', check_out: '2026-12-18', guests: 2 },
    });
    expect(booked.isError).toBe(true);
    const bookedText = (booked as { content: Array<{ text: string }> }).content[0].text;
    expect(bookedText).toContain('DEPOSIT_LIMIT_EXCEEDED');
    expect(bookedText).toContain('res_over');
    expect(api.getBooking('res_over')?.depositUsdc).toBe(75);

    for (const name of ['prepare_deposit', 'fund_deposit']) {
      const out = await client.callTool({ name, arguments: { booking_id: 'res_over' } });
      expect(out.isError).toBe(true);
      expect((out as { content: Array<{ text: string }> }).content[0].text).toContain(
        'DEPOSIT_LIMIT_EXCEEDED'
      );
    }
    expect(submitCalls).toEqual([]);
    expect(ledger.getDepositsLockedUsdc()).toBe(0);

    await client.close();
  });

  it('refreshes a search quote before refusing a booking on the deposit cap', async () => {
    const kp = Keypair.random();
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 74));
    let currentDeposit = '60.00';
    const calls: string[] = [];
    const api = new SafeTrustApiClient({
      baseUrl: BASE_URL,
      ledger: makeLedger(),
      secretKey: kp.secret(),
      sessionToken: TEST_SESSION_TOKEN,
      baseFetch: async (input) => {
        const url = new URL(urlOf(input));
        calls.push(url.pathname);
        if (url.pathname === '/api/v1/properties/search') {
          return jsonResponse(searchBody([{ id: 'p1', name: 'Villa', deposit: currentDeposit }]));
        }
        if (url.pathname.endsWith('/availability')) {
          return jsonResponse(availabilityBody({ propertyId: 'p1', deposit: currentDeposit }));
        }
        if (url.pathname === '/api/v1/bookings') {
          return jsonResponse(
            bookingBody({ reservationId: 'res_fresh', contractId, deposit: currentDeposit, unsignedXdr: 'AAAA' }),
            201
          );
        }
        return jsonResponse({ error: 'unexpected' }, 404);
      },
    });
    const stay = { propertyId: 'p1', checkIn: '2026-12-15', checkOut: '2026-12-18', guests: 2 };

    // Searched at 60 USDC, over the 50 USDC cap.
    await api.searchProperties({ checkIn: stay.checkIn, checkOut: stay.checkOut, guests: stay.guests });

    // Still 60 when re-quoted: refused before the paid route is called.
    await expect(api.createBooking(stay)).rejects.toThrow(SpendingLimitError);
    expect(calls).toEqual(['/api/v1/properties/search', '/api/v1/properties/p1/availability']);

    // The host lowers it to 45: the booking goes through on the current quote.
    currentDeposit = '45.00';
    calls.length = 0;
    const booking = await api.createBooking(stay);
    expect(booking.depositUsdc).toBe(45);
    expect(calls).toEqual(['/api/v1/properties/p1/availability', '/api/v1/bookings']);
  });

  it('reports a deposit accepted with 202 as submitted, pending confirmation', async () => {
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 72));
    const api = new SafeTrustApiClient({
      baseUrl: BASE_URL,
      ledger: makeLedger(),
      secretKey: Keypair.random().secret(),
      sessionToken: TEST_SESSION_TOKEN,
      baseFetch: async (_input, init) => {
        expect(JSON.parse(String(init?.body))).toEqual({ signed_xdr: 'signed-xdr' });
        return jsonResponse(
          {
            success: false,
            reservation_id: 'res_1',
            contract_id: contractId,
            stage: 'pending_confirmation',
            status: 'escrow_created',
          },
          202
        );
      },
    });

    const result = await api.submitSignedDeposit({
      bookingId: 'res_1',
      contractId,
      signedXdr: 'signed-xdr',
      txHash: 'e'.repeat(64),
      amountUsdc: 45,
    });
    expect(result).toMatchObject({
      status: 'submitted',
      confirmation: 'pending',
      reservationStatus: 'escrow_created',
      txHash: 'e'.repeat(64),
    });
  });

  it('reconciles a pending fee by the hash of the payment proof it sent', async () => {
    const kp = Keypair.random();
    const ledger = makeLedger();
    let sentProof = '';
    let settlementStatus: 'settled' | 'failed' | 'pending' | 'missing' = 'pending';
    const lookedUp: string[] = [];

    const baseFetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === '/api/v1/bookings/hold') {
        const proof = request.headers.get('PAYMENT-SIGNATURE');
        if (!proof) {
          return standard402Response(TESTNET_HOLD_CHALLENGE);
        }
        sentProof = proof;
        // Ambiguous outcome: the fee may or may not have settled.
        return jsonResponse({ error: 'Service Unavailable' }, 503);
      }
      if (url.pathname.startsWith('/api/v1/payments/settlements/')) {
        const hash = url.pathname.split('/').pop()!;
        lookedUp.push(hash);
        if (settlementStatus === 'missing') return jsonResponse({ error: 'Settlement not found' }, 404);
        return jsonResponse({
          proof_hash: hash,
          purpose: 'hold_fee',
          status: settlementStatus,
          amount_usdc: '0.0100000',
          network: 'stellar:testnet',
          tx_hash: settlementStatus === 'settled' ? 'f'.repeat(64) : null,
          hold_id: null,
          reservation_id: null,
          updated_at: '2026-12-01T10:00:00.000Z',
        });
      }
      return jsonResponse({ error: 'unexpected' }, 404);
    };

    const api = new SafeTrustApiClient({
      baseUrl: BASE_URL,
      ledger,
      secretKey: kp.secret(),
      sessionToken: TEST_SESSION_TOKEN,
      baseFetch,
      paymentFetch: createPaymentFetch({
        baseFetch,
        ledger,
        signerOrSecret: kp.secret(),
        schemeClient: {
          scheme: 'exact',
          createPaymentPayload: async (x402Version: number) => ({
            x402Version,
            payload: { transaction: 'signed-proof' },
          }),
        },
      }),
    });

    await expect(
      api.holdDates({ propertyId: 'p1', checkIn: '2026-12-15', checkOut: '2026-12-18', guests: 2 })
    ).rejects.toThrow('hold_dates failed (503)');

    const [pending] = ledger.getPendingFeeReservations();
    expect(pending.proofHash).toBe(paymentProofHash(sentProof.trim()));

    for (const [status, expected] of [
      ['pending', 'pending'],
      ['missing', 'pending'],
      ['settled', 'settled'],
    ] as const) {
      settlementStatus = status;
      const result = await api.reconcilePendingFee(pending.id);
      expect(result.status).toBe(expected);
    }
    expect(new Set(lookedUp)).toEqual(new Set([pending.proofHash]));
    expect(ledger.getFeesSpentUsdc()).toBe(0.01);
  });

  it('keeps a fee pending when a 2xx paid call cannot confirm its proof settled', async () => {
    const kp = Keypair.random();
    const ledger = makeLedger();
    const baseFetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === '/api/v1/bookings/hold') {
        if (!request.headers.get('PAYMENT-SIGNATURE')) {
          return standard402Response(TESTNET_HOLD_CHALLENGE);
        }
        return jsonResponse(holdBody({ holdId: 'h1' }), 201);
      }
      if (url.pathname.startsWith('/api/v1/payments/settlements/')) {
        return jsonResponse({ error: 'Service Unavailable' }, 503);
      }
      return jsonResponse({ error: 'unexpected' }, 404);
    };
    // The client's own default payment fetch, with a scheme that signs locally.
    let api: SafeTrustApiClient;
    api = new SafeTrustApiClient({
      baseUrl: BASE_URL,
      ledger,
      secretKey: kp.secret(),
      sessionToken: TEST_SESSION_TOKEN,
      baseFetch,
      paymentFetch: createPaymentFetch({
        baseFetch,
        ledger,
        signerOrSecret: kp.secret(),
        schemeClient: {
          scheme: 'exact',
          createPaymentPayload: async (x402Version: number) => ({
            x402Version,
            payload: { transaction: 'signed-proof' },
          }),
        },
        confirmSettlement: (hash) => api.getCompletedFeeSettlementStatus(hash),
      }),
    });

    const hold = await api.holdDates({ propertyId: 'p1', checkIn: '2026-12-15', checkOut: '2026-12-18', guests: 2 });
    expect(hold.feePaidUsdc).toBe(0);
    expect(ledger.getFeesSpentUsdc()).toBe(0);
    expect(ledger.getPendingFeeReservations()).toHaveLength(1);
    expect(ledger.getFeesReservedUsdc()).toBe(0.01);
  });

  it('releases a pending fee when its settlement failed', async () => {
    const ledger = makeLedger();
    const api = new SafeTrustApiClient({
      baseUrl: BASE_URL,
      ledger,
      secretKey: Keypair.random().secret(),
      sessionToken: TEST_SESSION_TOKEN,
      baseFetch: async (input) =>
        jsonResponse({
          proof_hash: new URL(urlOf(input)).pathname.split('/').pop(),
          purpose: 'booking_fee',
          status: 'failed',
          amount_usdc: '0.1000000',
          network: 'stellar:testnet',
          tx_hash: null,
          hold_id: null,
          reservation_id: null,
          updated_at: '2026-12-01T10:00:00.000Z',
        }),
    });
    const fee = ledger.reserveFeePayment(
      {
        scheme: 'exact',
        network: 'stellar:testnet',
        maxAmountRequired: 0.1,
        asset: { code: 'USDC', contract: TESTNET_USDC },
        pay_to: PLATFORM_WALLET,
      },
      `${BASE_URL}/api/v1/bookings`
    );
    ledger.setFeeReservationProofHash(fee.id, 'a'.repeat(64));
    ledger.markFeeReservationPendingReconciliation(fee.id);

    expect((await api.reconcilePendingFee(fee.id)).status).toBe('released');
    expect(ledger.getFeesReservedUsdc()).toBe(0);
  });

  it('rejects an over-precise deposit string before converting it', async () => {
    const api = new SafeTrustApiClient({
      baseUrl: BASE_URL,
      ledger: makeLedger(),
      secretKey: Keypair.random().secret(),
      sessionToken: TEST_SESSION_TOKEN,
      baseFetch: async (input) => {
        const url = urlOf(input);
        if (url.includes('/availability')) {
          return jsonResponse(availabilityBody({ propertyId: 'p1', deposit: '45.00' }));
        }
        return jsonResponse(
          bookingBody({
            reservationId: 'res_precise',
            contractId: StrKey.encodeContract(Buffer.alloc(32, 73)),
            deposit: '45.99999999999999999',
            unsignedXdr: 'AAAA',
          }),
          201
        );
      },
    });

    await expect(
      api.createBooking({ propertyId: 'p1', checkIn: '2026-12-15', checkOut: '2026-12-18', guests: 2 })
    ).rejects.toThrow(SpendingLimitError);
  });
});
