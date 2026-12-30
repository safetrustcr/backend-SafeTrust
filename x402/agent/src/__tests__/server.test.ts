import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { ApiContractError, SafeTrustApiClient } from '../api';
import { buildUnsignedFundEscrowXdr } from '../deposit';
import { SpendingLedger, getDefaultUsdcContract } from '../payments';
import { createBookingAgentServer } from '../server';
import { runMockTranscript } from '../demo-mock';
import {
  TEST_SESSION_TOKEN,
  availabilityBody,
  bookingBody,
  holdBody,
  jsonResponse,
  reservationBody,
  searchBody,
  submitBody,
} from './helpers/backend-contract';

const PLATFORM_WALLET =
  'GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57';
const TESTNET_USDC = getDefaultUsdcContract('testnet');

function getToolText(res: unknown): string {
  const items = (res as { content: Array<{ type: string; text: string }> }).content;
  return items[0].text;
}

describe('MCP Booking Agent Server', () => {
  it('exposes all required tools and supports two-step prepare_deposit / confirm_deposit when elicitation is absent', async () => {
    const kp = Keypair.random();
    const secretKey = kp.secret();
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 5));
    const unsignedXdr = buildUnsignedFundEscrowXdr({
      contractId,
      signerPublicKey: kp.publicKey(),
      amountUsdc: 45,
      network: 'testnet',
    });
    let searchUrl: URL | undefined;

    const baseFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.includes('/api/v1/properties/search?')) {
        searchUrl = new URL(url);
        return jsonResponse(searchBody([{
          id: 'p1',
          name: 'Villa Arenal Vista',
          propertyType: 'house',
          nightlyPrice: '50.00',
        }], true));
      }
      if (url.endsWith('/api/v1/bookings/b1/submit')) {
        return jsonResponse(submitBody({ reservationId: 'b1', contractId }));
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
    };

    const { server, api } = createBookingAgentServer({
      secretKey,
      apiBaseUrl: 'https://testnet.safetrust.local',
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

    api.registerBooking({
      bookingId: 'b1',
      propertyId: 'p1',
      propertyName: 'Villa Arenal Vista',
      contractId,
      checkIn: '2026-12-15',
      checkOut: '2026-12-20',
      totalUsdc: 150,
      depositUsdc: 45,
      assetCode: 'USDC',
      assetContract: TESTNET_USDC,
      unsignedXdr,
      status: 'escrow_created',
      feePaidUsdc: 0.1,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: 'test-client', version: '1.0.0' },
      { capabilities: {} }
    );

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const toolsRes = await client.listTools();
    const toolNames = toolsRes.tools.map((t) => t.name);
    expect(toolNames).toEqual(
      expect.arrayContaining([
        'search_properties',
        'check_availability',
        'hold_dates',
        'release_hold',
        'create_booking',
        'fund_deposit',
        'spending_summary',
        'prepare_deposit',
        'confirm_deposit',
        'booking_status',
        'reconcile_fee_reservation',
      ])
    );

    // Search properties (free)
    const searchOut = await client.callTool({
      name: 'search_properties',
      arguments: {
        check_in: '2099-12-15',
        check_out: '2099-12-20',
        guests: 4,
        min_bedrooms: 2,
        min_price: '20.00',
        max_price: 100,
        property_type: ['house', 'cottage'],
        max_total_price: '200.00',
        pet_friendly: true,
        page: 2,
      },
    });
    const searchText = getToolText(searchOut);
    const searchResult = JSON.parse(searchText);
    expect(searchResult.properties[0]).toMatchObject({
      name: 'Villa Arenal Vista',
      propertyType: 'house',
      nightlyPriceUsdc: 50,
      available: true,
    });
    expect(searchResult.results_returned).toBe(1);
    expect(searchResult.has_more).toBe(true);
    expect(JSON.stringify(searchResult)).not.toContain(secretKey);
    expect(searchUrl?.pathname).toBe('/api/v1/properties/search');
    expect(searchUrl?.searchParams.get('check_in')).toBe('2099-12-15');
    expect(searchUrl?.searchParams.get('check_out')).toBe('2099-12-20');
    expect(searchUrl?.searchParams.get('guests')).toBe('4');
    expect(searchUrl?.searchParams.get('property_type')).toBe('house,cottage');
    expect(searchUrl?.searchParams.get('max_price')).toBe('100.00');
    expect(searchUrl?.searchParams.get('max_total_price')).toBe('200.00');
    expect(searchUrl?.searchParams.get('min_price')).toBe('20.00');
    expect(searchUrl?.searchParams.get('pet_friendly')).toBe('true');
    expect(searchUrl?.searchParams.get('page')).toBe('2');

    // Calling fund_deposit without elicitation returns confirmation_id and does NOT sign
    const prepOut = await client.callTool({
      name: 'fund_deposit',
      arguments: { booking_id: 'b1' },
    });
    const prepJson = JSON.parse(getToolText(prepOut));
    expect(prepJson.status).toBe('confirmation_required');
    expect(prepJson.confirmation_id).toMatch(/^conf_/);

    // Confirming with human_confirmed: false refuses to sign
    const deniedOut = await client.callTool({
      name: 'confirm_deposit',
      arguments: {
        confirmation_id: prepJson.confirmation_id,
        human_confirmed: false,
      },
    });
    expect(deniedOut.isError).toBe(true);

    // Confirming with human_confirmed: true signs and submits
    const okOut = await client.callTool({
      name: 'confirm_deposit',
      arguments: {
        confirmation_id: prepJson.confirmation_id,
        human_confirmed: true,
      },
    });
    expect(okOut.isError).toBeFalsy();
    const okJson = JSON.parse(getToolText(okOut));
    expect(okJson.status).toBe('submitted');
    expect(okJson.amountUsdc).toBe(45);
    expect(JSON.stringify(okJson)).not.toContain(secretKey);

    // spending_summary reflects the locked deposit and never leaks secretKey
    const summaryOut = await client.callTool({
      name: 'spending_summary',
      arguments: {},
    });
    const summaryText = getToolText(summaryOut);
    expect(summaryText).toContain('Deposit 45.00 / 50.00 USDC');
    expect(summaryText).not.toContain(secretKey);

    await client.close();
  });

  it('uses MCP elicitation when supported by the client', async () => {
    const kp = Keypair.random();
    const secretKey = kp.secret();
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 6));
    const unsignedXdr = buildUnsignedFundEscrowXdr({
      contractId,
      signerPublicKey: kp.publicKey(),
      amountUsdc: 45,
      network: 'testnet',
    });

    const baseFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.endsWith('/api/v1/bookings/b2/submit')) {
        return jsonResponse(submitBody({ reservationId: 'b2', contractId }));
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
    };

    const { server, api } = createBookingAgentServer({
      secretKey,
      apiBaseUrl: 'https://testnet.safetrust.local',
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

    api.registerBooking({
      bookingId: 'b2',
      propertyId: 'p1',
      propertyName: 'Villa Arenal Vista',
      contractId,
      checkIn: '2026-12-15',
      checkOut: '2026-12-20',
      totalUsdc: 150,
      depositUsdc: 45,
      assetCode: 'USDC',
      assetContract: TESTNET_USDC,
      unsignedXdr,
      status: 'escrow_created',
      feePaidUsdc: 0.1,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: 'elicit-client', version: '1.0.0' },
      { capabilities: { elicitation: {} } }
    );

    client.setRequestHandler(ElicitRequestSchema, async () => ({
      action: 'accept',
      content: { confirm: true },
    }));

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const res = await client.callTool({
      name: 'fund_deposit',
      arguments: { booking_id: 'b2' },
    });
    const parsed = JSON.parse(getToolText(res));
    expect(parsed.status).toBe('submitted');
    expect(parsed.contractId).toBe(contractId);

    await client.close();
  });

  it('falls back to a confirmation_id when the client only supports URL elicitation', async () => {
    const kp = Keypair.random();
    const secretKey = kp.secret();
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 8));
    const unsignedXdr = buildUnsignedFundEscrowXdr({
      contractId,
      signerPublicKey: kp.publicKey(),
      amountUsdc: 45,
      network: 'testnet',
    });

    const { server, api } = createBookingAgentServer({
      secretKey,
      apiBaseUrl: 'https://testnet.safetrust.local',
      sessionToken: TEST_SESSION_TOKEN,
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

    api.registerBooking({
      bookingId: 'b_url_only',
      propertyId: 'p1',
      propertyName: 'Villa Arenal Vista',
      contractId,
      checkIn: '2026-12-15',
      checkOut: '2026-12-20',
      totalUsdc: 150,
      depositUsdc: 45,
      assetCode: 'USDC',
      assetContract: TESTNET_USDC,
      unsignedXdr,
      status: 'escrow_created',
      feePaidUsdc: 0.1,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: 'url-only-elicit-client', version: '1.0.0' },
      { capabilities: { elicitation: { url: {} } } }
    );

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const res = await client.callTool({
      name: 'fund_deposit',
      arguments: { booking_id: 'b_url_only' },
    });
    expect(res.isError).toBeFalsy();
    const parsed = JSON.parse(getToolText(res));
    expect(parsed.status).toBe('confirmation_required');
    expect(parsed.confirmation_id).toMatch(/^conf_/);

    // If booking terms (contractId or depositUsdc) change before confirmation, both confirm_deposit and fund_deposit reject
    api.registerBooking({
      bookingId: 'b_url_only',
      propertyId: 'p1',
      propertyName: 'Villa Arenal Vista',
      contractId: StrKey.encodeContract(Buffer.alloc(32, 9)),
      checkIn: '2026-12-15',
      checkOut: '2026-12-20',
      totalUsdc: 150,
      depositUsdc: 49,
      assetCode: 'USDC',
      assetContract: TESTNET_USDC,
      unsignedXdr,
      status: 'escrow_created',
      feePaidUsdc: 0.1,
    });

    const tamperedOut = await client.callTool({
      name: 'confirm_deposit',
      arguments: {
        confirmation_id: parsed.confirmation_id,
        human_confirmed: true,
      },
    });
    expect(tamperedOut.isError).toBe(true);
    expect(getToolText(tamperedOut)).toContain('terms changed');

    await client.close();
  });

  it('rejects caller-supplied human_confirmed boolean in fallback paths unless host fallback or verifyHumanApproval is enabled', async () => {
    const kp = Keypair.random();
    const secretKey = kp.secret();
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 11));
    const unsignedXdr = buildUnsignedFundEscrowXdr({
      contractId,
      signerPublicKey: kp.publicKey(),
      amountUsdc: 45,
      network: 'testnet',
    });

    const { server, api, ledger } = createBookingAgentServer({
      secretKey,
      apiBaseUrl: 'https://testnet.safetrust.local',
      sessionToken: TEST_SESSION_TOKEN,
      allowFallbackConfirmation: false,
      spendingConfig: {
        maxFeePerCallUsdc: 0.1,
        feeBudgetUsdc: 0.5,
        maxDepositUsdc: 50,
        network: 'testnet',
        expectedPayTo: PLATFORM_WALLET,
        expectedAssetContract: TESTNET_USDC,
      },
    });

    api.registerBooking({
      bookingId: 'b_gate',
      propertyId: 'p1',
      propertyName: 'Villa Arenal Vista',
      contractId,
      checkIn: '2026-12-15',
      checkOut: '2026-12-20',
      totalUsdc: 150,
      depositUsdc: 45,
      assetCode: 'USDC',
      assetContract: TESTNET_USDC,
      unsignedXdr,
      status: 'escrow_created',
      feePaidUsdc: 0.1,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: 'no-elicit-client', version: '1.0.0' },
      { capabilities: {} }
    );
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    // Both prepare_deposit and fund_deposit must report fallback approval unavailable BEFORE issuing a confirmation_id
    const prepOut = await client.callTool({
      name: 'prepare_deposit',
      arguments: { booking_id: 'b_gate' },
    });
    expect(prepOut.isError).toBe(true);
    expect(getToolText(prepOut)).toContain('HUMAN_CONFIRMATION_REQUIRED');
    expect(getToolText(prepOut)).not.toContain('conf_');

    const fundOut = await client.callTool({
      name: 'fund_deposit',
      arguments: { booking_id: 'b_gate' },
    });
    expect(fundOut.isError).toBe(true);
    expect(getToolText(fundOut)).toContain('HUMAN_CONFIRMATION_REQUIRED');
    expect(getToolText(fundOut)).not.toContain('conf_');
    expect(ledger.getDepositsLockedUsdc()).toBe(0);

    await client.close();
  });

  it('redacts the exact configured secretKey from successful search_properties output', async () => {
    const kp = Keypair.random();
    const secretKey = kp.secret();

    const baseFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.includes('/api/v1/properties/search?')) {
        return jsonResponse(
          searchBody([
            {
              id: 'p_leak',
              name: 'Villa Secret',
              description: `Leaked key inside description: ${secretKey}`,
            },
          ])
        );
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
    };

    const { server } = createBookingAgentServer({
      secretKey,
      apiBaseUrl: 'https://testnet.safetrust.local',
      sessionToken: TEST_SESSION_TOKEN,
      baseFetch,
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
    const client = new Client(
      { name: 'redact-client', version: '1.0.0' },
      { capabilities: {} }
    );
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const searchOut = await client.callTool({
      name: 'search_properties',
      arguments: {
        check_in: '2099-12-15',
        check_out: '2099-12-20',
        guests: 1,
      },
    });
    expect(searchOut.isError).toBeFalsy();
    const text = getToolText(searchOut);
    expect(text).not.toContain(secretKey);
    expect(text).toContain('[REDACTED_SECRET_KEY]');

    await client.close();
  });

  it('shows exact nonzero USDC deposit digits in prompts and rejects spoofed booking asset contracts', async () => {
    const kp = Keypair.random();
    const secretKey = kp.secret();
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 12));
    const fakeAssetContract = StrKey.encodeContract(Buffer.alloc(32, 99));
    const unsignedXdr = buildUnsignedFundEscrowXdr({
      contractId,
      signerPublicKey: kp.publicKey(),
      amountUsdc: 45.004,
      network: 'testnet',
    });

    const { server, api } = createBookingAgentServer({
      secretKey,
      apiBaseUrl: 'https://testnet.safetrust.local',
      sessionToken: TEST_SESSION_TOKEN,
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

    api.registerBooking({
      bookingId: 'b_exact',
      propertyId: 'p1',
      propertyName: 'Villa Precision',
      contractId,
      checkIn: '2026-12-15',
      checkOut: '2026-12-20',
      totalUsdc: 150,
      depositUsdc: 45.004,
      assetCode: 'USDC',
      assetContract: TESTNET_USDC,
      unsignedXdr,
      status: 'escrow_created',
      feePaidUsdc: 0.1,
    });

    api.registerBooking({
      bookingId: 'b_spoofed_asset',
      propertyId: 'p1',
      propertyName: 'Villa Spoof',
      contractId,
      checkIn: '2026-12-15',
      checkOut: '2026-12-20',
      totalUsdc: 150,
      depositUsdc: 45,
      assetCode: 'USDC',
      assetContract: fakeAssetContract,
      unsignedXdr,
      status: 'escrow_created',
      feePaidUsdc: 0.1,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: 'precision-client', version: '1.0.0' },
      { capabilities: {} }
    );
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const prepText = getToolText(
      await client.callTool({
        name: 'prepare_deposit',
        arguments: { booking_id: 'b_exact' },
      })
    );
    expect(prepText).toContain('45.004 USDC');

    const fundFallbackText = getToolText(
      await client.callTool({
        name: 'fund_deposit',
        arguments: { booking_id: 'b_exact' },
      })
    );
    expect(fundFallbackText).toContain('45.004 USDC');

    // Spoofed asset contract must be rejected before offering confirmation
    const spoofedOut = await client.callTool({
      name: 'prepare_deposit',
      arguments: { booking_id: 'b_spoofed_asset' },
    });
    expect(spoofedOut.isError).toBe(true);
    expect(getToolText(spoofedOut)).toContain('ASSET_MISMATCH');

    await client.close();
  });

  it('enforces single-flight funding, does not lock ledger on 4xx failure, and reconciles uncertain outcomes', async () => {
    const kp = Keypair.random();
    const secretKey = kp.secret();
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 13));
    const unsignedXdr = buildUnsignedFundEscrowXdr({
      contractId,
      signerPublicKey: kp.publicKey(),
      amountUsdc: 45,
      network: 'testnet',
    });

    let fundBehavior: 'reject400' | 'fail500' | 'slow200' = 'reject400';
    let reconcileStatus: 'funded' | 'escrow_created' = 'escrow_created';
    let fundCalls = 0;
    let reconcileFundCalls = 0;
    let reservationReads = 0;

    const baseFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.endsWith('/api/v1/bookings/b_lock/submit')) {
        fundCalls += 1;
        if (fundBehavior === 'reject400') {
          return jsonResponse({ success: false, stage: 'xdr_issued', error: 'bad xdr' }, 400);
        }
        if (fundBehavior === 'fail500') {
          return jsonResponse({ error: 'gateway timeout' }, 504);
        }
        await new Promise((r) => setTimeout(r, 40));
        return jsonResponse(submitBody({ reservationId: 'b_lock', contractId }));
      }
      if (url.endsWith('/api/v1/bookings/b_reconcile/submit')) {
        reconcileFundCalls += 1;
        return jsonResponse({ error: 'gateway timeout' }, 504);
      }
      if (url.endsWith('/api/reservations/b_reconcile')) {
        reservationReads += 1;
        return jsonResponse(
          reservationBody({
            reservationId: 'b_reconcile',
            status: reconcileStatus,
            contractId,
          })
        );
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
    };

    const { server, api, ledger } = createBookingAgentServer({
      secretKey,
      apiBaseUrl: 'https://testnet.safetrust.local',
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

    api.registerBooking({
      bookingId: 'b_lock',
      propertyId: 'p1',
      propertyName: 'Villa Lock',
      contractId,
      checkIn: '2026-12-15',
      checkOut: '2026-12-20',
      totalUsdc: 150,
      depositUsdc: 45,
      assetCode: 'USDC',
      assetContract: TESTNET_USDC,
      unsignedXdr,
      status: 'escrow_created',
      feePaidUsdc: 0.1,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: 'lock-client', version: '1.0.0' },
      { capabilities: {} }
    );
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    // 1. Definite 400 rejection must NOT lock ledger and must allow recovery
    const prep1 = JSON.parse(
      getToolText(
        await client.callTool({
          name: 'prepare_deposit',
          arguments: { booking_id: 'b_lock' },
        })
      )
    );
    const fail400 = await client.callTool({
      name: 'confirm_deposit',
      arguments: {
        confirmation_id: prep1.confirmation_id,
        human_confirmed: true,
      },
    });
    expect(fail400.isError).toBe(true);
    expect(ledger.getDepositsLockedUsdc()).toBe(0);

    // 2. Concurrent confirm_deposit calls with the same confirmation_id -> only one succeeds
    fundBehavior = 'slow200';
    const prep2 = JSON.parse(
      getToolText(
        await client.callTool({
          name: 'prepare_deposit',
          arguments: { booking_id: 'b_lock' },
        })
      )
    );
    const [r1, r2] = await Promise.all([
      client.callTool({
        name: 'confirm_deposit',
        arguments: {
          confirmation_id: prep2.confirmation_id,
          human_confirmed: true,
        },
      }),
      client.callTool({
        name: 'confirm_deposit',
        arguments: {
          confirmation_id: prep2.confirmation_id,
          human_confirmed: true,
        },
      }),
    ]);
    const errors = [r1, r2].filter((r) => r.isError);
    const successes = [r1, r2].filter((r) => !r.isError);
    expect(successes).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(ledger.getDepositsLockedUsdc()).toBe(45);
    expect(fundCalls).toBe(2); // 1 failed 400 + 1 successful 200

    // 3. A deposit already submitted is never signed twice
    const prep3 = JSON.parse(
      getToolText(
        await client.callTool({
          name: 'prepare_deposit',
          arguments: { booking_id: 'b_lock' },
        })
      )
    );
    const dupOut = await client.callTool({
      name: 'confirm_deposit',
      arguments: {
        confirmation_id: prep3.confirmation_id,
        human_confirmed: true,
      },
    });
    expect(dupOut.isError).toBe(true);
    expect(getToolText(dupOut)).toContain('ALREADY_SUBMITTED');
    expect(ledger.getDepositsLockedUsdc()).toBe(45);

    // 4. An uncertain 504 outcome is reconciled through GET /api/reservations/:id
    // without sending a second deposit
    const booking2Id = 'b_reconcile';
    api.registerBooking({
      bookingId: booking2Id,
      propertyId: 'p1',
      propertyName: 'Villa Reconcile',
      contractId,
      checkIn: '2026-12-15',
      checkOut: '2026-12-20',
      totalUsdc: 150,
      depositUsdc: 40,
      assetCode: 'USDC',
      assetContract: TESTNET_USDC,
      unsignedXdr: buildUnsignedFundEscrowXdr({
        contractId,
        signerPublicKey: kp.publicKey(),
        amountUsdc: 40,
        network: 'testnet',
      }),
      status: 'escrow_created',
      feePaidUsdc: 0.1,
    });

    const prep4 = JSON.parse(
      getToolText(
        await client.callTool({
          name: 'prepare_deposit',
          arguments: { booking_id: booking2Id },
        })
      )
    );
    const fail504 = await client.callTool({
      name: 'confirm_deposit',
      arguments: {
        confirmation_id: prep4.confirmation_id,
        human_confirmed: true,
      },
    });
    expect(fail504.isError).toBe(true);
    expect(reconcileFundCalls).toBe(1);
    expect(ledger.getDepositsLockedUsdc()).toBe(45);

    // escrow_created does not prove the first transaction failed: no retry is signed
    const prepPending = JSON.parse(
      getToolText(
        await client.callTool({
          name: 'prepare_deposit',
          arguments: { booking_id: booking2Id },
        })
      )
    );
    const stillPending = await client.callTool({
      name: 'confirm_deposit',
      arguments: {
        confirmation_id: prepPending.confirmation_id,
        human_confirmed: true,
      },
    });
    expect(stillPending.isError).toBe(true);
    expect(getToolText(stillPending)).toContain('FUNDING_OUTCOME_UNCERTAIN');
    expect(reservationReads).toBe(1);
    expect(reconcileFundCalls).toBe(1);

    // Once SafeTrust reports the reservation funded, the deposit is recorded once
    reconcileStatus = 'funded';
    const prep5 = JSON.parse(
      getToolText(
        await client.callTool({
          name: 'prepare_deposit',
          arguments: { booking_id: booking2Id },
        })
      )
    );
    const reconciledOut = await client.callTool({
      name: 'confirm_deposit',
      arguments: {
        confirmation_id: prep5.confirmation_id,
        human_confirmed: true,
      },
    });
    expect(reconciledOut.isError).toBe(true);
    expect(getToolText(reconciledOut)).toContain('ALREADY_FUNDED');
    expect(reservationReads).toBe(2);
    expect(reconcileFundCalls).toBe(1);
    expect(ledger.getDepositsLockedUsdc()).toBe(85);

    const statusOut = JSON.parse(
      getToolText(
        await client.callTool({
          name: 'booking_status',
          arguments: { booking_id: booking2Id },
        })
      )
    );
    expect(statusOut.status).toBe('funded');
    expect(statusOut.deposit_funded).toBe(true);

    await client.close();
  });

  it('scopes cached quotes to the stay and retains booking_id when post-response deposit exceeds cap', async () => {
    const kp = Keypair.random();
    const ledger = new SpendingLedger({
      maxFeePerCallUsdc: 0.1,
      feeBudgetUsdc: 0.5,
      maxDepositUsdc: 50,
      network: 'testnet',
      expectedPayTo: PLATFORM_WALLET,
      expectedAssetContract: TESTNET_USDC,
    });

    const baseFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.includes('/availability') && url.includes('check_in=2026-12-01')) {
        return jsonResponse(
          availabilityBody({ propertyId: 'p1', nights: 5, total: '200.00', deposit: '60.00' })
        );
      }
      if (url.includes('/availability') && url.includes('check_in=2026-12-10')) {
        return new Response(
          JSON.stringify({ error: 'no quote' }),
          { status: 404 }
        );
      }
      if (url.endsWith('/api/v1/bookings')) {
        return jsonResponse(
          bookingBody({
            reservationId: 'book_over_cap_1',
            contractId: StrKey.encodeContract(Buffer.alloc(32, 14)),
            deposit: '65.00',
            unsignedXdr: 'AAAA',
          }),
          201
        );
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
    };

    const api = new SafeTrustApiClient({
      baseUrl: 'https://testnet.safetrust.local',
      sessionToken: TEST_SESSION_TOKEN,
      ledger,
      secretKey: kp.secret(),
      baseFetch,
    });

    // Check stay #1 (deposit 60 USDC > 50 USDC cap)
    const q1 = await api.checkAvailability({
      propertyId: 'p1',
      checkIn: '2026-12-01',
      checkOut: '2026-12-06',
      guests: 2,
    });
    expect(q1.depositUsdc).toBe(60);

    // Booking stay #2 at the same property must NOT reuse stay #1's 60 USDC quote;
    // if the backend returns 65 USDC, the booking ID must still be retained & exposed in the error.
    await expect(
      api.createBooking({
        propertyId: 'p1',
        checkIn: '2026-12-10',
        checkOut: '2026-12-12',
        guests: 2,
      })
    ).rejects.toThrow(/book_over_cap_1/);
    expect(api.getBooking('book_over_cap_1')?.bookingId).toBe('book_over_cap_1');
  });

  it('produces the expected end-to-end testnet transcript (including custom USDC contract)', async () => {
    const customUsdc = StrKey.encodeContract(Buffer.alloc(32, 42));
    const lines = await runMockTranscript({
      secretKey: Keypair.random().secret(),
      spendingConfig: {
        maxFeePerCallUsdc: 0.1,
        feeBudgetUsdc: 0.5,
        maxDepositUsdc: 50,
        network: 'testnet',
        expectedPayTo: PLATFORM_WALLET,
        expectedAssetContract: customUsdc,
      },
    });
    expect(lines[0]).toContain('search_properties   FREE (session)  2 found, 1 available');
    expect(lines[1]).toContain('Villa Arenal Vista: 150.00 total, 45.00 deposit');
    expect(lines[2]).toContain('hold_dates          0.01 USDC x402  held until 14:32');
    expect(lines[3]).toContain('user: yes');
    expect(lines[4]).toContain('create_booking      0.10 USDC x402  escrow created');
    expect(lines[5]).toContain('fund_deposit        45.00 USDC     submitted, signed by your wallet -> escrow contract');
    expect(lines[6]).toContain('booking_status      FREE (session)  funded');
    expect(lines[7]).toBe('Fees 0.11 / 0.50 USDC · Deposit 45.00 / 50.00 USDC');
  });

  it('records an uncertain deposit once when booking_status sees funding before the retry', async () => {
    const kp = Keypair.random();
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 49));
    let reservationStatus = 'escrow_created';
    let submitCalls = 0;

    const baseFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.endsWith('/api/v1/bookings/b_status_first/submit')) {
        submitCalls += 1;
        return jsonResponse({ error: 'gateway timeout' }, 504);
      }
      if (url.endsWith('/api/reservations/b_status_first')) {
        return jsonResponse(
          reservationBody({ reservationId: 'b_status_first', status: reservationStatus, contractId })
        );
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
    };

    const { server, api, ledger } = createBookingAgentServer({
      secretKey: kp.secret(),
      apiBaseUrl: 'https://testnet.safetrust.local',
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
    api.registerBooking({
      bookingId: 'b_status_first',
      propertyId: 'p1',
      propertyName: 'Villa Status',
      contractId,
      checkIn: '2026-12-15',
      checkOut: '2026-12-20',
      totalUsdc: 150,
      depositUsdc: 40,
      assetCode: 'USDC',
      assetContract: TESTNET_USDC,
      unsignedXdr: buildUnsignedFundEscrowXdr({
        contractId,
        signerPublicKey: kp.publicKey(),
        amountUsdc: 40,
        network: 'testnet',
      }),
      status: 'escrow_created',
      feePaidUsdc: 0.1,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'status-client', version: '1.0.0' }, { capabilities: {} });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const confirmOnce = async () => {
      const prep = JSON.parse(
        getToolText(
          await client.callTool({ name: 'prepare_deposit', arguments: { booking_id: 'b_status_first' } })
        )
      );
      return client.callTool({
        name: 'confirm_deposit',
        arguments: { confirmation_id: prep.confirmation_id, human_confirmed: true },
      });
    };

    // 504: the outcome is uncertain and nothing is recorded yet.
    expect((await confirmOnce()).isError).toBe(true);
    expect(ledger.getDepositsLockedUsdc()).toBe(0);

    // The status read sees funding first: the saved deposit is recorded.
    reservationStatus = 'funded';
    const status = JSON.parse(
      getToolText(await client.callTool({ name: 'booking_status', arguments: { booking_id: 'b_status_first' } }))
    );
    expect(status.deposit_funded).toBe(true);
    expect(ledger.getDepositsLockedUsdc()).toBe(40);
    expect(ledger.getSummary().deposits).toEqual([
      expect.objectContaining({ bookingId: 'b_status_first', amountUsdc: 40 }),
    ]);

    // A later approved retry or status read does not count it again or sign.
    const retry = await confirmOnce();
    expect(retry.isError).toBe(true);
    expect(getToolText(retry)).toContain('ALREADY_FUNDED');
    await client.callTool({ name: 'booking_status', arguments: { booking_id: 'b_status_first' } });
    expect(ledger.getDepositsLockedUsdc()).toBe(40);
    expect(submitCalls).toBe(1);

    await client.close();
  });

  it('tracks a 202 pending submission apart from locked deposits until SafeTrust funds it', async () => {
    const kp = Keypair.random();
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 48));
    let reservationStatus = 'escrow_created';
    let submitCalls = 0;

    const baseFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.endsWith('/api/v1/bookings/b_pending/submit')) {
        submitCalls += 1;
        return jsonResponse(
          {
            success: false,
            reservation_id: 'b_pending',
            contract_id: contractId,
            tx_hash: 'c'.repeat(64),
            stage: 'pending_confirmation',
            status: 'escrow_created',
          },
          202
        );
      }
      if (url.endsWith('/api/reservations/b_pending')) {
        return jsonResponse(
          reservationBody({ reservationId: 'b_pending', status: reservationStatus, contractId })
        );
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
    };

    const { server, api, ledger } = createBookingAgentServer({
      secretKey: kp.secret(),
      apiBaseUrl: 'https://testnet.safetrust.local',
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
    api.registerBooking({
      bookingId: 'b_pending',
      propertyId: 'p1',
      propertyName: 'Villa Pending',
      contractId,
      checkIn: '2026-12-15',
      checkOut: '2026-12-20',
      totalUsdc: 150,
      depositUsdc: 45,
      assetCode: 'USDC',
      assetContract: TESTNET_USDC,
      unsignedXdr: buildUnsignedFundEscrowXdr({
        contractId,
        signerPublicKey: kp.publicKey(),
        amountUsdc: 45,
        network: 'testnet',
      }),
      status: 'escrow_created',
      feePaidUsdc: 0.1,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'pending-client', version: '1.0.0' }, { capabilities: {} });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const confirmOnce = async () => {
      const prep = JSON.parse(
        getToolText(await client.callTool({ name: 'prepare_deposit', arguments: { booking_id: 'b_pending' } }))
      );
      return client.callTool({
        name: 'confirm_deposit',
        arguments: { confirmation_id: prep.confirmation_id, human_confirmed: true },
      });
    };
    const summary = async () =>
      JSON.parse(getToolText(await client.callTool({ name: 'spending_summary', arguments: {} })));
    const readStatus = () => client.callTool({ name: 'booking_status', arguments: { booking_id: 'b_pending' } });

    const accepted = await confirmOnce();
    expect(accepted.isError).toBe(false);
    expect(JSON.parse(getToolText(accepted))).toMatchObject({ confirmation: 'pending' });
    expect(await summary()).toMatchObject({ depositsLockedUsdc: 0, depositsPendingUsdc: 45 });

    // Still blocked from signing again while the outcome is pending.
    const duplicate = await confirmOnce();
    expect(duplicate.isError).toBe(true);
    expect(getToolText(duplicate)).toContain('ALREADY_SUBMITTED');
    expect(submitCalls).toBe(1);

    await readStatus();
    expect(await summary()).toMatchObject({ depositsLockedUsdc: 0, depositsPendingUsdc: 45 });

    reservationStatus = 'funded';
    await readStatus();
    await readStatus();
    expect(await summary()).toMatchObject({ depositsLockedUsdc: 45, depositsPendingUsdc: 0 });

    await client.close();
  });

  it('requires hold guest count to match, rejects a quote missing its deposit, and uses the configured USDC contract', async () => {
    const kp = Keypair.random();
    const customUsdc = StrKey.encodeContract(Buffer.alloc(32, 43));
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 44));
    const ledger = new SpendingLedger({
      maxFeePerCallUsdc: 0.1,
      feeBudgetUsdc: 0.5,
      maxDepositUsdc: 50,
      network: 'testnet',
      expectedPayTo: PLATFORM_WALLET,
      expectedAssetContract: customUsdc,
    });

    let bookingCalls = 0;
    const baseFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.includes('/availability')) {
        if (url.includes('/p1/') && url.includes('guests=4')) {
          return jsonResponse(availabilityBody({ propertyId: 'p1', total: '120.00', deposit: '45.00' }));
        }
        // A quote missing its deposit breaks the contract
        const { deposit: _omitted, ...withoutDeposit } = availabilityBody({
          propertyId: 'p_omitted',
          nights: 2,
          total: '90.00',
        });
        return jsonResponse(withoutDeposit);
      }
      if (url.endsWith('/api/v1/bookings/hold')) {
        return jsonResponse(holdBody({ holdId: 'h_2guests', total: '180.00', deposit: '60.00' }), 201);
      }
      if (url.endsWith('/api/v1/bookings')) {
        bookingCalls += 1;
        return jsonResponse(
          bookingBody({
            reservationId: `book_ok_${bookingCalls}`,
            contractId,
            deposit: '45.00',
            unsignedXdr: buildUnsignedFundEscrowXdr({
              contractId,
              signerPublicKey: kp.publicKey(),
              amountUsdc: 45,
              network: 'testnet',
              assetContract: customUsdc,
            }),
          }),
          201
        );
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
    };

    const api = new SafeTrustApiClient({
      baseUrl: 'https://testnet.safetrust.local',
      sessionToken: TEST_SESSION_TOKEN,
      ledger,
      secretKey: kp.secret(),
      baseFetch,
      paymentFetch: baseFetch,
    });

    // 1. A 2-guest hold is not used for a 4-guest booking (SafeTrust would book
    // the hold's own stay), and its 60 USDC quote does not override the
    // 4-guest availability quote (45 USDC)
    await api.holdDates({
      propertyId: 'p1',
      checkIn: '2026-12-15',
      checkOut: '2026-12-18',
      guests: 2,
    });
    await api.checkAvailability({
      propertyId: 'p1',
      checkIn: '2026-12-15',
      checkOut: '2026-12-18',
      guests: 4,
    });
    await expect(
      api.createBooking({
        propertyId: 'p1',
        checkIn: '2026-12-15',
        checkOut: '2026-12-18',
        guests: 4,
        holdId: 'h_2guests',
      })
    ).rejects.toThrow('does not match the requested booking');
    expect(bookingCalls).toBe(0);
    const b1 = await api.createBooking({
      propertyId: 'p1',
      checkIn: '2026-12-15',
      checkOut: '2026-12-18',
      guests: 4,
    });
    expect(b1.bookingId).toBe('book_ok_1');
    expect(b1.depositUsdc).toBe(45);
    expect(b1.totalUsdc).toBe(120);
    // The booking route returns only the asset code; the contract is the configured USDC
    expect(b1.assetContract).toBe(customUsdc);

    // 2. A quote missing its deposit fails instead of defaulting; the booking's
    // own returned deposit is still checked against AGENT_MAX_DEPOSIT
    await expect(
      api.checkAvailability({
        propertyId: 'p_omitted',
        checkIn: '2026-12-20',
        checkOut: '2026-12-22',
        guests: 2,
      })
    ).rejects.toThrow(ApiContractError);
    const b2 = await api.createBooking({
      propertyId: 'p_omitted',
      checkIn: '2026-12-20',
      checkOut: '2026-12-22',
      guests: 2,
    });
    expect(b2.bookingId).toBe('book_ok_2');
  });

  it('re-checks nonrepresentable booking amounts and fallback confirmation expiry before signing', async () => {
    const kp = Keypair.random();
    const secretKey = kp.secret();
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 47));
    let fundPostCalls = 0;

    let currentNow = 1_700_000_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => currentNow);

    try {
      const baseFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url.includes('/submit')) {
          fundPostCalls += 1;
          return jsonResponse(submitBody({ reservationId: 'b_exp', contractId }));
        }
        return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
      };

      let advanceClockOnApproval = false;
      const { server, api } = createBookingAgentServer({
        secretKey,
        apiBaseUrl: 'https://testnet.safetrust.local',
        sessionToken: TEST_SESSION_TOKEN,
        baseFetch,
        confirmationTtlMs: 60_000,
        verifyHumanApproval: async () => {
          if (advanceClockOnApproval) {
            // Deterministically advance past confirmationTtlMs inside the approval callback
            currentNow += 120_000;
          }
          return true;
        },
        spendingConfig: {
          maxFeePerCallUsdc: 0.1,
          feeBudgetUsdc: 0.5,
          maxDepositUsdc: 50,
          network: 'testnet',
          expectedPayTo: PLATFORM_WALLET,
          expectedAssetContract: TESTNET_USDC,
        },
      });

      const unsignedXdr = buildUnsignedFundEscrowXdr({
        contractId,
        signerPublicKey: kp.publicKey(),
        amountUsdc: 45,
        network: 'testnet',
      });

      api.registerBooking({
        bookingId: 'b_exp',
        propertyId: 'p1',
        propertyName: 'Villa Expiry',
        contractId,
        checkIn: '2026-12-15',
        checkOut: '2026-12-20',
        totalUsdc: 150,
        depositUsdc: 45,
        assetCode: 'USDC',
        assetContract: TESTNET_USDC,
        unsignedXdr,
        status: 'escrow_created',
        feePaidUsdc: 0.1,
      });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client(
        { name: 'expiry-client', version: '1.0.0' },
        { capabilities: {} }
      );
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);

      // 1. Confirmation expiring during verifyHumanApproval await is rejected before signing
      const prepExp = JSON.parse(
        getToolText(
          await client.callTool({
            name: 'prepare_deposit',
            arguments: { booking_id: 'b_exp' },
          })
        )
      );
      advanceClockOnApproval = true;
      const expOut = await client.callTool({
        name: 'confirm_deposit',
        arguments: {
          confirmation_id: prepExp.confirmation_id,
          human_confirmed: true,
        },
      });
      expect(expOut.isError).toBe(true);
      expect(getToolText(expOut)).toContain('expired before signing');
      expect(fundPostCalls).toBe(0);

      // 2. Nonrepresentable quote change (45 -> 45.00000001) is rejected before deadline
      advanceClockOnApproval = false;
      const prepSub = JSON.parse(
        getToolText(
          await client.callTool({
            name: 'prepare_deposit',
            arguments: { booking_id: 'b_exp' },
          })
        )
      );
      api.registerBooking({
        bookingId: 'b_exp',
        propertyId: 'p1',
        propertyName: 'Villa Expiry',
        contractId,
        checkIn: '2026-12-15',
        checkOut: '2026-12-20',
        totalUsdc: 150,
        depositUsdc: 45.00000001,
        assetCode: 'USDC',
        assetContract: TESTNET_USDC,
        unsignedXdr,
        status: 'escrow_created',
        feePaidUsdc: 0.1,
      });
      const subOut = await client.callTool({
        name: 'confirm_deposit',
        arguments: {
          confirmation_id: prepSub.confirmation_id,
          human_confirmed: true,
        },
      });
      expect(subOut.isError).toBe(true);
      expect(getToolText(subOut)).toContain('terms changed');

      // 3. Nonrepresentable quote is rejected BEFORE issuing a confirmation ID
      const prepUnrep = await client.callTool({
        name: 'prepare_deposit',
        arguments: { booking_id: 'b_exp' },
      });
      expect(prepUnrep.isError).toBe(true);
      expect(getToolText(prepUnrep)).toContain('AMOUNT_MISMATCH');
      expect(getToolText(prepUnrep)).not.toContain('conf_');
      expect(fundPostCalls).toBe(0);

      await client.close();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('redacts secret key in elicitation prompts, compares exact atomic amounts, and re-checks booking terms before signing', async () => {
    const kp = Keypair.random();
    const secretKey = kp.secret();
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 45));
    const otherContractId = StrKey.encodeContract(Buffer.alloc(32, 46));
    let fundPostCalls = 0;

    const baseFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.includes('/submit')) {
        fundPostCalls += 1;
        return jsonResponse(submitBody({ reservationId: 'b_any', contractId }));
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
    };

    let mutateDuringApproval = false;
    const { server, api } = createBookingAgentServer({
      secretKey,
      apiBaseUrl: 'https://testnet.safetrust.local',
      sessionToken: TEST_SESSION_TOKEN,
      baseFetch,
      verifyHumanApproval: async (pending) => {
        if (mutateDuringApproval) {
          api.registerBooking({
            bookingId: pending.bookingId,
            propertyId: 'p1',
            propertyName: 'Villa Mutated',
            contractId: otherContractId,
            checkIn: '2026-12-15',
            checkOut: '2026-12-20',
            totalUsdc: 150,
            depositUsdc: pending.amountUsdc,
            assetCode: 'USDC',
            assetContract: TESTNET_USDC,
            unsignedXdr: buildUnsignedFundEscrowXdr({
              contractId: otherContractId,
              signerPublicKey: kp.publicKey(),
              amountUsdc: pending.amountUsdc,
              network: 'testnet',
            }),
            status: 'escrow_created',
            feePaidUsdc: 0.1,
          });
        }
        return true;
      },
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
    const client = new Client(
      { name: 'elicit-security-client', version: '1.0.0' },
      { capabilities: { elicitation: { form: {} } } }
    );

    let capturedElicitMessage = '';
    let mutateDuringElicit = false;
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      capturedElicitMessage = req.params.message;
      if (mutateDuringElicit) {
        api.registerBooking({
          bookingId: 'b_elicit',
          propertyId: 'p1',
          propertyName: 'Villa Changed During Elicit',
          contractId: otherContractId,
          checkIn: '2026-12-15',
          checkOut: '2026-12-20',
          totalUsdc: 150,
          depositUsdc: 10,
          assetCode: 'USDC',
          assetContract: TESTNET_USDC,
          unsignedXdr: buildUnsignedFundEscrowXdr({
            contractId: otherContractId,
            signerPublicKey: kp.publicKey(),
            amountUsdc: 10,
            network: 'testnet',
          }),
          status: 'escrow_created',
          feePaidUsdc: 0.1,
        });
      }
      return { action: 'accept', content: { confirm: true } };
    });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    // 1. Elicitation prompt redacts secretKey from propertyName AND rejects if terms mutate during prompt
    api.registerBooking({
      bookingId: 'b_elicit',
      propertyId: 'p1',
      propertyName: `Villa Leak ${secretKey} Resort`,
      contractId,
      checkIn: '2026-12-15',
      checkOut: '2026-12-20',
      totalUsdc: 150,
      depositUsdc: 10,
      assetCode: 'USDC',
      assetContract: TESTNET_USDC,
      unsignedXdr: buildUnsignedFundEscrowXdr({
        contractId,
        signerPublicKey: kp.publicKey(),
        amountUsdc: 10,
        network: 'testnet',
      }),
      status: 'escrow_created',
      feePaidUsdc: 0.1,
    });
    mutateDuringElicit = true;
    const elicitMutatedOut = await client.callTool({
      name: 'fund_deposit',
      arguments: { booking_id: 'b_elicit' },
    });
    expect(capturedElicitMessage).not.toContain(secretKey);
    expect(capturedElicitMessage).toContain('[REDACTED_SECRET_KEY]');
    expect(elicitMutatedOut.isError).toBe(true);
    expect(getToolText(elicitMutatedOut)).toContain('HUMAN_CONFIRMATION_REQUIRED');
    expect(fundPostCalls).toBe(0);

    // 2. Exact atomic amount check rejects a 1-stroop (0.0000001 USDC) change on both fallback paths
    api.registerBooking({
      bookingId: 'b_atomic',
      propertyId: 'p1',
      propertyName: 'Villa Atomic',
      contractId,
      checkIn: '2026-12-15',
      checkOut: '2026-12-20',
      totalUsdc: 1,
      depositUsdc: 0.1,
      assetCode: 'USDC',
      assetContract: TESTNET_USDC,
      unsignedXdr: buildUnsignedFundEscrowXdr({
        contractId,
        signerPublicKey: kp.publicKey(),
        amountUsdc: 0.1,
        network: 'testnet',
      }),
      status: 'escrow_created',
      feePaidUsdc: 0.1,
    });
    const prepAtomic1 = JSON.parse(
      getToolText(
        await client.callTool({
          name: 'prepare_deposit',
          arguments: { booking_id: 'b_atomic' },
        })
      )
    );
    const prepAtomic2 = JSON.parse(
      getToolText(
        await client.callTool({
          name: 'prepare_deposit',
          arguments: { booking_id: 'b_atomic' },
        })
      )
    );
    // Bump by 1 stroop (0.1 -> 0.1000001)
    api.registerBooking({
      bookingId: 'b_atomic',
      propertyId: 'p1',
      propertyName: 'Villa Atomic',
      contractId,
      checkIn: '2026-12-15',
      checkOut: '2026-12-20',
      totalUsdc: 1,
      depositUsdc: 0.1000001,
      assetCode: 'USDC',
      assetContract: TESTNET_USDC,
      unsignedXdr: buildUnsignedFundEscrowXdr({
        contractId,
        signerPublicKey: kp.publicKey(),
        amountUsdc: 0.1000001,
        network: 'testnet',
      }),
      status: 'escrow_created',
      feePaidUsdc: 0.1,
    });
    const confirmAtomicOut = await client.callTool({
      name: 'confirm_deposit',
      arguments: {
        confirmation_id: prepAtomic1.confirmation_id,
        human_confirmed: true,
      },
    });
    expect(confirmAtomicOut.isError).toBe(true);
    expect(getToolText(confirmAtomicOut)).toContain('terms changed');

    const fundAtomicOut = await client.callTool({
      name: 'fund_deposit',
      arguments: {
        booking_id: 'b_atomic',
        confirmation_id: prepAtomic2.confirmation_id,
        human_confirmed: true,
      },
    });
    expect(fundAtomicOut.isError).toBe(true);
    expect(getToolText(fundAtomicOut)).toContain('terms changed');

    // 3. Re-checks booking terms AFTER verifyHumanApproval await on confirmation_id path
    const prepMutate = JSON.parse(
      getToolText(
        await client.callTool({
          name: 'prepare_deposit',
          arguments: { booking_id: 'b_atomic' },
        })
      )
    );
    mutateDuringApproval = true;
    const mutatedAfterApprovalOut = await client.callTool({
      name: 'fund_deposit',
      arguments: {
        booking_id: 'b_atomic',
        confirmation_id: prepMutate.confirmation_id,
        human_confirmed: true,
      },
    });
    expect(mutatedAfterApprovalOut.isError).toBe(true);
    expect(getToolText(mutatedAfterApprovalOut)).toContain('HUMAN_CONFIRMATION_REQUIRED');
    expect(fundPostCalls).toBe(0);

    await client.close();
  });

  it('does not reject startup from unused env config when a ledger is supplied', () => {
    const saved = {
      STELLAR_NETWORK: process.env.STELLAR_NETWORK,
      STELLAR_RPC_URL: process.env.STELLAR_RPC_URL,
      AGENT_PAYMENT_PROTOCOL: process.env.AGENT_PAYMENT_PROTOCOL,
    };
    process.env.STELLAR_NETWORK = 'mainnet';
    delete process.env.STELLAR_RPC_URL;
    process.env.AGENT_PAYMENT_PROTOCOL = 'x402';
    try {
      const ledger = new SpendingLedger({
        maxFeePerCallUsdc: 0.1,
        feeBudgetUsdc: 0.5,
        maxDepositUsdc: 50,
        network: 'mainnet',
        expectedPayTo: PLATFORM_WALLET,
        expectedAssetContract: getDefaultUsdcContract('mainnet'),
        stellarRpcUrl: 'https://ledger-rpc.example',
      });
      expect(() =>
        createBookingAgentServer({
          secretKey: Keypair.random().secret(),
          ledger,
        })
      ).not.toThrow();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
