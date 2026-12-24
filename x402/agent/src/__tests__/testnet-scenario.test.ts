import { Keypair } from '@stellar/stellar-sdk';
import { SpendingLedger, loadSpendingConfigFromEnv, usdcToAtomic } from '../payments';
import { containsSecret } from '../testnet/redact';
import { SafeTrustApiClient } from '../api';
import { buildUnsignedFundEscrowXdr } from '../deposit';
import { createLiveScenarioApi } from '../testnet/live-api';
import {
  DepositOutcomeUnknownError,
  relativeStay,
  runBookingScenario,
  SCENARIO,
  ScenarioBlockedError,
  type BudgetView,
  type ScenarioApi,
} from '../testnet/scenario';

const platform = Keypair.random().publicKey();
const agent = Keypair.random();
const CONTRACT = 'CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K';

function ledgerWithBudget(budget: string): SpendingLedger {
  return new SpendingLedger(
    loadSpendingConfigFromEnv({ STELLAR_NETWORK: 'testnet', AGENT_FEE_BUDGET: budget, SAFETRUST_PLATFORM_WALLET: platform })
  );
}

function budgetOf(ledger: SpendingLedger): BudgetView {
  return {
    feesSpentUsdc: () => ledger.getFeesSpentUsdc(),
    remainingFeeBudgetUsdc: () => ledger.getRemainingFeeBudgetUsdc(),
    feeBudgetUsdc: () => ledger.getConfig().feeBudgetUsdc,
  };
}

/**
 * A backend that behaves like the finished #918–#926 API. Fees go through the
 * agent's real ledger exactly as @x402/fetch would: verifyBeforePay refuses a
 * fee over budget before anything is paid.
 */
function fakeBackend(ledger: SpendingLedger) {
  const calls: string[] = [];
  let escrowHeld = 0;
  const pay = (endpoint: string, amountUsdc: number) => {
    const requirement = ledger.verifyBeforePay({
      scheme: 'exact',
      network: 'stellar:testnet',
      amount: usdcToAtomic(amountUsdc),
      asset: { code: 'USDC', contract: ledger.getConfig().expectedAssetContract },
      payTo: platform,
    });
    ledger.recordFeePayment(requirement, endpoint);
    return `${endpoint.length}`.padStart(64, 'a');
  };
  const api: ScenarioApi = {
    async searchProperties(params) {
      calls.push(`search:${params.location}`);
      return [
        { id: 'villa', name: 'Villa Arenal Vista', bedrooms: 3, maxGuests: 6, nightlyPriceUsdc: 30, depositUsdc: 45 },
        { id: 'casa', name: 'Casa Bosque', bedrooms: 2, maxGuests: 4, nightlyPriceUsdc: 24, depositUsdc: 36 },
      ];
    },
    async verifyPropertyDetails() {
      calls.push('verify');
      return { feeUsdc: 0.005, txHash: pay('/details', 0.005), note: 'host verified' };
    },
    async checkBookingConditions() {
      calls.push('conditions');
      return { feeUsdc: 0.005, txHash: pay('/conditions', 0.005), note: 'no blockers' };
    },
    async holdDates() {
      calls.push('hold');
      return { holdId: 'hold-1', totalUsdc: 150, depositUsdc: 45, feeUsdc: 0.01, txHash: pay('/hold', 0.01), note: 'held 15 min' };
    },
    async releaseHold() {
      calls.push('release');
    },
    async createBooking() {
      calls.push('booking');
      const txHash = pay('/bookings', 0.1);
      return { bookingId: 'b-1', contractId: CONTRACT, totalUsdc: 150, depositUsdc: 45, feeUsdc: 0.1, txHash, note: '' };
    },
    async fundDeposit(booking) {
      calls.push('fund');
      escrowHeld += booking.depositUsdc;
      return { txHash: 'f'.repeat(64) };
    },
    async waitForFunded() {
      return 'funded';
    },
    async escrowBalanceUsdc() {
      return escrowHeld;
    },
  };
  return { api, calls, escrowHeld: () => escrowHeld };
}

const now = new Date('2026-12-18T15:00:00Z');

describe('relativeStay', () => {
  it('uses dates relative to today', () => {
    expect(relativeStay(now, 14, 5)).toEqual({ checkIn: '2027-01-01', checkOut: '2027-01-06' });
  });
});

