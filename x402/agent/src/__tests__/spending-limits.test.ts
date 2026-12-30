import {
  applyServerSpendingLimits,
  loadEffectiveSpendingConfig,
  type SpendingLimitLogger,
} from '../spending-limits';
import { loadSpendingConfigFromEnv, SpendingLedger } from '../payments';
import { jsonResponse } from './helpers/backend-contract';

/** GET /api/v1/agent/limits body builder. */
function limitsBody(input: {
  maxPerCall?: string;
  sessionBudget?: string;
  maxDeposit?: string;
}) {
  return {
    max_per_call: input.maxPerCall ?? '0.10',
    session_budget: input.sessionBudget ?? '0.15',
    max_deposit: input.maxDeposit ?? '200.00',
    currency: 'USDC',
    updated_at: null as string | null,
  };
}

function captureLogger(): { logger: SpendingLimitLogger; info: string[]; warn: string[] } {
  const info: string[] = [];
  const warn: string[] = [];
  return {
    logger: {
      info: (message) => info.push(message),
      warn: (message) => warn.push(message),
    },
    info,
    warn,
  };
}

describe('agent server spending limits (#944)', () => {
  describe('applyServerSpendingLimits', () => {
    it('takes the lower of the env and server value for each limit', () => {
      const envConfig = loadSpendingConfigFromEnv({});
      const { logger, info } = captureLogger();

      const effective = applyServerSpendingLimits(
        envConfig,
        limitsBody({
          maxPerCall: '0.005',
          sessionBudget: '0.10',
          maxDeposit: '25.00',
        }),
        logger
      );

      expect(effective.maxFeePerCallUsdc).toBe(0.005);
      expect(effective.feeBudgetUsdc).toBe(0.10);
      expect(effective.maxDepositUsdc).toBe(25.0);
      // The exact 7-decimal stroop cap follows the server limit.
      expect(effective.maxDepositAtomic).toBe('250000000');
      // It logged which one was used for every limit.
      expect(info.some((m) => m.includes('AGENT_MAX_FEE_PER_CALL'))).toBe(true);
      expect(info.some((m) => m.includes('AGENT_FEE_BUDGET'))).toBe(true);
      expect(info.some((m) => m.includes('AGENT_MAX_DEPOSIT'))).toBe(true);
    });

    it('compares large deposit caps as exact atomics instead of Number()', () => {
      const envConfig = loadSpendingConfigFromEnv({
        AGENT_MAX_DEPOSIT: '10000000000.0000002',
      });
      const { logger } = captureLogger();

      const effective = applyServerSpendingLimits(
        envConfig,
        limitsBody({ maxDeposit: '10000000000.0000001' }),
        logger
      );

      // The server cap is lower by one stroop even though both values round to
      // the same Number, so the exact atomic cap must follow the server.
      expect(effective.maxDepositAtomic).toBe('100000000000000001');
    });

    it('keeps exact fee caps in the returned config when the server value wins', () => {
      const envConfig = loadSpendingConfigFromEnv({
        AGENT_MAX_FEE_PER_CALL: '10000000000000',
        AGENT_FEE_BUDGET: '10000000000000',
      });
      const { logger } = captureLogger();

      const effective = applyServerSpendingLimits(
        envConfig,
        limitsBody({
          maxPerCall: '9999999999999.9999999',
          sessionBudget: '9999999999999.9999999',
        }),
        logger
      );

      // Number() would round both server caps to 10000000000000; the exact
      // 7-decimal atoms must still follow the server values.
      expect(effective.maxFeePerCallAtomic).toBe('99999999999999999999');
      expect(effective.feeBudgetAtomic).toBe('99999999999999999999');
    });

    it('keeps the env value when the server value is not lower', () => {
      const envConfig = loadSpendingConfigFromEnv({});
      const { logger, info } = captureLogger();

      const effective = applyServerSpendingLimits(
        envConfig,
        limitsBody({
          maxPerCall: '0.10',
          sessionBudget: '0.50',
          maxDeposit: '200.00',
        }),
        logger
      );

      expect(effective.maxFeePerCallUsdc).toBe(0.1);
      expect(effective.feeBudgetUsdc).toBe(0.5);
      expect(effective.maxDepositUsdc).toBe(50.0);
      // The env-parsed atomic cap is preserved unchanged.
      expect(effective.maxDepositAtomic).toBe(envConfig.maxDepositAtomic);
      expect(info.every((m) => m.includes('using env limit'))).toBe(true);
    });

    it('ignores an invalid or non-positive server value', () => {
      const envConfig = loadSpendingConfigFromEnv({});
      const { logger } = captureLogger();

      const effective = applyServerSpendingLimits(
        envConfig,
        limitsBody({ maxPerCall: '0', sessionBudget: 'not-a-number', maxDeposit: '-5' }),
        logger
      );

      expect(effective.maxFeePerCallUsdc).toBe(envConfig.maxFeePerCallUsdc);
      expect(effective.feeBudgetUsdc).toBe(envConfig.feeBudgetUsdc);
      expect(effective.maxDepositUsdc).toBe(envConfig.maxDepositUsdc);
    });
  });

  describe('loadEffectiveSpendingConfig', () => {
    it('fetches /api/v1/agent/limits and lowers the env limits', async () => {
      const { logger, info } = captureLogger();
      const fetchMock = jest.fn(async () =>
        jsonResponse(
          limitsBody({ maxPerCall: '0.005', sessionBudget: '0.10', maxDeposit: '25.00' })
        )
      );

      const effective = await loadEffectiveSpendingConfig({
        baseUrl: 'https://api.safetrust.test',
        sessionToken: 'agent-session-token',
        fetch: fetchMock as unknown as typeof globalThis.fetch,
        env: {},
        logger,
      });

      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.safetrust.test/api/v1/agent/limits',
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({
            Authorization: 'Bearer agent-session-token',
          }),
        })
      );
      expect(effective.maxFeePerCallUsdc).toBe(0.005);
      expect(effective.feeBudgetUsdc).toBe(0.10);
      expect(effective.maxDepositUsdc).toBe(25.0);
      expect(info.some((m) => m.includes('using server limit'))).toBe(true);
    });

    it('keeps the env limits and warns when the call fails', async () => {
      const { logger, warn } = captureLogger();
      const fetchMock = jest.fn(async () =>
        jsonResponse({ error: 'boom' }, 500)
      );

      const effective = await loadEffectiveSpendingConfig({
        baseUrl: 'https://api.safetrust.test',
        sessionToken: 'agent-session-token',
        fetch: fetchMock as unknown as typeof globalThis.fetch,
        env: {},
        logger,
      });

      const envConfig = loadSpendingConfigFromEnv({});
      expect(effective.maxFeePerCallUsdc).toBe(envConfig.maxFeePerCallUsdc);
      expect(effective.feeBudgetUsdc).toBe(envConfig.feeBudgetUsdc);
      expect(effective.maxDepositUsdc).toBe(envConfig.maxDepositUsdc);
      expect(warn).toHaveLength(1);
    });

    it('cancels the unread response body when the HTTP call fails', async () => {
      const { logger } = captureLogger();
      const cancel = jest.fn(async () => undefined);
      const fetchMock = jest.fn(async () => ({
        ok: false,
        status: 503,
        body: { cancel },
        json: jest.fn(),
      }));

      const effective = await loadEffectiveSpendingConfig({
        baseUrl: 'https://api.safetrust.test',
        sessionToken: 'agent-session-token',
        fetch: fetchMock as unknown as typeof globalThis.fetch,
        env: {},
        logger,
      });

      expect(cancel).toHaveBeenCalledTimes(1);
      expect(effective.maxFeePerCallUsdc).toBe(0.1);
    });

    it('keeps the env limits and warns when there is no session token', async () => {
      const { logger, warn } = captureLogger();
      const fetchMock = jest.fn();

      const effective = await loadEffectiveSpendingConfig({
        baseUrl: 'https://api.safetrust.test',
        sessionToken: '',
        fetch: fetchMock as unknown as typeof globalThis.fetch,
        env: {},
        logger,
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(effective.maxFeePerCallUsdc).toBe(0.1);
      expect(warn).toHaveLength(1);
    });

    it('reads the limits with the wallet session when there is no token', async () => {
      const { logger } = captureLogger();
      let auth: string | null = null;
      const effective = await loadEffectiveSpendingConfig({
        baseUrl: 'https://api.safetrust.test',
        walletSession: { getToken: async () => 'wallet-id-token' },
        fetch: async (_input, init) => {
          auth = new Headers(init?.headers).get('Authorization');
          return new Response(JSON.stringify({
            max_per_call: '0.0500000', session_budget: '0.5000000', max_deposit: '50.0000000',
            currency: 'USDC', updated_at: null,
          }));
        },
        env: {},
        logger,
      });

      expect(auth).toBe('Bearer wallet-id-token');
      expect(effective.maxFeePerCallUsdc).toBe(0.05);
    });

    it('stops waiting for a slow sign-in without cancelling it', async () => {
      jest.useFakeTimers();
      try {
        const { logger, warn } = captureLogger();
        const fetchMock = jest.fn();
        let finishSignIn: (token: string) => void = () => undefined;
        const signIn = new Promise<string>((resolve) => {
          finishSignIn = resolve;
        });

        const loading = loadEffectiveSpendingConfig({
          baseUrl: 'https://api.safetrust.test',
          walletSession: { getToken: () => signIn },
          fetch: fetchMock as unknown as typeof globalThis.fetch,
          env: {},
          logger,
        });
        await jest.advanceTimersByTimeAsync(5_000);

        expect((await loading).maxFeePerCallUsdc).toBe(0.1);
        expect(warn.join()).toContain('sign-in timed out');
        expect(fetchMock).not.toHaveBeenCalled();
        finishSignIn('late-token');
        await expect(signIn).resolves.toBe('late-token');
      } finally {
        jest.useRealTimers();
      }
    });

    it('applies server-lowered limits to the MPP SpendingLedger setup', async () => {
      const { logger } = captureLogger();
      const fetchMock = jest.fn(async () =>
        jsonResponse(
          limitsBody({ maxPerCall: '0.004', sessionBudget: '0.01', maxDeposit: '25.00' })
        )
      );

      const effective = await loadEffectiveSpendingConfig({
        baseUrl: 'https://api.safetrust.test',
        sessionToken: 'agent-session-token',
        fetch: fetchMock as unknown as typeof globalThis.fetch,
        env: { AGENT_PAYMENT_PROTOCOL: 'mpp' },
        logger,
      });

      expect(effective.paymentProtocol).toBe('mpp');
      const ledger = new SpendingLedger(effective);
      expect(ledger.getConfig().paymentProtocol).toBe('mpp');
      // 50000 atomic units = 0.005 USDC, above the server max_per_call of 0.004.
      expect(() =>
        ledger.reserveFeePayment(
          {
            scheme: 'mpp-charge',
            network: 'stellar:testnet',
            amount: '50000',
            asset: effective.expectedAssetContract ?? '',
            payTo: effective.expectedPayTo,
          },
          '/api/v1/properties/1/verification',
          'mpp'
        )
      ).toThrow(/AGENT_MAX_FEE_PER_CALL/);
    });

    it('keeps the env limits and warns when the body is malformed', async () => {
      const { logger, warn } = captureLogger();
      const fetchMock = jest.fn(async () =>
        jsonResponse({ max_per_call: '0.005' })
      );

      const effective = await loadEffectiveSpendingConfig({
        baseUrl: 'https://api.safetrust.test',
        sessionToken: 'agent-session-token',
        fetch: fetchMock as unknown as typeof globalThis.fetch,
        env: {},
        logger,
      });

      expect(effective.maxFeePerCallUsdc).toBe(0.1);
      expect(warn).toHaveLength(1);
    });
  });
});
