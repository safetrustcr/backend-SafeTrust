import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { buildUnsignedFundEscrowXdr, verifyAndSignDeposit } from './deposit';
import {
  SpendingLedger,
  createPaymentFetch,
  loadSpendingConfigFromEnv,
  type AgentSpendingConfig,
} from './payments';
import { SafeTrustApiClient } from './api';

// Plain @x402/express-style challenge: standard PAYMENT-REQUIRED header, no SafeTrust fields.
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

export interface RunMockTranscriptOptions {
  /** Optional fixed Stellar secret key (defaults to STELLAR_SECRET_KEY env var or random testnet key) */
  secretKey?: string;
  /** Optional fixed spending config (defaults to loadSpendingConfigFromEnv with testnet) */
  spendingConfig?: AgentSpendingConfig;
}

/**
 * Runs an offline simulated booking-flow transcript using Stellar testnet XDR
 * verification/signing with an in-memory mock of the SafeTrust webhook routes and
 * mock x402 scheme client. Does not contact a live SafeTrust backend.
 */
export async function runMockTranscript(
  options: RunMockTranscriptOptions = {}
): Promise<string[]> {
  const lines: string[] = [];
  const kp = options.secretKey
    ? Keypair.fromSecret(options.secretKey.trim())
    : process.env.STELLAR_SECRET_KEY
      ? Keypair.fromSecret(process.env.STELLAR_SECRET_KEY.trim())
      : Keypair.random();
  const secretKey = kp.secret();
  const config =
    options.spendingConfig ??
    loadSpendingConfigFromEnv({
      ...process.env,
      STELLAR_NETWORK: 'testnet',
    });
  const ledger = new SpendingLedger(config);

  const contractId = StrKey.encodeContract(Buffer.alloc(32, 7));
  // Shapes below follow the webhook routes (webhook/src/routes/v1/**,
  // webhook/src/routes/reservations/get.handler.ts) so the demo exercises the
  // same contract the real backend serves.
  const propertyId = '550e8400-e29b-41d4-a716-446655440001';
  const propertyName = 'Villa Arenal Vista';
  const checkIn = '2026-12-15';
  const checkOut = '2026-12-18';
  const guests = 4;
  const nightlyPrice = '50.00';
  const totalPrice = '150.00';
  const deposit = '45.00';
  const holdId = '7f9c2a10-4b1d-4c3e-9a55-1c2d3e4f5a6b';
  const bookingId = '3b8e1f20-6c7d-4e8f-9a01-b2c3d4e5f6a7';
  const holdExpiresAt = '2026-12-01T14:32:00.000Z';

  const unsignedXdr = buildUnsignedFundEscrowXdr({
    contractId,
    signerPublicKey: kp.publicKey(),
    amountUsdc: Number(deposit),
    network: 'testnet',
    assetContract: config.expectedAssetContract,
  });

  let holdPaid = false;
  let bookingPaid = false;
  let reservationStatus = 'escrow_created';

  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  // Same challenge requireX402Payment answers with (x402-payment.middleware.ts).
  // Plain @x402/express-style challenge; `amount` is in the asset's base
  // units (7 decimals), so '100000' is 0.01 USDC.
  const paymentRequired = (amount: string): Response =>
    standard402Response({
      error: 'Payment Required',
      x402Version: 2,
      accepts: [
        {
          scheme: 'exact',
          network: 'stellar:testnet',
          amount,
          asset: config.expectedAssetContract,
          payTo: config.expectedPayTo,
          maxTimeoutSeconds: 60,
          extra: { areFeesSponsored: true },
        },
      ],
    });

  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const hasPayment =
      request.headers.has('PAYMENT-SIGNATURE');

    if (request.headers.get('Authorization') !== 'Bearer demo-firebase-id-token') {
      return json({ error: 'Unauthorized', message: 'Invalid or expired token' }, 401);
    }

    if (method === 'GET' && url.pathname === '/api/v1/properties/search') {
      return json({
        properties: [
          {
            id: propertyId,
            name: propertyName,
            description: 'Lake-view villa near Arenal',
            address: { city: 'La Fortuna', country: 'CR' },
            bedrooms: 3,
            max_guests: 6,
            available: true,
            nights: 3,
            nightly_price: nightlyPrice,
            total: totalPrice,
            deposit,
            asset: 'USDC',
          },
          {
            id: '550e8400-e29b-41d4-a716-446655440002',
            name: 'Monteverde Eco Lodge',
            description: null,
            address: 'Monteverde, CR',
            bedrooms: 2,
            max_guests: 4,
            available: false,
            nights: 3,
            nightly_price: '40.00',
            total: '120.00',
            deposit: '35.00',
            asset: 'USDC',
          },
        ],
        page: 1,
        limit: 20,
        has_more: false,
      });
    }

    if (method === 'GET' && url.pathname === `/api/v1/properties/${propertyId}/availability`) {
      return json({
        property_id: propertyId,
        available: true,
        nights: 3,
        nightly_price: nightlyPrice,
        total: totalPrice,
        deposit,
        asset: 'USDC',
      });
    }

    if (method === 'POST' && url.pathname === '/api/v1/bookings/hold') {
      if (!hasPayment) return paymentRequired('100000');
      holdPaid = true;
      return json(
        {
          hold_id: holdId,
          expires_at: holdExpiresAt,
          quote: { total: totalPrice, deposit, asset: 'USDC' },
        },
        201
      );
    }

    if (method === 'POST' && url.pathname === '/api/v1/bookings') {
      if (!hasPayment) return paymentRequired('1000000');
      bookingPaid = true;
      return json(
        {
          reservation_id: bookingId,
          contract_id: contractId,
          deposit,
          asset: 'USDC',
          unsigned_xdr: unsignedXdr,
        },
        201
      );
    }

    if (method === 'POST' && url.pathname === `/api/v1/bookings/${bookingId}/submit`) {
      const body = (await request.json()) as { signed_xdr?: unknown };
      if (typeof body.signed_xdr !== 'string' || body.signed_xdr.length === 0) {
        return json({ error: 'signed_xdr is required and must be a string' }, 400);
      }
      return json({
        success: true,
        reservation_id: bookingId,
        contract_id: contractId,
        tx_hash: 'a'.repeat(64),
        status: reservationStatus,
      });
    }

    if (method === 'GET' && url.pathname === `/api/reservations/${bookingId}`) {
      return json({
        id: bookingId,
        status: reservationStatus,
        checkIn: `${checkIn}T00:00:00.000Z`,
        checkOut: `${checkOut}T00:00:00.000Z`,
        amount: totalPrice,
        asset: 'USDC',
        apartment: { id: propertyId, name: propertyName },
        contractId,
        party: 'guest',
        allowedActions: ['view', 'view_contract', 'cancel'],
      });
    }

    return json({ error: 'Not Found' }, 404);
  };

  const mockSchemeClient = {
    scheme: 'exact',
    async createPaymentPayload(x402Version: number) {
      return {
        x402Version,
        payload: {
          transaction: 'signed_testnet_x402_auth_entry',
        },
      };
    },
  };

  const api = new SafeTrustApiClient({
    baseUrl: 'https://testnet.safetrust.local',
    ledger,
    secretKey,
    sessionToken: 'demo-firebase-id-token',
    baseFetch: mockFetch,
    paymentFetch: createPaymentFetch({
      baseFetch: mockFetch,
      ledger,
      signerOrSecret: secretKey,
      schemeClient: mockSchemeClient,
    }),
  });

  const searchRes = await api.searchProperties({ checkIn, checkOut, guests, minBedrooms: 2 });
  const availableCount = searchRes.properties.filter((p) => p.available).length;
  lines.push(
    `search_properties   FREE (session)  ${searchRes.properties.length} found, ${availableCount} available`
  );

  const avail = await api.checkAvailability({ propertyId, checkIn, checkOut, guests });
  lines.push(
    `check_availability  FREE (session)  ${avail.propertyName}: ${avail.totalUsdc.toFixed(2)} total, ${avail.depositUsdc.toFixed(2)} deposit`
  );

  const hold = await api.holdDates({ propertyId, checkIn, checkOut, guests });
  lines.push(
    `hold_dates          ${hold.feePaidUsdc.toFixed(2)} USDC x402  held until ${hold.heldUntilFormatted}`
  );

  lines.push(
    `? "Book ${propertyName} and lock ${Number(deposit).toFixed(2)} USDC in escrow?" -> user: yes`
  );

  const booking = await api.createBooking({
    propertyId,
    checkIn,
    checkOut,
    guests,
    holdId: hold.holdId,
  });
  lines.push(
    `create_booking      ${booking.feePaidUsdc.toFixed(2)} USDC x402  escrow created`
  );

  const signed = verifyAndSignDeposit({
    bookingId: booking.bookingId,
    unsignedXdr: booking.unsignedXdr,
    expectedContractId: booking.contractId,
    expectedAmountUsdc: booking.depositUsdc,
    network: 'testnet',
    expectedAssetContract: booking.assetContract,
    secretKey,
    ledger,
    humanConfirmed: true,
  });
  const submitted = await api.submitSignedDeposit({
    bookingId: signed.bookingId,
    contractId: signed.contractId,
    signedXdr: signed.signedXdr,
    txHash: signed.txHash,
    amountUsdc: signed.amountUsdc,
  });
  ledger.recordDeposit({
    bookingId: signed.bookingId,
    contractId: signed.contractId,
    amountUsdc: signed.amountUsdc,
    assetContract: signed.assetContract ?? undefined,
    txHash: signed.txHash,
  });
  lines.push(
    `fund_deposit        ${signed.amountUsdc.toFixed(2)} USDC     ${submitted.status}, signed by your wallet -> escrow contract`
  );

  // The backend poller marks the reservation funded once the deposit lands.
  reservationStatus = 'funded';
  const status = await api.getBookingStatus(booking.bookingId);
  lines.push(`booking_status      FREE (session)  ${status.status}`);

  const summary = ledger.getSummary();
  lines.push(summary.formatted);

  if (!holdPaid || !bookingPaid) {
    throw new Error('Expected both hold_dates and create_booking x402 payments to settle');
  }

  return lines;
}

if (require.main === module) {
  runMockTranscript()
    .then((lines) => {
      console.log(
        '[MOCK DEMO — offline. Mock SafeTrust API and mock x402 transport; nothing is sent to a backend or to Stellar. For the real testnet run use: npm run scenario:testnet]'
      );
      for (const line of lines) {
        console.log(line);
      }
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