describe('La Fortuna booking scenario', () => {
  it('funds the reservation with 0.120 USDC of fees and exactly 45.00 USDC in escrow', async () => {
    const ledger = ledgerWithBudget('0.15');
    const backend = fakeBackend(ledger);
    const lines: string[] = [];
    const result = await runBookingScenario({
      api: backend.api,
      budget: budgetOf(ledger),
      approve: async () => true,
      now,
      out: (line) => lines.push(line),
    });

    expect(result.status).toBe('funded');
    expect(result.feesUsdc).toBe(0.12);
    expect(result.depositUsdc).toBe(45);
    expect(backend.escrowHeld()).toBe(45);
    expect(backend.calls).toEqual(['search:La Fortuna', 'verify', 'conditions', 'hold', 'booking', 'fund']);
    expect(result.steps.map((step) => [step.action, step.costUsdc])).toEqual([
      ['search_properties', 0],
      ['verify_property_details', 0.005],
      ['check_booking_conditions', 0.005],
      ['hold_dates', 0.01],
      ['user confirmation', 0],
      ['create_booking', 0.1],
      ['fund_deposit', 0],
      ['wait for funded', 0],
      ['escrow balance', 0],
    ]);
    const output = lines.join('\n');
    expect(output).toContain('https://stellar.expert/explorer/testnet/tx/');
    expect(output).toMatch(/agent fees\s+0\.120 USDC/);
    expect(output).toMatch(/escrow deposit\s+45\.00 USDC/);
    expect(output).toMatch(/total\s+45\.120 USDC/);
    expect(output).toContain('105.00 USDC of a 150.00 USDC stay');
  });

  it('deposits nothing and pays no booking fee when the user declines', async () => {
    const ledger = ledgerWithBudget('0.15');
    const backend = fakeBackend(ledger);
    const result = await runBookingScenario({ api: backend.api, budget: budgetOf(ledger), approve: async () => false, now, out: () => {} });

    expect(result.status).toBe('declined');
    expect(backend.calls).not.toContain('booking');
    expect(backend.calls).not.toContain('fund');
    expect(backend.calls).toContain('release');
    expect(result.depositUsdc).toBe(0);
    expect(backend.escrowHeld()).toBe(0);
    expect(result.feesUsdc).toBe(0.02);
  });

  it('a 0.10 USDC budget stops before the booking fee is paid', async () => {
    const ledger = ledgerWithBudget('0.10');
    const backend = fakeBackend(ledger);
    const approve = jest.fn(async () => true);
    const result = await runBookingScenario({ api: backend.api, budget: budgetOf(ledger), approve, now, out: () => {} });

    expect(result.status).toBe('budget_stopped');
    expect(backend.calls).not.toContain('booking');
    expect(backend.calls).not.toContain('fund');
    expect(approve).not.toHaveBeenCalled();
    expect(result.feesUsdc).toBe(0.02);
    expect(ledger.getSummary().paidCalls.map((call) => call.endpoint)).not.toContain('/bookings');
  });

  it("the agent's ledger itself refuses an over-budget fee even if the pre-check were skipped", async () => {
    const ledger = ledgerWithBudget('0.10');
    const backend = fakeBackend(ledger);
    const stay = { propertyId: 'villa', checkIn: 'x', checkOut: 'y', guests: 4 };
    await backend.api.verifyPropertyDetails(stay);
    await backend.api.checkBookingConditions(stay);
    await backend.api.holdDates(stay);
    await expect(backend.api.createBooking({ ...stay, holdId: 'h' })).rejects.toThrow(/AGENT_FEE_BUDGET/);
    expect(ledger.getFeesSpentUsdc()).toBe(0.02);
  });

  it('reports a step that waits on unfinished backend work as blocked', async () => {
    const ledger = ledgerWithBudget('0.15');
    const backend = fakeBackend(ledger);
    backend.api.verifyPropertyDetails = async () => {
      throw new ScenarioBlockedError('verify_property_details', ['#926'], 'service does not exist yet');
    };
    const lines: string[] = [];
    const result = await runBookingScenario({ api: backend.api, budget: budgetOf(ledger), approve: async () => true, now, out: (line) => lines.push(line) });
    expect(result.status).toBe('blocked');
    expect(result.blockedBy).toEqual(['#926']);
    expect(backend.calls).not.toContain('hold');
    expect(lines.join('\n')).toContain('waiting on #926');
  });

  it('fails when the fees or the escrow amount are not exact', async () => {
    const ledger = ledgerWithBudget('0.15');
    const backend = fakeBackend(ledger);
    backend.api.escrowBalanceUsdc = async () => 44.99;
    const result = await runBookingScenario({ api: backend.api, budget: budgetOf(ledger), approve: async () => true, now, out: () => {} });
    expect(result.status).toBe('failed');
    expect(result.message).toMatch(/expected exactly 45\.00/);
  });

  it('does not sign a deposit that differs from the approved one', async () => {
    const ledger = ledgerWithBudget('0.15');
    const backend = fakeBackend(ledger);
    const createBooking = backend.api.createBooking;
    backend.api.createBooking = async (stay) => ({ ...(await createBooking(stay)), depositUsdc: 46 });
    const result = await runBookingScenario({ api: backend.api, budget: budgetOf(ledger), approve: async () => true, now, out: () => {} });
    expect(result.status).toBe('failed');
    expect(result.bookingId).toBe('b-1');
    expect(backend.calls).not.toContain('fund');
  });

  it('reports the deposit identifiers when its outcome is unknown', async () => {
    const ledger = ledgerWithBudget('0.15');
    const backend = fakeBackend(ledger);
    backend.api.fundDeposit = async () => {
      throw new DepositOutcomeUnknownError('b-1', CONTRACT, 'e'.repeat(64), 'socket hang up');
    };
    const result = await runBookingScenario({ api: backend.api, budget: budgetOf(ledger), approve: async () => true, now, out: () => {} });
    expect(result).toMatchObject({ status: 'failed', bookingId: 'b-1', contractId: CONTRACT, depositTxHash: 'e'.repeat(64) });
  });

  it('never prints a secret key, even when an error contains one', async () => {
    const ledger = ledgerWithBudget('0.15');
    const backend = fakeBackend(ledger);
    backend.api.holdDates = async () => {
      throw new Error(`signing failed for ${agent.secret()}`);
    };
    const lines: string[] = [];
    const result = await runBookingScenario({ api: backend.api, budget: budgetOf(ledger), approve: async () => true, now, out: (line) => lines.push(line) });
    expect(result.status).toBe('failed');
    expect(lines.some(containsSecret)).toBe(false);
    expect(lines.join('\n')).toContain('[REDACTED]');
  });

  it('matches the seeded prices', () => {
    expect(SCENARIO.nightlyPriceUsdc * SCENARIO.nights).toBe(SCENARIO.totalUsdc);
    expect(Object.values(SCENARIO.fees).reduce((sum, fee) => sum + fee, 0)).toBeCloseTo(SCENARIO.totalFeesUsdc, 10);
  });
});

