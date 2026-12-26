import { Keypair } from '@stellar/stellar-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  SpendingLedger,
  getDefaultUsdcContract,
  type PaymentFetchInit,
} from '../payments';
import { SafeTrustApiClient } from '../api';
import { createBookingAgentServer } from '../server';

const PLATFORM_WALLET =
  'GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57';
const TESTNET_USDC = getDefaultUsdcContract('testnet');
const PROPERTY_ID = '11111111-1111-4111-8111-111111111111';

function getToolText(res: unknown): string {
  const items = (res as { content: Array<{ type: string; text: string }> }).content;
  return items[0].text;
}

describe('MCP Agent Paid Services Tools', () => {
  it('pays 0.005 USDC for verify_property_details and 0.005 USDC for check_booking_conditions and reports 0.010 USDC in spending_summary', async () => {
    const kp = Keypair.random();
    const secretKey = kp.secret();

    const ledger = new SpendingLedger({
      maxFeePerCallUsdc: 0.1,
      feeBudgetUsdc: 0.5,
      maxDepositUsdc: 50,
      network: 'testnet',
      expectedPayTo: PLATFORM_WALLET,
      expectedAssetContract: TESTNET_USDC,
    });

    const paymentFetch = async (
      input: Parameters<typeof globalThis.fetch>[0],
      _init?: PaymentFetchInit
    ): Promise<Response> => {
      const url = typeof input === 'string' ? input : (input as Request).url;

      const reservation = ledger.reserveFeePayment(
        {
          scheme: 'exact',
          network: 'stellar:testnet',
          amount: '50000',
          asset: TESTNET_USDC,
          payTo: PLATFORM_WALLET,
        },
        url,
        'x402'
      );

      if (url.endsWith(`/api/v1/agent-services/properties/${PROPERTY_ID}/verification`)) {
        const res = new Response(
          JSON.stringify({
            property_id: PROPERTY_ID,
            listing_active: true,
            host_has_verified_wallet: true,
            open_reports_count: 0,
            capacity: 4,
            bedrooms: 2,
            last_updated_at: '2026-12-01T10:00:00.000Z',
            checked_at: '2026-12-19T08:40:00.000Z',
            verification_scope: 'database_records_only',
          }),
          { status: 200 }
        );
        ledger.commitFeeReservation(reservation.id, { txHash: 'tx_verify_1' });
        return res;
      }

      if (
        url.includes(
          `/api/v1/agent-services/properties/${PROPERTY_ID}/booking-conditions`
        )
      ) {
        const res = new Response(
          JSON.stringify({
            property_id: PROPERTY_ID,
            available: true,
            nights: 5,
            nightly_price: '30.00',
            total: '150.00',
            deposit: '45.00',
            remaining_balance: '150.00',
            asset: 'USDC',
            fees: {
              hold_fee: '0.01',
              booking_fee: '0.10',
              asset: 'USDC',
              refundable: false,
            },
            hold_duration_seconds: 600,
            unfunded_deposit_policy:
              'If the escrow deposit is not funded before the hold expires, the reservation is automatically cancelled and the dates are released. Hold and booking fees are non-refundable.',
            checked_at: '2026-12-19T08:40:00.000Z',
          }),
          { status: 200 }
        );
        ledger.commitFeeReservation(reservation.id, { txHash: 'tx_cond_1' });
        return res;
      }

      ledger.releaseFeeReservation(reservation.id);
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    };

    const apiClient = new SafeTrustApiClient({
      baseUrl: 'https://testnet.safetrust.local',
      ledger,
      secretKey,
      paymentFetch,
    });

    const { server } = createBookingAgentServer({
      secretKey,
      apiBaseUrl: 'https://testnet.safetrust.local',
      ledger,
      apiClient,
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
        'verify_property_details',
        'check_booking_conditions',
      ])
    );

    const verifyOut = await client.callTool({
      name: 'verify_property_details',
      arguments: { property_id: PROPERTY_ID },
    });
    const verifyJson = JSON.parse(getToolText(verifyOut));
    expect(verifyJson.propertyId).toBe(PROPERTY_ID);
    expect(verifyJson.hostHasVerifiedWallet).toBe(true);
    expect(verifyJson.verificationScope).toBe('database_records_only');

    const condOut = await client.callTool({
      name: 'check_booking_conditions',
      arguments: {
        property_id: PROPERTY_ID,
        check_in: '2099-12-15',
        check_out: '2099-12-20',
        guests: 2,
      },
    });
    const condJson = JSON.parse(getToolText(condOut));
    expect(condJson.propertyId).toBe(PROPERTY_ID);
    expect(condJson.total).toBe('150.00');
    expect(condJson.deposit).toBe('45.00');
    expect(condJson.holdDurationSeconds).toBe(600);

    const summaryOut = await client.callTool({
      name: 'spending_summary',
      arguments: {},
    });
    const summaryJson = JSON.parse(getToolText(summaryOut));
    expect(summaryJson.feesSpentUsdc).toBe(0.01);
    expect(summaryJson.feesSpentUsdc.toFixed(3)).toBe('0.010');
    expect(summaryJson.paidCalls).toHaveLength(2);
  });
});
