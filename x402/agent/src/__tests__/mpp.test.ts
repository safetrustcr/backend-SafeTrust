import { Keypair } from '@stellar/stellar-sdk';
import { SafeTrustApiClient } from '../api';
import {
  PendingPaymentSettlementError,
  SpendingLedger,
  SpendingLimitError,
  createMppPaymentFetch,
  createPaymentFetch,
  getDefaultUsdcContract,
  getPaymentRecordForResponse,
  loadPaymentProtocolFromEnv,
  loadSpendingConfigFromEnv,
  type AgentSpendingConfig,
} from '../payments';
import { createBookingAgentServer } from '../server';

const PLATFORM_WALLET =
  'GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57';
const ATTACKER_WALLET =
  'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ';
const TESTNET_USDC = getDefaultUsdcContract('testnet');
const MAINNET_USDC = getDefaultUsdcContract('mainnet');

function makeConfig(
  overrides: Partial<AgentSpendingConfig> = {}
): AgentSpendingConfig {
  return {
    maxFeePerCallUsdc: 0.1,
    feeBudgetUsdc: 0.5,
    maxDepositUsdc: 50.0,
    network: 'testnet',
    expectedPayTo: PLATFORM_WALLET,
    expectedAssetContract: TESTNET_USDC,
    ...overrides,
  };
}

function encodeBase64Url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function makeMppChallengeHeader(overrides: {
  id?: string;
  realm?: string;
  method?: string;
  intent?: string;
  amount?: string;
  currency?: string;
  recipient?: string;
  network?: string;
} = {}): string {
  const requestPayload = {
    amount: overrides.amount ?? '50000',
    currency: overrides.currency ?? TESTNET_USDC,
    recipient: overrides.recipient ?? PLATFORM_WALLET,
    methodDetails: {
      network: overrides.network ?? 'testnet',
    },
  };
  const encodedRequest = encodeBase64Url(requestPayload);
  const id = overrides.id ?? 'chg_test_001';
  const realm = overrides.realm ?? 'safetrust.local';
  const method = overrides.method ?? 'stellar';
  const intent = overrides.intent ?? 'charge';
  return `Payment id="${id}", realm="${realm}", method="${method}", intent="${intent}", request="${encodedRequest}"`;
}

function makeMppReceiptHeader(txHash: string): string {
  return encodeBase64Url({
    method: 'stellar',
    status: 'success',
    reference: txHash,
    timestamp: '2026-06-01T12:00:00.000Z',
  });
}

function makeMppCredentialHeader(txPayload = 'signed_mpp_tx_xdr'): string {
  const credential = {
    challenge: {
      id: 'chg_test_001',
      realm: 'safetrust.local',
      method: 'stellar',
      intent: 'charge',
      request: encodeBase64Url({
        amount: '50000',
        currency: TESTNET_USDC,
        recipient: PLATFORM_WALLET,
        methodDetails: { network: 'testnet' },
      }),
    },
    payload: {
      type: 'transaction',
      transaction: txPayload,
    },
  };
  return `Payment ${encodeBase64Url(credential)}`;
}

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

describe('AGENT_PAYMENT_PROTOCOL configuration', () => {
  it('defaults to x402 when AGENT_PAYMENT_PROTOCOL is unset', () => {
    expect(loadPaymentProtocolFromEnv({})).toBe('x402');
    expect(loadSpendingConfigFromEnv({}).paymentProtocol).toBe('x402');
  });

  it('accepts x402 and mpp case-insensitively', () => {
    expect(loadPaymentProtocolFromEnv({ AGENT_PAYMENT_PROTOCOL: 'MPP' })).toBe(
      'mpp'
    );
    expect(
      loadSpendingConfigFromEnv({ AGENT_PAYMENT_PROTOCOL: 'mpp' })
        .paymentProtocol
    ).toBe('mpp');
    expect(
      loadPaymentProtocolFromEnv({ AGENT_PAYMENT_PROTOCOL: ' X402 ' })
    ).toBe('x402');
  });

  it('rejects unsupported AGENT_PAYMENT_PROTOCOL values', () => {
    expect(() =>
      loadPaymentProtocolFromEnv({ AGENT_PAYMENT_PROTOCOL: 'stripe' })
    ).toThrow(/Invalid AGENT_PAYMENT_PROTOCOL/);
  });
});

