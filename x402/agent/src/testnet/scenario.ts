import { createSafeWriter } from './redact';

/** The La Fortuna scenario from #931. Amounts in USDC. */
export const SCENARIO = {
  location: 'La Fortuna',
  propertyName: 'Villa Arenal Vista',
  guests: 4,
  nights: 5,
  /** Days from today to check-in: the API rejects past dates. */
  checkInOffsetDays: 14,
  nightlyPriceUsdc: 30,
  totalUsdc: 150,
  depositUsdc: 45,
  fees: {
    verify_property_details: 0.005,
    check_booking_conditions: 0.005,
    hold_dates: 0.01,
    create_booking: 0.1,
  },
  totalFeesUsdc: 0.12,
  feeBudgetUsdc: 0.15,
} as const;

export const EXPLORER_TX = 'https://stellar.expert/explorer/testnet/tx/';

export interface Stay {
  propertyId: string;
  checkIn: string;
  checkOut: string;
  guests: number;
}

export interface PropertyResult {
  id: string;
  name: string;
  bedrooms?: number;
  maxGuests?: number;
  nightlyPriceUsdc?: number;
  depositUsdc?: number;
}

export interface PaidResult {
  feeUsdc: number;
  txHash: string | null;
  note: string;
}

/** What the scenario needs from the backend. The live adapter maps it to the real API. */
export interface ScenarioApi {
  searchProperties(params: { location: string; checkIn: string; checkOut: string; guests: number }): Promise<PropertyResult[]>;
  verifyPropertyDetails(stay: Stay): Promise<PaidResult>;
  checkBookingConditions(stay: Stay): Promise<PaidResult>;
  holdDates(stay: Stay): Promise<PaidResult & { holdId: string; totalUsdc: number; depositUsdc: number }>;
  releaseHold?(holdId: string): Promise<void>;
  createBooking(stay: Stay & { holdId: string }): Promise<PaidResult & { bookingId: string; contractId: string; totalUsdc: number; depositUsdc: number }>;
  /** Verifies, signs and submits the deposit with the agent wallet. */
  fundDeposit(booking: { bookingId: string; contractId: string; depositUsdc: number }): Promise<{ txHash: string }>;
  waitForFunded(bookingId: string, txHash: string): Promise<'funded' | 'not_funded' | 'unknown'>;
  /** USDC held by the escrow contract, if the adapter can read it on-chain. */
  escrowBalanceUsdc?(contractId: string): Promise<number>;
}

/** The fee budget as the agent's spending ledger sees it. */
export interface BudgetView {
  feesSpentUsdc(): number;
  remainingFeeBudgetUsdc(): number;
  feeBudgetUsdc(): number;
}

/** Thrown by an adapter when a step needs backend work that has not landed yet. */
export class ScenarioBlockedError extends Error {
  constructor(
    readonly step: string,
    readonly issues: string[],
    message: string
  ) {
    super(message);
    this.name = 'ScenarioBlockedError';
  }
}

/**
 * The signed deposit was sent but its outcome is unknown: it may be locked in
 * escrow. Carries what an operator needs to check it.
 */
export class DepositOutcomeUnknownError extends Error {
  constructor(
    readonly bookingId: string,
    readonly contractId: string,
    readonly txHash: string,
    reason: string
  ) {
    super(`deposit outcome unknown for booking ${bookingId} (escrow ${contractId}, tx ${txHash}); check it before retrying: ${reason}`);
    this.name = 'DepositOutcomeUnknownError';
  }
}

export type ScenarioStatus = 'funded' | 'declined' | 'budget_stopped' | 'blocked' | 'failed';

export interface ScenarioStep {
  phase: string;
  action: string;
  costUsdc: number;
  txHash: string | null;
  note: string;
}

export interface ScenarioResult {
  status: ScenarioStatus;
  steps: ScenarioStep[];
  feesUsdc: number;
  depositUsdc: number;
  message: string;
  stay?: Stay;
  bookingId?: string;
  contractId?: string;
  /** Set when a submitted deposit's outcome is unknown. */
  depositTxHash?: string;
  blockedBy?: string[];
}

const round7 = (value: number): number => Math.round(value * 1e7) / 1e7;
const usdc = (value: number): string => value.toFixed(3);

/** Check-in `offsetDays` from today (UTC), check-out `nights` later, as YYYY-MM-DD. */
export function relativeStay(now: Date, offsetDays: number, nights: number): { checkIn: string; checkOut: string } {
  const day = (offset: number) => {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset));
    return date.toISOString().slice(0, 10);
  };
  return { checkIn: day(offsetDays), checkOut: day(offsetDays + nights) };
}