describe('live scenario adapter', () => {
  function liveApi(baseFetch: typeof globalThis.fetch) {
    const ledger = ledgerWithBudget('0.15');
    const usdcContract = ledger.getConfig().expectedAssetContract;
    const client = new SafeTrustApiClient({ baseUrl: 'https://api.test', ledger, secretKey: agent.secret(), sessionToken: 'token', baseFetch });
    client.registerBooking({
      bookingId: 'b-1',
      propertyId: 'villa',
      contractId: CONTRACT,
      checkIn: '2027-01-01',
      checkOut: '2027-01-06',
      depositUsdc: 45,
      assetCode: 'USDC',
      assetContract: usdcContract,
      unsignedXdr: buildUnsignedFundEscrowXdr({ contractId: CONTRACT, signerPublicKey: agent.publicKey(), amountUsdc: 45, network: 'testnet' }),
      status: 'escrow_created',
      feePaidUsdc: 0.1,
    });
    const api = createLiveScenarioApi({ client, ledger, secretKey: agent.secret(), rpcUrl: 'https://rpc.test', usdcContract });
    return { api, ledger };
  }
  const booking = { bookingId: 'b-1', contractId: CONTRACT, depositUsdc: 45 };

  it('tracks the deposit as pending when the submit request is lost', async () => {
    const { api, ledger } = liveApi(async () => {
      throw new TypeError('fetch failed');
    });
    const error = await api.fundDeposit(booking).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DepositOutcomeUnknownError);
    expect((error as DepositOutcomeUnknownError).txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(ledger.getSummary().depositsPendingUsdc).toBe(45);
  });

  it('records nothing when SafeTrust definitively rejects the deposit', async () => {
    const { api, ledger } = liveApi(async () => new Response('bad xdr', { status: 400 }));
    const error = await api.fundDeposit(booking).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(DepositOutcomeUnknownError);
    expect(ledger.getSummary().depositsPendingUsdc).toBe(0);
  });

  it('reports an expired session token as an auth failure, not missing backend work', async () => {
    const { api } = liveApi(async () => new Response('Unauthorized', { status: 401 }));
    const error = await api
      .searchProperties({ location: 'La Fortuna', checkIn: '2027-01-01', checkOut: '2027-01-06', guests: 4 })
      .catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(ScenarioBlockedError);
    expect((error as Error).message).toContain('401');
  });
});