describe('createMppPaymentFetch (@safetrust/mpp integration)', () => {
  it('never replaces or mutates globalThis.fetch', async () => {
    const originalFetch = globalThis.fetch;
    const ledger = new SpendingLedger(makeConfig({ paymentProtocol: 'mpp' }));
    const kp = Keypair.random();

    const baseFetch: typeof globalThis.fetch = jest.fn(async (input) => {
      const req = input instanceof Request ? input : new Request(input);
      if (req.headers.get('Authorization')?.startsWith('Payment ')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Payment-Receipt': makeMppReceiptHeader('mpp_tx_hash_global_check'),
          },
        });
      }
      return new Response('Payment Required', {
        status: 402,
        headers: {
          'WWW-Authenticate': makeMppChallengeHeader(),
        },
      });
    });

    const mppFetch = createMppPaymentFetch({
      baseFetch,
      ledger,
      secretKey: kp.secret(),
      createCredentialOverride: async () => makeMppCredentialHeader(),
    });

    expect(globalThis.fetch).toBe(originalFetch);
    const res = await mppFetch('http://localhost:3001/api/v1/property-details');
    expect(res.status).toBe(200);
    expect(globalThis.fetch).toBe(originalFetch);
  });

  it('refuses altered recipient, currency, network, or amount before signing', async () => {
    const kp = Keypair.random();

    const cases: Array<{
      name: string;
      header: string;
      expectedCode: SpendingLimitError['code'];
      config?: Partial<AgentSpendingConfig>;
    }> = [
      {
        name: 'altered recipient',
        header: makeMppChallengeHeader({ recipient: ATTACKER_WALLET }),
        expectedCode: 'UNTRUSTED_PAY_TO',
      },
      {
        name: 'altered currency',
        header: makeMppChallengeHeader({ currency: MAINNET_USDC }),
        expectedCode: 'ASSET_MISMATCH',
      },
      {
        name: 'altered network',
        header: makeMppChallengeHeader({ network: 'mainnet' }),
        expectedCode: 'NETWORK_MISMATCH',
      },
      {
        name: 'amount above per-call cap',
        header: makeMppChallengeHeader({ amount: '2000000' }), // 0.20 USDC > 0.10
        expectedCode: 'FEE_PER_CALL_EXCEEDED',
      },
      {
        name: 'amount above session budget',
        header: makeMppChallengeHeader({ amount: '50000' }), // 0.005 USDC > 0.004
        expectedCode: 'FEE_BUDGET_EXCEEDED',
        config: { feeBudgetUsdc: 0.004 },
      },
    ];

    for (const tc of cases) {
      const ledger = new SpendingLedger(makeConfig(tc.config));
      const createCredentialOverride = jest.fn(async () =>
        makeMppCredentialHeader()
      );
      const baseFetch: typeof globalThis.fetch = jest.fn(async () => {
        return new Response('Payment Required', {
          status: 402,
          headers: { 'WWW-Authenticate': tc.header },
        });
      });

      const mppFetch = createMppPaymentFetch({
        baseFetch,
        ledger,
        secretKey: kp.secret(),
        createCredentialOverride,
      });

      let caught: unknown;
      try {
        await mppFetch('http://localhost:3001/api/v1/property-details');
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(SpendingLimitError);
      expect((caught as SpendingLimitError).code).toBe(tc.expectedCode);
      // Signing MUST NOT have been invoked and no paid retry sent
      expect(createCredentialOverride).not.toHaveBeenCalled();
      expect(baseFetch).toHaveBeenCalledTimes(1);
      expect(ledger.getFeesSpentUsdc()).toBe(0);
      expect(ledger.getFeesReservedUsdc()).toBe(0);
    }
  });

  it('shares one budget across one x402 call and one MPP call of 0.005 USDC (0.010 USDC total) and records protocol, amount, and txHash in spending_summary', async () => {
    const ledger = new SpendingLedger(
      makeConfig({ maxFeePerCallUsdc: 0.01, feeBudgetUsdc: 0.01 })
    );
    const kp = Keypair.random();

    const x402TxHash = 'x402_tx_abc123';
    const mppTxHash = 'mpp_tx_def456';

    const x402BaseFetch: typeof globalThis.fetch = jest.fn(async (input) => {
      const req = input instanceof Request ? input : new Request(input);
      if (req.headers.get('PAYMENT-SIGNATURE')) {
        const settlementHeader = Buffer.from(
          JSON.stringify({ success: true, transaction: x402TxHash }),
          'utf8'
        ).toString('base64');
        return new Response(JSON.stringify({ service: 'property-details' }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'PAYMENT-RESPONSE': settlementHeader,
          },
        });
      }
      return standard402Response({
          error: 'Payment Required',
          x402Version: 2,
          accepts: [
            {
              scheme: 'exact',
              network: 'stellar:testnet',
              amount: '50000', // 0.005 USDC
              asset: TESTNET_USDC,
              payTo: PLATFORM_WALLET,
              maxTimeoutSeconds: 60,
              extra: { areFeesSponsored: true },
            },
          ],
        });
    });

    const mppBaseFetch: typeof globalThis.fetch = jest.fn(async (input) => {
      const req = input instanceof Request ? input : new Request(input);
      if (req.headers.get('Authorization')?.startsWith('Payment ')) {
        return new Response(JSON.stringify({ service: 'booking-conditions' }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Payment-Receipt': makeMppReceiptHeader(mppTxHash),
          },
        });
      }
      return new Response('Payment Required', {
        status: 402,
        headers: {
          'WWW-Authenticate': makeMppChallengeHeader({ amount: '50000' }),
        },
      });
    });

    const x402Fetch = createPaymentFetch({
      baseFetch: x402BaseFetch,
      ledger,
      signerOrSecret: kp.secret(),
      schemeClient: {
        scheme: 'exact',
        createPaymentPayload: async (x402Version: number) => ({
          x402Version,
          payload: { transaction: 'signed_x402_tx' },
        }),
      },
    });

    const mppFetch = createMppPaymentFetch({
      baseFetch: mppBaseFetch,
      ledger,
      secretKey: kp.secret(),
      createCredentialOverride: async () => makeMppCredentialHeader(),
    });

    const r1 = await x402Fetch('http://localhost:3001/api/v1/property-details');
    expect(r1.status).toBe(200);
    expect(getPaymentRecordForResponse(r1)?.protocol).toBe('x402');
    expect(getPaymentRecordForResponse(r1)?.txHash).toBe(x402TxHash);

    const r2 = await mppFetch('http://localhost:3001/api/v1/booking-conditions');
    expect(r2.status).toBe(200);
    expect(getPaymentRecordForResponse(r2)?.protocol).toBe('mpp');
    expect(getPaymentRecordForResponse(r2)?.txHash).toBe(mppTxHash);

    // 0.005 + 0.005 = 0.010 USDC of the shared budget
    expect(ledger.getFeesSpentUsdc()).toBe(0.01);
    expect(ledger.getRemainingFeeBudgetUsdc()).toBe(0);

    // Check spending_summary output contains protocol, amount, and txHash for both calls
    const summary = ledger.getSummary();
    expect(summary.feesSpentUsdc).toBe(0.01);
    expect(summary.paidCalls).toHaveLength(2);
    expect(summary.paidCalls[0]).toMatchObject({
      protocol: 'x402',
      amountUsdc: 0.005,
      amountAtomic: '50000',
      txHash: x402TxHash,
    });
    expect(summary.paidCalls[1]).toMatchObject({
      protocol: 'mpp',
      amountUsdc: 0.005,
      amountAtomic: '50000',
      txHash: mppTxHash,
    });

    // A third 0.005 USDC call on either protocol is now refused before signing
    await expect(
      mppFetch('http://localhost:3001/api/v1/booking-conditions')
    ).rejects.toThrow(SpendingLimitError);
  });

  it('keeps reservation pending on timeout after paying and never causes a second payment', async () => {
    const ledger = new SpendingLedger(
      makeConfig({ maxFeePerCallUsdc: 0.1, feeBudgetUsdc: 0.05 })
    );
    const kp = Keypair.random();
    const createCredentialOverride = jest.fn(async () =>
      makeMppCredentialHeader()
    );

    let callCount = 0;
    const baseFetch: typeof globalThis.fetch = jest.fn(async (input) => {
      callCount += 1;
      const req = input instanceof Request ? input : new Request(input);
      if (req.headers.get('Authorization')?.startsWith('Payment ')) {
        throw new Error('Request timed out after payment submission');
      }
      return new Response('Payment Required', {
        status: 402,
        headers: {
          'WWW-Authenticate': makeMppChallengeHeader({ amount: '50000' }),
        },
      });
    });

    const mppFetch = createMppPaymentFetch({
      baseFetch,
      ledger,
      secretKey: kp.secret(),
      createCredentialOverride,
    });

    let caught: unknown;
    try {
      await mppFetch('http://localhost:3001/api/v1/property-details');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PendingPaymentSettlementError);
    const pendingErr = caught as PendingPaymentSettlementError;
    expect(pendingErr.protocol).toBe('mpp');
    expect(pendingErr.amountUsdc).toBe(0.005);

    // Exactly 1 initial 402 + 1 paid retry; never retried a second time
    expect(callCount).toBe(2);
    expect(createCredentialOverride).toHaveBeenCalledTimes(1);

    // Reservation stays reserved and reconcilable in the ledger
    expect(ledger.getFeesSpentUsdc()).toBe(0);
    expect(ledger.getFeesReservedUsdc()).toBe(0.005);
    expect(ledger.getPendingFeeReservations()).toHaveLength(1);
    expect(ledger.getPendingFeeReservations()[0]).toMatchObject({
      id: pendingErr.reservationId,
      protocol: 'mpp',
      status: 'reserved',
      reconcilable: true,
    });
  });

  it('tracks separate reservations per protocol on the same ledger', () => {
    const ledger = new SpendingLedger(makeConfig({ feeBudgetUsdc: 0.02 }));
    const x402Res = ledger.reserveFeePayment(
      {
        scheme: 'exact',
        network: 'stellar:testnet',
        amount: '50000',
        asset: TESTNET_USDC,
        payTo: PLATFORM_WALLET,
      },
      '/api/v1/property-details',
      'x402'
    );
    const mppRes = ledger.reserveFeePayment(
      {
        scheme: 'mpp-charge',
        network: 'testnet',
        amount: '50000',
        asset: TESTNET_USDC,
        payTo: PLATFORM_WALLET,
      },
      '/api/v1/booking-conditions',
      'mpp'
    );

    expect(x402Res.id).not.toBe(mppRes.id);
    expect(x402Res.protocol).toBe('x402');
    expect(mppRes.protocol).toBe('mpp');
    expect(ledger.getFeesReservedUsdc()).toBe(0.01);
    expect(ledger.getRemainingFeeBudgetUsdc()).toBe(0.01);

    // Releasing the x402 reservation leaves the MPP reservation intact
    expect(ledger.releaseFeeReservation(x402Res.id)).toBe(true);
    expect(ledger.getFeesReservedUsdc()).toBe(0.005);
    expect(ledger.getFeeReservation(mppRes.id)?.status).toBe('reserved');
  });

  it('releases MPP reservation on definitive 4xx rejection or pre-send signing failure', async () => {
    const ledger = new SpendingLedger(makeConfig());
    const kp = Keypair.random();

    // Case 1: Signing fails before paid retry is sent
    const failingSignFetch = createMppPaymentFetch({
      baseFetch: async () =>
        new Response('Payment Required', {
          status: 402,
          headers: { 'WWW-Authenticate': makeMppChallengeHeader() },
        }),
      ledger,
      secretKey: kp.secret(),
      createCredentialOverride: async () => {
        throw new Error('local signing failure');
      },
    });

    await expect(
      failingSignFetch('http://localhost:3001/api/v1/property-details')
    ).rejects.toThrow('local signing failure');
    expect(ledger.getFeesReservedUsdc()).toBe(0);
    expect(ledger.getPendingFeeReservations()).toHaveLength(0);

    // Case 2: Definitive 400 rejection without Payment-Receipt
    const rejectedFetch = createMppPaymentFetch({
      baseFetch: async (input) => {
        const req = input instanceof Request ? input : new Request(input);
        if (req.headers.get('Authorization')?.startsWith('Payment ')) {
          return new Response(JSON.stringify({ error: 'Invalid credential' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('Payment Required', {
          status: 402,
          headers: { 'WWW-Authenticate': makeMppChallengeHeader() },
        });
      },
      ledger,
      secretKey: kp.secret(),
      createCredentialOverride: async () => makeMppCredentialHeader(),
    });

    const res = await rejectedFetch(
      'http://localhost:3001/api/v1/property-details'
    );
    expect(res.status).toBe(400);
    expect(ledger.getFeesReservedUsdc()).toBe(0);
    expect(ledger.getFeesSpentUsdc()).toBe(0);
  });

  it('returns the same hold_dates data through SafeTrustApiClient under both x402 and MPP', async () => {
    const kp = Keypair.random();
    const holdPayload = {
      hold_id: 'hold_dual_001',
      property_name: 'Casa Tamarindo',
      expires_at: '2026-06-01T12:15:00.000Z',
      held_until: '12:15',
      total_usdc: 150,
      deposit_usdc: 45,
    };

    const makeAuthAndPaidFetch = (protocol: 'x402' | 'mpp'): typeof globalThis.fetch =>
      jest.fn(async (input) => {
        const req = input instanceof Request ? input : new Request(input);
        if (req.url.endsWith('/api/auth/wallet-challenge/challenge')) {
          return new Response(
            JSON.stringify({
              challengeId: 'ch1',
              challenge: 'sign-me',
              expiresAt: '2026-06-01T13:00:00.000Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (req.url.endsWith('/api/auth/wallet-challenge/verify')) {
          return new Response(JSON.stringify({ token: 'tok_1' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (protocol === 'x402') {
          if (req.headers.get('PAYMENT-SIGNATURE')) {
            return new Response(JSON.stringify(holdPayload), {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                'PAYMENT-RESPONSE': Buffer.from(
                  JSON.stringify({ success: true, transaction: 'tx_x402_hold' }),
                  'utf8'
                ).toString('base64'),
              },
            });
          }
          return standard402Response({
              x402Version: 2,
              accepts: [
                {
                  scheme: 'exact',
                  network: 'stellar:testnet',
                  amount: '50000',
                  asset: TESTNET_USDC,
                  payTo: PLATFORM_WALLET,
                  maxTimeoutSeconds: 60,
                  extra: { areFeesSponsored: true },
                },
              ],
            });
        }

        if (req.headers.get('Authorization')?.startsWith('Payment ')) {
          return new Response(JSON.stringify(holdPayload), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Payment-Receipt': makeMppReceiptHeader('tx_mpp_hold'),
            },
          });
        }
        return new Response('Payment Required', {
          status: 402,
          headers: {
            'WWW-Authenticate': makeMppChallengeHeader({ amount: '50000' }),
          },
        });
      });

    const ledgerX402 = new SpendingLedger(makeConfig({ paymentProtocol: 'x402' }));
    const x402Base = makeAuthAndPaidFetch('x402');
    const clientX402 = new SafeTrustApiClient({
      baseUrl: 'http://localhost:3001',
      ledger: ledgerX402,
      secretKey: kp.secret(),
      baseFetch: x402Base,
      paymentProtocol: 'x402',
      paymentFetch: createPaymentFetch({
        baseFetch: x402Base,
        ledger: ledgerX402,
        signerOrSecret: kp.secret(),
        schemeClient: {
          scheme: 'exact',
          createPaymentPayload: async (x402Version: number) => ({
            x402Version,
            payload: { transaction: 'signed_x402' },
          }),
        },
      }),
    });

    const ledgerMpp = new SpendingLedger(makeConfig({ paymentProtocol: 'mpp' }));
    const mppBase = makeAuthAndPaidFetch('mpp');
    const clientMpp = new SafeTrustApiClient({
      baseUrl: 'http://localhost:3001',
      ledger: ledgerMpp,
      secretKey: kp.secret(),
      baseFetch: mppBase,
      paymentProtocol: 'mpp',
      paymentFetch: createMppPaymentFetch({
        baseFetch: mppBase,
        ledger: ledgerMpp,
        secretKey: kp.secret(),
        createCredentialOverride: async () => makeMppCredentialHeader(),
      }),
    });

    const params = {
      propertyId: 'prop_1',
      checkIn: '2026-07-01',
      checkOut: '2026-07-04',
      guests: 2,
    };

    const resX402 = await clientX402.holdDates(params);
    const resMpp = await clientMpp.holdDates(params);

    expect(resMpp).toEqual(resX402);
    expect(resMpp.feePaidUsdc).toBe(0.005);
    expect(ledgerX402.getSummary().paidCalls[0].protocol).toBe('x402');
    expect(ledgerX402.getSummary().paidCalls[0].txHash).toBe('tx_x402_hold');
    expect(ledgerMpp.getSummary().paidCalls[0].protocol).toBe('mpp');
    expect(ledgerMpp.getSummary().paidCalls[0].txHash).toBe('tx_mpp_hold');

    // Verify createBookingAgentServer wires paymentProtocol to SafeTrustApiClient
    const ctx = createBookingAgentServer({
      secretKey: kp.secret(),
      spendingConfig: makeConfig({ paymentProtocol: 'mpp' }),
    });
    expect(ctx.api.getPaymentProtocol()).toBe('mpp');
  });

  it('rejects a challenge missing methodDetails.network on a mainnet ledger even if top-level request.network is stellar:pubnet', async () => {
    const mainnetLedger = new SpendingLedger(
      makeConfig({
        network: 'mainnet',
        expectedAssetContract: MAINNET_USDC,
        paymentProtocol: 'mpp',
      })
    );
    const kp = Keypair.random();
    const createCredentialOverride = jest.fn(async () =>
      makeMppCredentialHeader()
    );

    const requestWithoutMethodDetailsNetwork = encodeBase64Url({
      amount: '50000',
      currency: MAINNET_USDC,
      recipient: PLATFORM_WALLET,
      network: 'stellar:pubnet',
    });
    const header = `Payment id="chg_no_md_net", realm="safetrust.local", method="stellar", intent="charge", request="${requestWithoutMethodDetailsNetwork}"`;

    const mppFetch = createMppPaymentFetch({
      baseFetch: async () =>
        new Response('Payment Required', {
          status: 402,
          headers: { 'WWW-Authenticate': header },
        }),
      ledger: mainnetLedger,
      secretKey: kp.secret(),
      createCredentialOverride,
    });

    await expect(
      mppFetch('http://localhost:3001/api/v1/property-details')
    ).rejects.toMatchObject({ code: 'NETWORK_MISMATCH' });
    expect(createCredentialOverride).not.toHaveBeenCalled();
    expect(mainnetLedger.getFeesReservedUsdc()).toBe(0);
  });

  it('refuses unsupported MPP push mode before any payment attempt', () => {
    const ledger = new SpendingLedger(makeConfig({ paymentProtocol: 'mpp' }));
    const kp = Keypair.random();
    expect(() =>
      createMppPaymentFetch({
        ledger,
        secretKey: kp.secret(),
        mode: 'push' as unknown as 'pull',
      })
    ).toThrow(SpendingLimitError);
  });
});
