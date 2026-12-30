import { Account, Address, BASE_FEE, Contract, Keypair, Networks, TransactionBuilder, rpc, scValToNative } from '@stellar/stellar-sdk';
import { DepositSubmissionError, type SafeTrustApiClient } from '../api';
import { verifyAndSignDeposit } from '../deposit';
import type { SpendingLedger } from '../payments';
import { DepositOutcomeUnknownError, ScenarioBlockedError, type ScenarioApi } from './scenario';

/**
 * Backend work the live scenario depends on, per step. When a step fails the
 * way a missing piece would (404, unpayable 402), the run is reported as
 * blocked on these issues rather than as a broken scenario. A 401 is not one
 * of them: it means the session, or a supplied SAFETRUST_API_TOKEN, is invalid.
 */
export const STEP_DEPENDENCIES: Record<string, string[]> = {
  search_properties: ['#922'],
  verify_property_details: ['#926'],
  check_booking_conditions: ['#926'],
  hold_dates: ['#918', '#919', '#920', '#922', '#924'],
  create_booking: ['#918', '#920', '#922', '#924'],
  fund_deposit: ['#922'],
};

const MISSING_PIECE = /\b(404|405|501)\b|not found|cannot (get|post)|payment required|\b402\b/i;

async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof DepositOutcomeUnknownError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (MISSING_PIECE.test(message)) {
      throw new ScenarioBlockedError(name, STEP_DEPENDENCIES[name] ?? [], message.slice(0, 300));
    }
    throw error;
  }
}

/** Maps the scenario onto the agent's real API client and spending ledger. No mocks. */
export function createLiveScenarioApi(deps: {
  client: SafeTrustApiClient;
  ledger: SpendingLedger;
  /** Agent secret: used only to sign the verified deposit; never printed. */
  secretKey: string;
  rpcUrl: string;
  usdcContract: string;
  pollIntervalMs?: number;
  pollAttempts?: number;
}): ScenarioApi {
  const { client, ledger, secretKey, rpcUrl, usdcContract } = deps;
  const feeDuring = async <T>(fn: () => Promise<T>): Promise<{ value: T; feeUsdc: number }> => {
    const before = ledger.getFeesSpentUsdc();
    const value = await fn();
    return { value, feeUsdc: Number((ledger.getFeesSpentUsdc() - before).toFixed(7)) };
  };
  // x402 settlement hashes come back in PAYMENT-RESPONSE once #920 lands.
  const receiptNote = 'settlement link available after #920';

  return {
    searchProperties: (params) =>
      step('search_properties', async () => {
        const result = await client.searchProperties(params);
        return result.properties.map((property) => ({
          id: property.id,
          name: property.name,
          ...(property.bedrooms !== null ? { bedrooms: property.bedrooms } : {}),
          ...(property.maxGuests !== null ? { maxGuests: property.maxGuests } : {}),
          nightlyPriceUsdc: property.nightlyPriceUsdc,
          depositUsdc: property.depositUsdc,
        }));
      }),

    verifyPropertyDetails: async () => {
      throw new ScenarioBlockedError(
        'verify_property_details',
        STEP_DEPENDENCIES.verify_property_details ?? [],
        'the paid property-details service does not exist yet'
      );
    },

    checkBookingConditions: async () => {
      throw new ScenarioBlockedError(
        'check_booking_conditions',
        STEP_DEPENDENCIES.check_booking_conditions ?? [],
        'the paid booking-conditions service does not exist yet'
      );
    },

    holdDates: (stay) =>
      step('hold_dates', async () => {
        const { value: hold, feeUsdc } = await feeDuring(() => client.holdDates(stay));
        return {
          holdId: hold.holdId,
          totalUsdc: hold.totalUsdc ?? Number.NaN,
          depositUsdc: hold.depositUsdc ?? Number.NaN,
          feeUsdc,
          txHash: null,
          note: `held until ${hold.heldUntilFormatted}; ${receiptNote}`,
        };
      }),

    releaseHold: async (holdId) => {
      await client.releaseHold({ holdId });
    },

    createBooking: (stay) =>
      step('create_booking', async () => {
        const { value: booking, feeUsdc } = await feeDuring(() => client.createBooking(stay));
        return {
          bookingId: booking.bookingId,
          contractId: booking.contractId,
          totalUsdc: booking.totalUsdc ?? Number.NaN,
          depositUsdc: booking.depositUsdc,
          feeUsdc,
          txHash: null,
          note: receiptNote,
        };
      }),

    fundDeposit: (booking) =>
      step('fund_deposit', async () => {
        const record = client.getBooking(booking.bookingId);
        if (!record) throw new Error(`booking ${booking.bookingId} is unknown to the client`);
        // The scenario only reaches this call after the human said yes.
        const signed = verifyAndSignDeposit({
          bookingId: record.bookingId,
          unsignedXdr: record.unsignedXdr,
          expectedContractId: record.contractId,
          expectedAmountUsdc: record.depositUsdc,
          expectedAssetContract: usdcContract,
          network: 'testnet',
          secretKey,
          ledger,
          humanConfirmed: true,
        });
        const deposit = {
          bookingId: signed.bookingId,
          contractId: signed.contractId,
          amountUsdc: signed.amountUsdc,
          ...(signed.assetContract ? { assetContract: signed.assetContract } : {}),
          txHash: signed.txHash,
        };
        const submitted = await client
          .submitSignedDeposit({
            bookingId: signed.bookingId,
            contractId: signed.contractId,
            signedXdr: signed.signedXdr,
            txHash: signed.txHash,
            amountUsdc: signed.amountUsdc,
          })
          .catch((error: unknown) => {
            // A definitive 4xx never reached the network; anything else might have.
            if (error instanceof DepositSubmissionError && error.definitive) throw error;
            ledger.recordPendingDeposit(deposit);
            throw new DepositOutcomeUnknownError(
              signed.bookingId,
              signed.contractId,
              signed.txHash,
              error instanceof Error ? error.message : String(error)
            );
          });
        // A 202 stays pending until waitForFunded sees the reservation funded.
        if (submitted.confirmation === 'pending') ledger.recordPendingDeposit(deposit);
        else ledger.recordDeposit(deposit);
        return { txHash: signed.txHash };
      }),

    async waitForFunded(bookingId) {
      const attempts = deps.pollAttempts ?? 40;
      let status: 'funded' | 'not_funded' | 'unknown' = 'unknown';
      for (let i = 0; i < attempts; i += 1) {
        status = await client.reconcileBookingFunding(bookingId);
        if (status === 'funded') {
          ledger.confirmPendingDeposit(bookingId);
          return status;
        }
        await new Promise((resolve) => setTimeout(resolve, deps.pollIntervalMs ?? 3000));
      }
      return status;
    },

    async escrowBalanceUsdc(contractId) {
      const server = new rpc.Server(rpcUrl);
      const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), '0'), {
        fee: BASE_FEE,
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(new Contract(usdcContract).call('balance', new Address(contractId).toScVal()))
        .setTimeout(30)
        .build();
      const sim = await server.simulateTransaction(tx);
      if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error('could not read the escrow USDC balance');
      return Number(BigInt(scValToNative(sim.result.retval))) / 1e7;
    },
  };
}