export async function runBookingScenario(deps: {
  api: ScenarioApi;
  budget: BudgetView;
  /** Asks the human. Returns true only for an explicit yes. */
  approve: (prompt: string) => Promise<boolean>;
  now?: Date;
  out?: (line: string) => void;
}): Promise<ScenarioResult> {
  const { api, budget, approve } = deps;
  const out = deps.out ? createSafeWriter(deps.out) : createSafeWriter();
  const steps: ScenarioStep[] = [];
  let depositUsdc = 0;

  const record = (phase: string, action: string, costUsdc: number, txHash: string | null, note: string) => {
    steps.push({ phase, action, costUsdc, txHash, note });
    const cost = costUsdc === 0 ? 'free'.padEnd(11) : `${usdc(costUsdc)} USDC`.padEnd(11);
    out(`${phase.padEnd(12)} ${action.padEnd(26)} ${cost} ${note}${txHash ? `  ${EXPLORER_TX}${txHash}` : ''}`);
  };

  const finish = (status: ScenarioStatus, message: string, extra: Partial<ScenarioResult> = {}): ScenarioResult => {
    const feesUsdc = round7(budget.feesSpentUsdc());
    out('');
    out('Spending summary');
    out(`  agent fees        ${usdc(feesUsdc)} USDC  (budget ${usdc(budget.feeBudgetUsdc())}, remaining ${usdc(budget.remainingFeeBudgetUsdc())})`);
    out(`  escrow deposit    ${depositUsdc.toFixed(2)} USDC`);
    out(`  total             ${usdc(round7(feesUsdc + depositUsdc))} USDC`);
    if (status === 'funded') {
      out(`  rental balance    ${(SCENARIO.totalUsdc - SCENARIO.depositUsdc).toFixed(2)} USDC of a ${SCENARIO.totalUsdc.toFixed(2)} USDC stay, due later`);
    }
    out(`Result: ${status.toUpperCase()} — ${message}`);
    return { status, steps, feesUsdc, depositUsdc, message, ...extra };
  };

  /** Stops before a paid step the budget cannot cover, so the fee is never paid. */
  const canAfford = (action: string, feeUsdc: number): boolean => {
    if (budget.remainingFeeBudgetUsdc() + 1e-9 >= feeUsdc) return true;
    record('stopped', action, 0, null, `needs ${usdc(feeUsdc)} USDC but only ${usdc(budget.remainingFeeBudgetUsdc())} USDC of the fee budget is left; not paid`);
    return false;
  };

  const { checkIn, checkOut } = relativeStay(deps.now ?? new Date(), SCENARIO.checkInOffsetDays, SCENARIO.nights);
  out(`Scenario: ${SCENARIO.guests} guests in ${SCENARIO.location}, ${checkIn} to ${checkOut} (${SCENARIO.nights} nights)`);
  out('');

  let stay: Stay | undefined;
  let activeHoldId: string | null = null;
  try {
    // 1. Discovery
    const found = await api.searchProperties({ location: SCENARIO.location, checkIn, checkOut, guests: SCENARIO.guests });
    const property = found.find((item) => item.name === SCENARIO.propertyName);
    record('1 Discovery', 'search_properties', 0, null, `${found.length} found${property ? `, picked ${property.name}` : ''}`);
    if (!property) return finish('failed', `${SCENARIO.propertyName} was not in the results; apply the La Fortuna seed`);
    stay = { propertyId: property.id, checkIn, checkOut, guests: SCENARIO.guests };

    // 2. Checks
    for (const action of ['verify_property_details', 'check_booking_conditions'] as const) {
      if (!canAfford(action, SCENARIO.fees[action])) return finish('budget_stopped', `stopped before ${action}`, { stay });
      const result = action === 'verify_property_details' ? await api.verifyPropertyDetails(stay) : await api.checkBookingConditions(stay);
      record('2 Checks', action, result.feeUsdc, result.txHash, result.note);
    }

    // 3. Hold
    if (!canAfford('hold_dates', SCENARIO.fees.hold_dates)) return finish('budget_stopped', 'stopped before hold_dates', { stay });
    const hold = await api.holdDates(stay);
    record('3 Hold', 'hold_dates', hold.feeUsdc, hold.txHash, hold.note);
    activeHoldId = hold.holdId;
    if (
      !Number.isFinite(hold.totalUsdc) ||
      !Number.isFinite(hold.depositUsdc) ||
      Math.abs(hold.totalUsdc - SCENARIO.totalUsdc) > 1e-9 ||
      Math.abs(hold.depositUsdc - SCENARIO.depositUsdc) > 1e-9
    ) {
      try {
        await api.releaseHold?.(hold.holdId);
      } catch (error) {
        return finish('failed', `could not release hold: ${error instanceof Error ? error.message : String(error)}`, { stay });
      }
      activeHoldId = null;
      return finish('failed', `quote ${hold.totalUsdc} total / ${hold.depositUsdc} deposit does not match the seeded ${SCENARIO.totalUsdc} / ${SCENARIO.depositUsdc}`, { stay });
    }

    // The booking fee must fit before the human is even asked.
    if (!canAfford('create_booking', SCENARIO.fees.create_booking)) {
      try {
        await api.releaseHold?.(hold.holdId);
      } catch (error) {
        return finish('failed', `could not release hold: ${error instanceof Error ? error.message : String(error)}`, { stay });
      }
      activeHoldId = null;
      return finish('budget_stopped', 'the fee budget cannot cover the booking fee; nothing was booked or deposited', { stay });
    }

    // 4. Approval
    const prompt = `Book ${property.name} (${checkIn} to ${checkOut}) and lock ${hold.depositUsdc.toFixed(2)} USDC in escrow?`;
    const approved = await approve(prompt);
    record('4 Approval', 'user confirmation', 0, null, `"${prompt}" -> ${approved ? 'yes' : 'no'}`);
    if (!approved) {
      try {
        await api.releaseHold?.(hold.holdId);
      } catch (error) {
        return finish('failed', `could not release hold: ${error instanceof Error ? error.message : String(error)}`, { stay });
      }
      activeHoldId = null;
      return finish('declined', 'the user declined; no booking fee paid and nothing deposited', { stay });
    }

    // 5. Booking
    activeHoldId = null;
    const booking = await api.createBooking({ ...stay, holdId: hold.holdId });
    record('5 Booking', 'create_booking', booking.feeUsdc, booking.txHash, `escrow ${booking.contractId}`);

    if (
      !Number.isFinite(booking.totalUsdc) ||
      !Number.isFinite(booking.depositUsdc) ||
      Math.abs(booking.totalUsdc - hold.totalUsdc) > 1e-9 ||
      Math.abs(booking.depositUsdc - hold.depositUsdc) > 1e-9
    ) {
      return finish('failed', `booking ${booking.totalUsdc} total / ${booking.depositUsdc} deposit does not match the approved quote ${hold.totalUsdc} / ${hold.depositUsdc}`, { stay, bookingId: booking.bookingId, contractId: booking.contractId });
    }

    // 6. Escrow
    const funding = await api.fundDeposit(booking);
    depositUsdc = booking.depositUsdc;
    record('6 Escrow', 'fund_deposit', 0, funding.txHash, `${booking.depositUsdc.toFixed(2)} USDC deposit signed by the agent wallet`);
    const status = await api.waitForFunded(booking.bookingId, funding.txHash);
    record('6 Escrow', 'wait for funded', 0, null, status);
    const ids = { stay, bookingId: booking.bookingId, contractId: booking.contractId };
    if (status !== 'funded') return finish('failed', `reservation did not become funded (${status})`, ids);

    // Acceptance checks.
    const fees = round7(budget.feesSpentUsdc());
    if (Math.abs(fees - SCENARIO.totalFeesUsdc) > 1e-9) {
      return finish('failed', `agent fees were ${fees} USDC, expected ${SCENARIO.totalFeesUsdc}`, ids);
    }
    if (api.escrowBalanceUsdc) {
      const held = await api.escrowBalanceUsdc(booking.contractId);
      if (Math.abs(held - SCENARIO.depositUsdc) > 1e-9) {
        return finish('failed', `escrow holds ${held} USDC, expected exactly ${SCENARIO.depositUsdc.toFixed(2)}`, ids);
      }
      record('check', 'escrow balance', 0, null, `${held.toFixed(2)} USDC held by ${booking.contractId}`);
    }
    return finish('funded', 'reservation funded', ids);
  } catch (error) {
    let releaseFailure: string | null = null;
    if (activeHoldId) {
      try {
        await api.releaseHold?.(activeHoldId);
      } catch (releaseError) {
        releaseFailure = releaseError instanceof Error ? releaseError.message : String(releaseError);
      }
      activeHoldId = null;
    }
    if (error instanceof ScenarioBlockedError) {
      record('blocked', error.step, 0, null, `${error.message} (waiting on ${error.issues.join(', ')})`);
      return finish('blocked', `${error.step} needs ${error.issues.join(', ')}`, { ...(stay ? { stay } : {}), blockedBy: error.issues });
    }
    if (error instanceof DepositOutcomeUnknownError) {
      const { bookingId, contractId, txHash } = error;
      return finish('failed', error.message, { ...(stay ? { stay } : {}), bookingId, contractId, depositTxHash: txHash });
    }
    const baseMessage = error instanceof Error ? error.message : String(error);
    const message = releaseFailure ? `${baseMessage}; hold release failed: ${releaseFailure}` : baseMessage;
    return finish('failed', message, stay ? { stay } : {});
  }
}
