import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import type { MppChallengeInfo } from '@safetrust/mpp';
import {
  wrapFetchWithPayment,
  x402Client,
  x402HTTPClient,
  type PaymentRequirements,
  type SchemeNetworkClient,
} from '@x402/fetch';
import {
  ExactStellarScheme,
  STELLAR_PUBNET_CAIP2,
  STELLAR_TESTNET_CAIP2,
  USDC_PUBNET_ADDRESS,
  USDC_TESTNET_ADDRESS,
  convertToTokenAmount,
  createEd25519Signer,
  type ClientStellarSigner,
  type RpcConfig,
} from '@x402/stellar';

export type StellarNetworkName = 'testnet' | 'mainnet';
export type PaymentProtocol = 'x402' | 'mpp';

export interface AgentSpendingConfig {
  /** Maximum fee per call in USDC (default: 0.10) */
  maxFeePerCallUsdc: number;
  /** Maximum cumulative fee budget for the session in USDC (default: 0.50) */
  feeBudgetUsdc: number;
  /** Maximum escrow deposit in USDC (default: 50.00) */
  maxDepositUsdc: number;
  /**
   * Optional exact 7-decimal atomic cap (stroops) for a paid call, parsed
   * directly from the configured decimal text without a Number() round-trip.
   */
  maxFeePerCallAtomic?: string;
  /**
   * Optional exact 7-decimal atomic cap (stroops) for the session fee budget,
   * parsed without a Number() round-trip.
   */
  feeBudgetAtomic?: string;
  /**
   * Optional exact 7-decimal atomic cap (stroops) parsed directly from the
   * configured decimal text without a Number() round-trip.
   */
  maxDepositAtomic?: string;
  /** Maximum Stellar transaction fee in XLM for signed deposits (default: 1.0) */
  maxTxFeeXlm?: number;
  /** Stellar network name: 'testnet' (default) or 'mainnet' */
  network: StellarNetworkName;
  /** Expected SafeTrust platform wallet (payTo) address */
  expectedPayTo: string;
  /** Expected USDC SEP-41 contract address for the configured network */
  expectedAssetContract?: string;
  /** Active paid-endpoint protocol: 'x402' (default) or 'mpp' */
  paymentProtocol?: PaymentProtocol;
  /** Soroban RPC URL (STELLAR_RPC_URL); required on mainnet for x402 */
  stellarRpcUrl?: string;
}

export interface Raw402Requirement {
  scheme?: string;
  network?: string;
  amount?: string | number;
  max_amount_usdc?: number | string;
  maxAmountRequired?: string | number;
  asset?:
    | string
    | {
        code?: string;
        contract?: string;
        issuer?: string;
      };
  payTo?: string;
  pay_to?: string;
  facilitator_url?: string;
  facilitatorUrl?: string;
  maxTimeoutSeconds?: number;
  description?: string;
  extra?: Record<string, unknown>;
}

export interface NormalizedPaymentRequirement {
  scheme: string;
  network: string;
  amountUsdc: number;
  amountAtomic: string;
  assetCode: string;
  assetContract: string;
  payTo: string;
  facilitatorUrl?: string;
  description?: string;
}

export interface PaidCallRecord {
  id: string;
  protocol: PaymentProtocol;
  endpoint: string;
  amountUsdc: number;
  amountAtomic: string;
  assetContract: string;
  network: string;
  payTo: string;
  txHash?: string;
  timestamp: string;
}

export interface FeeReservation {
  id: string;
  protocol: PaymentProtocol;
  endpoint: string;
  requirement: NormalizedPaymentRequirement;
  status: 'reserved' | 'settled' | 'released';
  /** True only after a paid retry ended with an ambiguous outcome and is eligible for external reconciliation. */
  reconcilable: boolean;
  /**
   * Hex SHA-256 of the payment header the paid retry sent (`PAYMENT-SIGNATURE`,
   * else `X-Payment`). SafeTrust looks the fee settlement up by this hash.
   */
  proofHash?: string;
  createdAt: string;
}

export type FeeSettlementStatus = 'settled' | 'not_settled' | 'unknown';

export type FeeSettlementResolver = (
  reservation: Readonly<FeeReservation>
) => Promise<FeeSettlementStatus> | FeeSettlementStatus;

export interface ReconcileFeeReservationResult {
  status: 'settled' | 'released' | 'pending';
  reservation: FeeReservation;
  paidCall?: PaidCallRecord;
}

export class PendingPaymentSettlementError extends Error {
  public readonly code = 'PAYMENT_SETTLEMENT_PENDING' as const;
  public readonly reservationId: string;
  public readonly protocol: PaymentProtocol;
  public readonly endpoint: string;
  public readonly amountUsdc: number;
  public readonly cause?: unknown;

  constructor(params: {
    reservation: FeeReservation;
    cause?: unknown;
    message?: string;
  }) {
    const causeMsg =
      params.cause instanceof Error
        ? params.cause.message
        : params.cause !== undefined
          ? String(params.cause)
          : 'unknown transport failure';
    super(
      params.message ??
        `Paid ${params.reservation.protocol} retry failed with ambiguous settlement (${causeMsg}). Fee reservation "${params.reservation.id}" (${params.reservation.requirement.amountUsdc.toFixed(2)} USDC) remains pending until reconciled.`
    );
    this.name = 'PendingPaymentSettlementError';
    this.reservationId = params.reservation.id;
    this.protocol = params.reservation.protocol;
    this.endpoint = params.reservation.endpoint;
    this.amountUsdc = params.reservation.requirement.amountUsdc;
    this.cause = params.cause;
  }
}

export interface DepositRecord {
  bookingId: string;
  contractId: string;
  amountUsdc: number;
  amountAtomic: string;
  assetContract: string;
  network: string;
  txHash?: string;
  timestamp: string;
}

export interface SpendingSummary {
  feesSpentUsdc: number;
  feesReservedUsdc: number;
  feeBudgetUsdc: number;
  remainingFeeBudgetUsdc: number;
  maxFeePerCallUsdc: number;
  depositsLockedUsdc: number;
  /**
   * Deposits SafeTrust accepted as `pending_confirmation` (202) that it has
   * not reported funded yet. Kept apart from `depositsLockedUsdc`; they still
   * passed the AGENT_MAX_DEPOSIT check when recorded.
   */
  depositsPendingUsdc: number;
  maxDepositUsdc: number;
  network: StellarNetworkName;
  caip2Network: string;
  paymentProtocol: PaymentProtocol;
  expectedPayTo: string;
  expectedAssetContract: string;
  paidCalls: PaidCallRecord[];
  pendingFeeReservations: FeeReservation[];
  deposits: DepositRecord[];
  pendingDeposits: DepositRecord[];
  formatted: string;
}

export class SpendingLimitError extends Error {
  public readonly code:
    | 'FEE_PER_CALL_EXCEEDED'
    | 'FEE_BUDGET_EXCEEDED'
    | 'DEPOSIT_LIMIT_EXCEEDED'
    | 'UNTRUSTED_PAY_TO'
    | 'NETWORK_MISMATCH'
    | 'ASSET_MISMATCH'
    | 'INVALID_REQUIREMENT'
    | 'HUMAN_CONFIRMATION_REQUIRED';

  constructor(
    code: SpendingLimitError['code'],
    message: string
  ) {
    super(message);
    this.name = 'SpendingLimitError';
    this.code = code;
  }
}

const USDC_DECIMALS = 7;
const STROOPS_PER_USDC = 10_000_000;

/**
 * Resolve the CAIP-2 network identifier used by @x402/stellar and SafeTrust.
 */
/**
 * Hex SHA-256 of a raw x402 payment header, as SafeTrust stores it to let the
 * payer look up the settlement of that proof.
 */
export function paymentProofHash(paymentHeader: string): string {
  return createHash('sha256').update(paymentHeader).digest('hex');
}

export function toCaip2Network(network: StellarNetworkName): string {
  return network === 'mainnet' ? STELLAR_PUBNET_CAIP2 : STELLAR_TESTNET_CAIP2;
}

/**
 * Check if a network string matches the configured Stellar network.
 * Accepts both "stellar:mainnet" and "stellar:pubnet" for mainnet,
 * and "stellar:testnet" for testnet.
 */
export function isMatchingStellarNetwork(
  candidate: string,
  expected: StellarNetworkName
): boolean {
  const normalized = candidate.trim().toLowerCase();
  if (expected === 'testnet') {
    return normalized === 'stellar:testnet' || normalized === 'testnet';
  }
  return (
    normalized === 'stellar:mainnet' ||
    normalized === 'stellar:pubnet' ||
    normalized === 'mainnet' ||
    normalized === 'pubnet'
  );
}

/**
 * Default USDC contract address for the given Stellar network.
 */
export function getDefaultUsdcContract(network: StellarNetworkName): string {
  return network === 'mainnet' ? USDC_PUBNET_ADDRESS : USDC_TESTNET_ADDRESS;
}

/**
 * Expand a positive decimal string or finite JS number into an exact base-10
 * digit string without scientific notation (e.g. "1e-7" -> "0.0000001",
 * "45.000000099999999" -> "45.000000099999999").
 */
function decimalInputToExactString(value: number | string): string {
  const raw =
    typeof value === 'string'
      ? value.trim().toLowerCase()
      : String(value).trim().toLowerCase();
  const match = raw.match(/^\+?(\d+(?:\.\d*)?|\.\d+)(?:e([+-]?\d+))?$/);
  if (!match) {
    throw new SpendingLimitError(
      'INVALID_REQUIREMENT',
      `Cap amount must be a positive finite decimal, got: ${value}`
    );
  }
  const mantissa = match[1];
  const exp = match[2] ? Number.parseInt(match[2], 10) : 0;
  const [intDigits = '', fracDigits = ''] = mantissa.split('.');
  const digits = intDigits + fracDigits;
  if (/^0*$/.test(digits)) {
    throw new SpendingLimitError(
      'INVALID_REQUIREMENT',
      `Cap amount must be greater than zero, got: ${value}`
    );
  }
  const decimalPos = intDigits.length + exp;

  if (decimalPos <= 0) {
    return `0.${'0'.repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${digits}${'0'.repeat(decimalPos - digits.length)}`;
  }
  return `${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

/**
 * Convert a configured decimal cap (USDC or XLM, as string or number) to the
 * largest whole 7-decimal atomic unit (stroop) that does NOT exceed the
 * configured value (rounds down). When passed a string, parses the original
 * decimal text directly without a Number() round-trip.
 */
export function decimalCapToMaxAtomic(amount: number | string): bigint {
  if (typeof amount === 'number' && (!Number.isFinite(amount) || amount <= 0)) {
    throw new SpendingLimitError(
      'INVALID_REQUIREMENT',
      `Cap amount must be a positive finite number, got: ${amount}`
    );
  }
  const decStr = decimalInputToExactString(amount);
  const [intPart, fracPart = ''] = decStr.split('.');
  const truncatedFrac = fracPart.slice(0, USDC_DECIMALS).padEnd(USDC_DECIMALS, '0');
  return BigInt(`${intPart || '0'}${truncatedFrac}`);
}

/**
 * Return true if `amount` (number or decimal string) has no non-zero fractional
 * digits beyond 7 decimal places. When passed a string, checks the raw decimal
 * text directly without a Number() round-trip.
 */
export function isExact7DecimalAmount(amount: number | string): boolean {
  if (typeof amount === 'number' && (!Number.isFinite(amount) || amount <= 0)) {
    return false;
  }
  try {
    const decStr = decimalInputToExactString(amount);
    const [, fracPart = ''] = decStr.split('.');
    if (fracPart.length <= USDC_DECIMALS) {
      return true;
    }
    return /^0*$/.test(fracPart.slice(USDC_DECIMALS));
  } catch {
    return false;
  }
}

/**
 * Convert a decimal USDC number (e.g. 0.10) to 7-decimal atomic units ("1000000").
 */
export function usdcToAtomic(amountUsdc: number): string {
  if (!Number.isFinite(amountUsdc) || amountUsdc <= 0) {
    throw new SpendingLimitError(
      'INVALID_REQUIREMENT',
      `Payment amount must be a positive finite number, got: ${amountUsdc}`
    );
  }
  const fixed = amountUsdc.toFixed(USDC_DECIMALS);
  return convertToTokenAmount(fixed, USDC_DECIMALS);
}

/**
 * Convert an atomic 7-decimal string (e.g. "1000000") to a decimal USDC number (0.10).
 */
export function atomicToUsdc(atomic: string): number {
  if (!/^\d+$/.test(atomic)) {
    throw new SpendingLimitError(
      'INVALID_REQUIREMENT',
      `Atomic amount must be a positive integer string, got: ${atomic}`
    );
  }
  const value = Number(BigInt(atomic)) / STROOPS_PER_USDC;
  if (!Number.isFinite(value) || value <= 0) {
    throw new SpendingLimitError(
      'INVALID_REQUIREMENT',
      `Atomic amount must be greater than zero, got: ${atomic}`
    );
  }
  return Number(value.toFixed(USDC_DECIMALS));
}

/**
 * Round a USDC amount to 7 decimal places to avoid IEEE-754 drift.
 */
function roundUsdc(amount: number): number {
  return Number(amount.toFixed(USDC_DECIMALS));
}

/**
 * Parse AGENT_PAYMENT_PROTOCOL from environment variables (defaults to 'x402').
 */
export function loadPaymentProtocolFromEnv(
  env: NodeJS.ProcessEnv = process.env
): PaymentProtocol {
  const rawProtocol = (env.AGENT_PAYMENT_PROTOCOL ?? 'x402')
    .trim()
    .toLowerCase();
  if (rawProtocol !== 'x402' && rawProtocol !== 'mpp') {
    throw new Error(
      `Invalid AGENT_PAYMENT_PROTOCOL "${env.AGENT_PAYMENT_PROTOCOL}". Must be "x402" or "mpp".`
    );
  }
  return rawProtocol;
}

/**
 * Parse spending configuration from environment variables with testnet defaults.
 */
export function loadSpendingConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): AgentSpendingConfig {
  const rawNetwork = (env.STELLAR_NETWORK ?? 'testnet').trim().toLowerCase();
  if (rawNetwork !== 'testnet' && rawNetwork !== 'mainnet') {
    throw new Error(
      `Invalid STELLAR_NETWORK "${env.STELLAR_NETWORK}". Must be "testnet" or "mainnet".`
    );
  }
  const network: StellarNetworkName = rawNetwork;
  const paymentProtocol = loadPaymentProtocolFromEnv(env);

  const parsePositiveNumber = (
    raw: string | undefined,
    fallback: number,
    name: string
  ): number => {
    if (raw === undefined || raw.trim() === '') return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`Invalid ${name}: must be a positive finite number`);
    }
    return parsed;
  };

  const rawMaxFeePerCall =
    env.AGENT_MAX_FEE_PER_CALL !== undefined &&
    env.AGENT_MAX_FEE_PER_CALL.trim() !== ''
      ? env.AGENT_MAX_FEE_PER_CALL.trim()
      : undefined;
  const maxFeePerCallUsdc = parsePositiveNumber(
    rawMaxFeePerCall,
    0.1,
    'AGENT_MAX_FEE_PER_CALL'
  );
  const maxFeePerCallAtomic = decimalCapToMaxAtomic(
    rawMaxFeePerCall ?? '0.1'
  ).toString();
  const rawFeeBudget =
    env.AGENT_FEE_BUDGET !== undefined && env.AGENT_FEE_BUDGET.trim() !== ''
      ? env.AGENT_FEE_BUDGET.trim()
      : undefined;
  const feeBudgetUsdc = parsePositiveNumber(
    rawFeeBudget,
    0.5,
    'AGENT_FEE_BUDGET'
  );
  const feeBudgetAtomic = decimalCapToMaxAtomic(
    rawFeeBudget ?? '0.5'
  ).toString();
  const rawMaxDeposit =
    env.AGENT_MAX_DEPOSIT !== undefined && env.AGENT_MAX_DEPOSIT.trim() !== ''
      ? env.AGENT_MAX_DEPOSIT.trim()
      : env.AGENT_MAX_deposit !== undefined && env.AGENT_MAX_deposit.trim() !== ''
        ? env.AGENT_MAX_deposit.trim()
        : undefined;
  const maxDepositUsdc = parsePositiveNumber(
    rawMaxDeposit,
    50.0,
    'AGENT_MAX_DEPOSIT'
  );
  const maxDepositAtomic = decimalCapToMaxAtomic(
    rawMaxDeposit ?? '50.0'
  ).toString();
  const maxTxFeeXlm = parsePositiveNumber(
    env.AGENT_MAX_TX_FEE_XLM,
    1.0,
    'AGENT_MAX_TX_FEE_XLM'
  );

  const expectedPayTo = (
    env.SAFETRUST_PLATFORM_WALLET ??
    env.AGENT_EXPECTED_PAY_TO ??
    'GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57'
  ).trim();

  const expectedAssetContract = (
    env.SAFETRUST_USDC_CONTRACT ?? getDefaultUsdcContract(network)
  ).trim();

  // Note: no mainnet RPC guard here. The effective configuration may come
  // from a supplied ledger / explicit override / payment-protocol override
  // rather than the environment, so createPaymentFetch enforces the
  // mainnet STELLAR_RPC_URL requirement against the effective x402 config.
  const stellarRpcUrl = env.STELLAR_RPC_URL?.trim() || undefined;

  return {
    maxFeePerCallUsdc,
    feeBudgetUsdc,
    maxDepositUsdc,
    maxFeePerCallAtomic,
    feeBudgetAtomic,
    maxDepositAtomic,
    maxTxFeeXlm,
    network,
    expectedPayTo,
    expectedAssetContract,
    paymentProtocol,
    stellarRpcUrl,
  };
}

/**
 * Normalize either a SafeTrust 402 requirement object or a standard x402 v2
 * PaymentRequirements object into a single validated structure.
 */
export function normalize402Requirement(
  raw: Raw402Requirement
): NormalizedPaymentRequirement {
  if (!raw || typeof raw !== 'object') {
    throw new SpendingLimitError(
      'INVALID_REQUIREMENT',
      '402 requirement is missing or not an object'
    );
  }

  const scheme = typeof raw.scheme === 'string' ? raw.scheme.trim() : 'exact';
  const network = typeof raw.network === 'string' ? raw.network.trim() : '';
  if (!network) {
    throw new SpendingLimitError(
      'INVALID_REQUIREMENT',
      '402 requirement is missing network'
    );
  }

  const payTo = (
    typeof raw.payTo === 'string'
      ? raw.payTo
      : typeof raw.pay_to === 'string'
        ? raw.pay_to
        : ''
  ).trim();
  if (!payTo) {
    throw new SpendingLimitError(
      'INVALID_REQUIREMENT',
      '402 requirement is missing payTo address'
    );
  }

  let assetCode = 'USDC';
  let assetContract = '';
  if (typeof raw.asset === 'string') {
    assetContract = raw.asset.trim();
  } else if (raw.asset && typeof raw.asset === 'object') {
    if (typeof raw.asset.code === 'string' && raw.asset.code.trim()) {
      assetCode = raw.asset.code.trim();
    }
    if (typeof raw.asset.contract === 'string') {
      assetContract = raw.asset.contract.trim();
    }
  }

  if (!assetContract) {
    throw new SpendingLimitError(
      'INVALID_REQUIREMENT',
      '402 requirement is missing asset contract address'
    );
  }

  let amountUsdc: number;
  let amountAtomic: string;

  if (raw.max_amount_usdc !== undefined && raw.max_amount_usdc !== null) {
    const parsed = Number(raw.max_amount_usdc);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new SpendingLimitError(
        'INVALID_REQUIREMENT',
        `Invalid max_amount_usdc in 402 requirement: ${raw.max_amount_usdc}`
      );
    }
    amountUsdc = roundUsdc(parsed);
    amountAtomic = usdcToAtomic(amountUsdc);
  } else if (raw.amount !== undefined && raw.amount !== null) {
    const rawStr = String(raw.amount).trim();
    if (/^\d+$/.test(rawStr)) {
      amountAtomic = rawStr;
      amountUsdc = atomicToUsdc(rawStr);
    } else {
      const parsed = Number(rawStr);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new SpendingLimitError(
          'INVALID_REQUIREMENT',
          `Invalid amount in 402 requirement: ${raw.amount}`
        );
      }
      amountUsdc = roundUsdc(parsed);
      amountAtomic = usdcToAtomic(amountUsdc);
    }
  } else if (
    raw.maxAmountRequired !== undefined &&
    raw.maxAmountRequired !== null
  ) {
    const rawStr = String(raw.maxAmountRequired).trim();
    if (/^\d+$/.test(rawStr)) {
      amountAtomic = rawStr;
      amountUsdc = atomicToUsdc(rawStr);
    } else {
      const parsed = Number(rawStr);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new SpendingLimitError(
          'INVALID_REQUIREMENT',
          `Invalid maxAmountRequired in 402 requirement: ${raw.maxAmountRequired}`
        );
      }
      amountUsdc = roundUsdc(parsed);
      amountAtomic = usdcToAtomic(amountUsdc);
    }
  } else {
    throw new SpendingLimitError(
      'INVALID_REQUIREMENT',
      '402 requirement is missing amount / max_amount_usdc'
    );
  }

  const facilitatorUrl =
    typeof raw.facilitator_url === 'string'
      ? raw.facilitator_url
      : typeof raw.facilitatorUrl === 'string'
        ? raw.facilitatorUrl
        : typeof raw.extra?.facilitatorUrl === 'string'
          ? (raw.extra.facilitatorUrl as string)
          : undefined;

  return {
    scheme,
    network,
    amountUsdc,
    amountAtomic,
    assetCode,
    assetContract,
    payTo,
    facilitatorUrl,
    description: raw.description,
  };
}

/**
 * Parse a non-negative integer stroop cap string for SpendingLedger. Zero is
 * allowed for fee caps (it disables paid calls), while deposit caps still
 * require a positive value.
 */
function parseAtomicCap(
  value: string,
  name: string,
  options: { allowZero?: boolean } = {}
): bigint {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `SpendingLedger requires ${name} to be a positive integer stroop string, got: "${value}"`
    );
  }
  const atomic = BigInt(trimmed);
  if (atomic < 0n || (!options.allowZero && atomic === 0n)) {
    throw new Error(
      `SpendingLedger requires ${name} to be greater than zero, got: "${value}"`
    );
  }
  return atomic;
}

/** Convert a positive atomic stroop string into a decimal USDC string. */
function atomicToDecimalString(atomic: string): string {
  const padded = atomic.padStart(8, '0');
  const intPart = padded.slice(0, -7) || '0';
  const fracPart = padded.slice(-7).replace(/0+$/, '');
  return fracPart ? `${intPart}.${fracPart}` : intPart;
}

/**
 * In-code spending ledger that enforces per-call fee caps, session fee budgets,
 * maximum deposit limits, and destination/network/asset checks before any payment
 * or escrow deposit is signed.
 */
export class SpendingLedger {
  private readonly config: Required<Omit<AgentSpendingConfig, 'stellarRpcUrl'>> & {
    stellarRpcUrl?: string;
  };
  private readonly maxFeePerCallAtomic: bigint;
  private readonly feeBudgetAtomic: bigint;
  private readonly maxDepositAtomic: bigint;
  private readonly paidCalls: PaidCallRecord[] = [];
  private readonly deposits: DepositRecord[] = [];
  private readonly feeReservations = new Map<string, FeeReservation>();
  private readonly paidCallsByReservationId = new Map<string, PaidCallRecord>();
  private readonly recordedDepositBookings = new Map<string, DepositRecord>();
  private readonly pendingDepositBookings = new Map<string, DepositRecord>();
  private feesSpentUsdc = 0;
  private feesReservedUsdc = 0;
  private feesSpentAtomic = 0n;
  private feesReservedAtomic = 0n;
  private depositsLockedUsdc = 0;
  private depositsPendingUsdc = 0;

  constructor(config: AgentSpendingConfig) {
    if (!config.expectedPayTo || !config.expectedPayTo.trim()) {
      throw new Error('SpendingLedger requires a non-empty expectedPayTo address');
    }
    const maxTxFeeXlm = config.maxTxFeeXlm ?? 1.0;
    if (!Number.isFinite(maxTxFeeXlm) || maxTxFeeXlm <= 0) {
      throw new Error('SpendingLedger requires a positive finite maxTxFeeXlm');
    }
    const maxFeePerCallAtomic =
      config.maxFeePerCallAtomic !== undefined
        ? parseAtomicCap(config.maxFeePerCallAtomic, 'maxFeePerCallAtomic', {
            allowZero: true,
          })
        : decimalCapToMaxAtomic(config.maxFeePerCallUsdc);
    const feeBudgetAtomic =
      config.feeBudgetAtomic !== undefined
        ? parseAtomicCap(config.feeBudgetAtomic, 'feeBudgetAtomic', {
            allowZero: true,
          })
        : decimalCapToMaxAtomic(config.feeBudgetUsdc);
    const maxDepositAtomic =
      config.maxDepositAtomic !== undefined
        ? parseAtomicCap(config.maxDepositAtomic, 'maxDepositAtomic')
        : decimalCapToMaxAtomic(config.maxDepositUsdc);
    this.maxFeePerCallAtomic = maxFeePerCallAtomic;
    this.feeBudgetAtomic = feeBudgetAtomic;
    this.maxDepositAtomic = maxDepositAtomic;
    this.config = {
      ...config,
      maxFeePerCallAtomic: maxFeePerCallAtomic.toString(),
      feeBudgetAtomic: feeBudgetAtomic.toString(),
      maxDepositAtomic: maxDepositAtomic.toString(),
      maxTxFeeXlm,
      expectedPayTo: config.expectedPayTo.trim(),
      expectedAssetContract: (
        config.expectedAssetContract ?? getDefaultUsdcContract(config.network)
      ).trim(),
      paymentProtocol: config.paymentProtocol ?? 'x402',
      stellarRpcUrl: config.stellarRpcUrl?.trim() || undefined,
    };
  }

  public getConfig(): Readonly<
    Required<Omit<AgentSpendingConfig, 'stellarRpcUrl'>> & {
      stellarRpcUrl?: string;
    }
  > {
    return this.config;
  }

  public getFeesSpentUsdc(): number {
    return roundUsdc(this.feesSpentUsdc);
  }

  public getFeesReservedUsdc(): number {
    return roundUsdc(this.feesReservedUsdc);
  }

  public getRemainingFeeBudgetUsdc(): number {
    return roundUsdc(
      Math.max(
        0,
        this.config.feeBudgetUsdc - this.feesSpentUsdc - this.feesReservedUsdc
      )
    );
  }

  public getDepositsLockedUsdc(): number {
    return roundUsdc(this.depositsLockedUsdc);
  }

  public getDepositsPendingUsdc(): number {
    return roundUsdc(this.depositsPendingUsdc);
  }

  /**
   * Check a 402 payment requirement before paying.
   * Validates:
   *  1. network matches configured SafeTrust Stellar network
   *  2. payTo matches configured SafeTrust platform wallet
   *  3. asset is USDC matching configured SEP-41 contract for the network
   *  4. amount <= exact maxFeePerCallAtomic cap
   *  5. feesSpent + feesReserved + amount <= exact feeBudgetAtomic cap
   *
   * Throws SpendingLimitError if any rule is violated.
   */
  public verifyBeforePay(
    rawRequirement: Raw402Requirement,
    protocol: PaymentProtocol = 'x402'
  ): NormalizedPaymentRequirement {
    const req = normalize402Requirement(rawRequirement);

    if (!isMatchingStellarNetwork(req.network, this.config.network)) {
      throw new SpendingLimitError(
        'NETWORK_MISMATCH',
        `Refusing ${protocol} payment: server requested network "${req.network}", expected "stellar:${this.config.network}"`
      );
    }

    if (req.payTo !== this.config.expectedPayTo) {
      throw new SpendingLimitError(
        'UNTRUSTED_PAY_TO',
        `Refusing ${protocol} payment: server payTo "${req.payTo}" does not match configured SafeTrust wallet "${this.config.expectedPayTo}"`
      );
    }

    if (
      req.assetCode.toUpperCase() !== 'USDC' ||
      req.assetContract !== this.config.expectedAssetContract
    ) {
      throw new SpendingLimitError(
        'ASSET_MISMATCH',
        `Refusing ${protocol} payment: server requested asset "${req.assetCode}" (${req.assetContract}), expected USDC (${this.config.expectedAssetContract})`
      );
    }

    const amountAtomic = BigInt(req.amountAtomic);
    if (amountAtomic > this.maxFeePerCallAtomic) {
      throw new SpendingLimitError(
        'FEE_PER_CALL_EXCEEDED',
        `Refusing ${protocol} payment: call fee ${req.amountUsdc.toFixed(2)} USDC exceeds AGENT_MAX_FEE_PER_CALL (${this.config.maxFeePerCallUsdc.toFixed(2)} USDC)`
      );
    }

    const projectedAtomic =
      this.feesSpentAtomic + this.feesReservedAtomic + amountAtomic;
    if (projectedAtomic > this.feeBudgetAtomic) {
      const projectedTotal = roundUsdc(
        this.feesSpentUsdc + this.feesReservedUsdc + req.amountUsdc
      );
      throw new SpendingLimitError(
        'FEE_BUDGET_EXCEEDED',
        `Refusing ${protocol} payment: call fee ${req.amountUsdc.toFixed(2)} USDC would bring session total to ${projectedTotal.toFixed(2)} USDC, exceeding AGENT_FEE_BUDGET (${this.config.feeBudgetUsdc.toFixed(2)} USDC). Free calls still work.`
      );
    }

    return req;
  }

  /**
   * Atomically verify and reserve budget for an in-flight x402 or MPP fee payment.
   * Each protocol creates its own independent reservation sharing the same session budget.
   */
  public reserveFeePayment(
    rawRequirement: Raw402Requirement,
    endpoint = '',
    protocol: PaymentProtocol = 'x402'
  ): FeeReservation {
    const verified = this.verifyBeforePay(rawRequirement, protocol);
    const id = randomBytes(8).toString('hex');
    const reservation: FeeReservation = {
      id,
      protocol,
      endpoint,
      requirement: verified,
      status: 'reserved',
      reconcilable: false,
      createdAt: new Date().toISOString(),
    };
    this.feesReservedUsdc = roundUsdc(
      this.feesReservedUsdc + verified.amountUsdc
    );
    this.feesReservedAtomic += BigInt(verified.amountAtomic);
    this.feeReservations.set(id, reservation);
    return reservation;
  }

  /**
   * Commit a previously reserved fee payment once settlement is confirmed.
   * Idempotent for an already-settled reservation.
   */
  public commitFeeReservation(
    reservationId: string,
    options?: { txHash?: string }
  ): PaidCallRecord {
    const existingRecord = this.paidCallsByReservationId.get(reservationId);
    if (existingRecord) {
      return existingRecord;
    }

    const reservation = this.feeReservations.get(reservationId);
    if (!reservation) {
      throw new SpendingLimitError(
        'INVALID_REQUIREMENT',
        `Unknown fee reservation "${reservationId}"`
      );
    }
    if (reservation.status === 'released') {
      throw new SpendingLimitError(
        'INVALID_REQUIREMENT',
        `Cannot commit released fee reservation "${reservationId}"`
      );
    }

    const { requirement, endpoint, protocol } = reservation;
    const amountAtomic = BigInt(requirement.amountAtomic);
    this.feesReservedUsdc = roundUsdc(
      Math.max(0, this.feesReservedUsdc - requirement.amountUsdc)
    );
    this.feesSpentUsdc = roundUsdc(this.feesSpentUsdc + requirement.amountUsdc);
    this.feesReservedAtomic =
      this.feesReservedAtomic > amountAtomic
        ? this.feesReservedAtomic - amountAtomic
        : 0n;
    this.feesSpentAtomic += amountAtomic;
    reservation.status = 'settled';

    const txHash =
      typeof options?.txHash === 'string' && options.txHash.trim().length > 0
        ? options.txHash.trim()
        : undefined;

    const record: PaidCallRecord = {
      id: reservation.id,
      protocol,
      endpoint,
      amountUsdc: requirement.amountUsdc,
      amountAtomic: requirement.amountAtomic,
      assetContract: requirement.assetContract,
      network: `stellar:${this.config.network}`,
      payTo: requirement.payTo,
      ...(txHash ? { txHash } : {}),
      timestamp: new Date().toISOString(),
    };
    this.paidCalls.push(record);
    this.paidCallsByReservationId.set(reservationId, record);
    return record;
  }

  /**
   * Release a pending fee reservation when a paid retry is definitively rejected
   * without settlement (or when signing fails before sending the retry).
   */
  public releaseFeeReservation(reservationId: string): boolean {
    const reservation = this.feeReservations.get(reservationId);
    if (!reservation || reservation.status !== 'reserved') {
      return false;
    }
    this.feesReservedUsdc = roundUsdc(
      Math.max(0, this.feesReservedUsdc - reservation.requirement.amountUsdc)
    );
    const amountAtomic = BigInt(reservation.requirement.amountAtomic);
    this.feesReservedAtomic =
      this.feesReservedAtomic > amountAtomic
        ? this.feesReservedAtomic - amountAtomic
        : 0n;
    reservation.status = 'released';
    return true;
  }

  /**
   * Retrieve a fee reservation by ID.
   */
  public getFeeReservation(reservationId: string): FeeReservation | undefined {
    const reservation = this.feeReservations.get(reservationId);
    return reservation ? { ...reservation } : undefined;
  }

  /**
   * Return all fee reservations whose paid retry ended with an ambiguous outcome
   * and are eligible for external settlement reconciliation. Active in-flight
   * reservations remain counted against the budget but are excluded here.
   */
  public getPendingFeeReservations(): FeeReservation[] {
    return Array.from(this.feeReservations.values())
      .filter((r) => r.status === 'reserved' && r.reconcilable)
      .map((r) => ({ ...r }));
  }

  /**
   * Record the hash of the payment proof sent for a reserved fee, so a later
   * reconciliation can ask SafeTrust for the settlement of that exact proof.
   */
  public setFeeReservationProofHash(reservationId: string, proofHash: string): void {
    const reservation = this.feeReservations.get(reservationId);
    if (reservation && reservation.status === 'reserved') {
      reservation.proofHash = proofHash;
    }
  }

  /**
   * Mark a reserved fee payment as eligible for external reconciliation after
   * its paid retry ended with an ambiguous outcome.
   */
  public markFeeReservationPendingReconciliation(reservationId: string): void {
    const reservation = this.feeReservations.get(reservationId);
    if (reservation && reservation.status === 'reserved') {
      reservation.reconcilable = true;
    }
  }

  /**
   * Reconcile an ambiguous pending fee reservation within the session by querying
   * settlement status. Rejects active in-flight reservations, commits if
   * definitively settled, releases if definitively not settled, and preserves
   * pending status if the outcome remains unknown or the query fails.
   */
  public async reconcileFeeReservation(
    reservationId: string,
    querySettlement: FeeSettlementResolver
  ): Promise<ReconcileFeeReservationResult> {
    const reservation = this.feeReservations.get(reservationId);
    if (!reservation) {
      throw new SpendingLimitError(
        'INVALID_REQUIREMENT',
        `Unknown fee reservation "${reservationId}"`
      );
    }

    if (reservation.status === 'settled') {
      return {
        status: 'settled',
        reservation: { ...reservation },
        paidCall: this.paidCallsByReservationId.get(reservationId),
      };
    }

    if (reservation.status === 'released') {
      return {
        status: 'released',
        reservation: { ...reservation },
      };
    }

    if (!reservation.reconcilable) {
      throw new SpendingLimitError(
        'INVALID_REQUIREMENT',
        `Fee reservation "${reservationId}" is still active in-flight and cannot be reconciled externally.`
      );
    }

    let settlementStatus: FeeSettlementStatus = 'unknown';
    try {
      settlementStatus = await querySettlement({ ...reservation });
    } catch {
      settlementStatus = 'unknown';
    }

    // Re-read the stored reservation after the await in case a concurrent call resolved it
    const latest = this.feeReservations.get(reservationId) ?? reservation;
    if (latest.status === 'settled') {
      return {
        status: 'settled',
        reservation: { ...latest },
        paidCall: this.paidCallsByReservationId.get(reservationId),
      };
    }

    if (latest.status === 'released') {
      return {
        status: 'released',
        reservation: { ...latest },
      };
    }

    if (settlementStatus === 'settled') {
      const paidCall = this.commitFeeReservation(reservationId);
      const committed = this.feeReservations.get(reservationId) ?? latest;
      return {
        status: 'settled',
        reservation: { ...committed },
        paidCall,
      };
    }

    if (settlementStatus === 'not_settled') {
      this.releaseFeeReservation(reservationId);
      const released = this.feeReservations.get(reservationId) ?? latest;
      return {
        status: 'released',
        reservation: { ...released },
      };
    }

    return {
      status: 'pending',
      reservation: { ...latest },
    };
  }

  /**
   * Record a verified x402 or MPP fee payment in the session ledger.
   */
  public recordFeePayment(
    requirement: NormalizedPaymentRequirement,
    endpoint = '',
    options?: { protocol?: PaymentProtocol; txHash?: string }
  ): PaidCallRecord {
    const reservation = this.reserveFeePayment(
      {
        scheme: requirement.scheme,
        network: requirement.network,
        amount: requirement.amountAtomic,
        asset: {
          code: requirement.assetCode,
          contract: requirement.assetContract,
        },
        payTo: requirement.payTo,
        facilitatorUrl: requirement.facilitatorUrl,
        description: requirement.description,
      },
      endpoint,
      options?.protocol ?? 'x402'
    );
    return this.commitFeeReservation(reservation.id, {
      txHash: options?.txHash,
    });
  }

  /**
   * Check whether an escrow deposit amount is within the configured AGENT_MAX_DEPOSIT limit.
   * Compares exact 7-decimal atomic units against the floored cap so rounding can never
   * allow a signed deposit above AGENT_MAX_DEPOSIT.
   * Throws SpendingLimitError if the deposit exceeds the limit.
   */
  public verifyDepositLimit(amountUsdc: number): void {
    if (!Number.isFinite(amountUsdc) || amountUsdc <= 0) {
      throw new SpendingLimitError(
        'INVALID_REQUIREMENT',
        `Deposit amount must be a positive number, got: ${amountUsdc}`
      );
    }
    const amountAtomic = BigInt(usdcToAtomic(amountUsdc));
    if (amountAtomic > this.maxDepositAtomic) {
      throw new SpendingLimitError(
        'DEPOSIT_LIMIT_EXCEEDED',
        `Booking refused: deposit ${amountUsdc.toFixed(2)} USDC exceeds AGENT_MAX_DEPOSIT (${this.config.maxDepositUsdc.toFixed(2)} USDC)`
      );
    }
  }

  private buildDepositRecord(params: {
    bookingId: string;
    contractId: string;
    amountUsdc: number;
    assetContract?: string;
    txHash?: string;
  }): DepositRecord {
    this.verifyDepositLimit(params.amountUsdc);
    const amountUsdc = roundUsdc(params.amountUsdc);
    return {
      bookingId: params.bookingId,
      contractId: params.contractId,
      amountUsdc,
      amountAtomic: usdcToAtomic(amountUsdc),
      assetContract: params.assetContract ?? this.config.expectedAssetContract,
      network: `stellar:${this.config.network}`,
      txHash: params.txHash,
      timestamp: new Date().toISOString(),
    };
  }

  private lockDeposit(record: DepositRecord): DepositRecord {
    this.depositsLockedUsdc = roundUsdc(this.depositsLockedUsdc + record.amountUsdc);
    this.deposits.push(record);
    this.recordedDepositBookings.set(record.bookingId, record);
    return record;
  }

  /**
   * Record a confirmed escrow deposit in the session ledger.
   * Idempotent per bookingId so retries cannot double-count a funded booking.
   * A pending deposit for the same booking moves into the locked total.
   */
  public recordDeposit(params: {
    bookingId: string;
    contractId: string;
    amountUsdc: number;
    assetContract?: string;
    txHash?: string;
  }): DepositRecord {
    const existing = this.recordedDepositBookings.get(params.bookingId);
    if (existing) {
      return existing;
    }
    const pending = this.confirmPendingDeposit(params.bookingId);
    if (pending) {
      return pending;
    }
    return this.lockDeposit(this.buildDepositRecord(params));
  }

  /**
   * Record a deposit SafeTrust accepted but has not confirmed (202
   * `pending_confirmation`). It is checked against AGENT_MAX_DEPOSIT now and
   * reported apart from locked deposits until `confirmPendingDeposit`.
   * Idempotent per bookingId.
   */
  public recordPendingDeposit(params: {
    bookingId: string;
    contractId: string;
    amountUsdc: number;
    assetContract?: string;
    txHash?: string;
  }): DepositRecord {
    const existing =
      this.recordedDepositBookings.get(params.bookingId) ??
      this.pendingDepositBookings.get(params.bookingId);
    if (existing) {
      return existing;
    }
    const record = this.buildDepositRecord(params);
    this.depositsPendingUsdc = roundUsdc(this.depositsPendingUsdc + record.amountUsdc);
    this.pendingDepositBookings.set(record.bookingId, record);
    return record;
  }

  /**
   * Move a pending deposit into the locked total once SafeTrust reports the
   * booking funded. Returns the locked record, or undefined when the booking
   * has no pending deposit.
   */
  public confirmPendingDeposit(bookingId: string): DepositRecord | undefined {
    const locked = this.recordedDepositBookings.get(bookingId);
    if (locked) {
      return locked;
    }
    const pending = this.pendingDepositBookings.get(bookingId);
    if (!pending) {
      return undefined;
    }
    this.pendingDepositBookings.delete(bookingId);
    this.depositsPendingUsdc = roundUsdc(
      Math.max(0, this.depositsPendingUsdc - pending.amountUsdc)
    );
    return this.lockDeposit({ ...pending, timestamp: new Date().toISOString() });
  }

  /**
   * Return a structured and human-readable summary of all fees and deposits in this session.
   */
  public getSummary(): SpendingSummary {
    const feesSpent = this.getFeesSpentUsdc();
    const feesReserved = this.getFeesReservedUsdc();
    const depositsLocked = this.getDepositsLockedUsdc();
    const depositsPending = this.getDepositsPendingUsdc();
    const formatted =
      `Fees ${feesSpent.toFixed(2)} / ${this.config.feeBudgetUsdc.toFixed(2)} USDC · Deposit ${depositsLocked.toFixed(2)} / ${this.config.maxDepositUsdc.toFixed(2)} USDC` +
      (depositsPending > 0 ? ` · Pending deposit ${depositsPending.toFixed(2)} USDC` : '');

    return {
      feesSpentUsdc: feesSpent,
      feesReservedUsdc: feesReserved,
      feeBudgetUsdc: this.config.feeBudgetUsdc,
      remainingFeeBudgetUsdc: this.getRemainingFeeBudgetUsdc(),
      maxFeePerCallUsdc: this.config.maxFeePerCallUsdc,
      depositsLockedUsdc: depositsLocked,
      depositsPendingUsdc: depositsPending,
      maxDepositUsdc: this.config.maxDepositUsdc,
      network: this.config.network,
      caip2Network: toCaip2Network(this.config.network),
      paymentProtocol: this.config.paymentProtocol,
      expectedPayTo: this.config.expectedPayTo,
      expectedAssetContract: this.config.expectedAssetContract,
      paidCalls: [...this.paidCalls],
      pendingFeeReservations: this.getPendingFeeReservations(),
      deposits: [...this.deposits],
      pendingDeposits: Array.from(this.pendingDepositBookings.values()),
      formatted,
    };
  }
}

export interface CreateX402FetchOptions {
  /** Base fetch implementation (defaults to globalThis.fetch) */
  baseFetch?: typeof globalThis.fetch;
  /** Spending ledger that checks and records every 402 payment */
  ledger: SpendingLedger;
  /**
   * Stellar secret key (S...) or pre-built ClientStellarSigner.
   * When a secret key string is passed, createEd25519Signer from @x402/stellar is used.
   */
  signerOrSecret: string | ClientStellarSigner;
  /** Optional custom scheme client (for unit tests or custom RPC overrides) */
  schemeClient?: SchemeNetworkClient;
  /** Optional Soroban RPC / Horizon config for ExactStellarScheme */
  rpcConfig?: RpcConfig;
  /**
   * Optional lookup of the settlement of the exact payment proof a paid retry
   * sent, read once its response came back 2xx. A success response alone does
   * not prove this proof settled (a route may answer with an existing result
   * without charging), so when set the fee is committed only on `settled`,
   * released on `not_settled`, and kept pending for reconciliation otherwise.
   * Without it, a 2xx paid retry commits the fee.
   */
  confirmSettlement?: (proofHash: string) => Promise<FeeSettlementStatus>;
  /**
   * How many times a paid request answered `503 hold_activation_pending` is
   * sent again with the same payment header (default 3). SafeTrust settled the
   * fee but has not activated the hold; the same proof resumes that paid hold
   * without a second payment.
   */
  resumeRetries?: number;
  /** Wait before each resume, in ms (default: the Retry-After header, at most 10 s). */
  resumeDelayMs?: number;
}

/** Error code SafeTrust returns when a paid hold settled but is not active yet. */
export const HOLD_ACTIVATION_PENDING_CODE = 'hold_activation_pending';
const DEFAULT_RESUME_RETRIES = 3;
const MAX_RESUME_DELAY_MS = 10_000;

async function isResumablePaidResponse(response: Response): Promise<boolean> {
  if (response.status !== 503) return false;
  try {
    const body = (await response.clone().json()) as { code?: unknown };
    return body?.code === HOLD_ACTIVATION_PENDING_CODE;
  } catch {
    return false;
  }
}

function resumeDelayFor(response: Response, override?: number): number {
  if (override !== undefined) return Math.max(0, override);
  const seconds = Number(response.headers.get('Retry-After'));
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(seconds * 1000, MAX_RESUME_DELAY_MS)
    : 1000;
}

const responsePaymentRecords = new WeakMap<Response, PaidCallRecord>();
const responsePendingReservations = new WeakMap<Response, FeeReservation>();

/**
 * Retrieve the exact PaidCallRecord settled for a specific fetch Response,
 * avoiding race conditions from diffing shared session totals under concurrency.
 */
export function getPaymentRecordForResponse(
  response: Response
): PaidCallRecord | undefined {
  return responsePaymentRecords.get(response);
}

/**
 * Retrieve a pending FeeReservation associated with a non-ok ambiguous Response
 * (e.g. 5xx or malformed settlement header) so callers can reconcile it in-session.
 */
export function getPendingReservationForResponse(
  response: Response
): FeeReservation | undefined {
  return responsePendingReservations.get(response);
}

/**
 * Parse a base64-encoded x402 v2 `PAYMENT-RESPONSE` / `X-PAYMENT-RESPONSE` header.
 * Returns null if missing or malformed.
 */
function parseSettlementResponseHeader(
  rawHeader: string | null
): Record<string, unknown> | null {
  if (!rawHeader || !rawHeader.trim()) {
    return null;
  }
  try {
    const decoded = Buffer.from(rawHeader.trim(), 'base64').toString('utf8');
    const parsed = JSON.parse(decoded) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Extract a transaction hash from an x402 `PAYMENT-RESPONSE` or `X-PAYMENT-RESPONSE` header.
 */
function extractX402TxHash(response: Response): string | undefined {
  const rawHeader =
    response.headers.get('PAYMENT-RESPONSE') ??
    response.headers.get('X-PAYMENT-RESPONSE');
  const parsed = parseSettlementResponseHeader(rawHeader);
  if (!parsed) {
    return undefined;
  }
  const candidate =
    parsed.transaction ?? parsed.txHash ?? parsed.tx_hash ?? undefined;
  return typeof candidate === 'string' && candidate.trim().length > 0
    ? candidate.trim()
    : undefined;
}

/**
 * Determine whether a non-2xx response to a paid retry represents a definitive
 * settlement rejection (safe to release the fee reservation) vs. an uncertain
 * server/transport failure (must keep the reservation pending).
 *
 * - When `PAYMENT-RESPONSE` or `X-PAYMENT-RESPONSE` is present: parse it and
 *   release ONLY when it definitively confirms no settlement (`success === false`
 *   and no transaction hash). Malformed headers or unknown outcomes keep the
 *   reservation pending.
 * - When neither header is present: preserve the legacy headerless rejection
 *   path (4xx guarantees no settlement).
 */
function isDefinitivePaymentRejection(response: Response): boolean {
  if (response.status < 400 || response.status >= 500) {
    return false;
  }

  const rawHeader =
    response.headers.get('PAYMENT-RESPONSE') ??
    response.headers.get('X-PAYMENT-RESPONSE');

  if (rawHeader !== null) {
    const parsed = parseSettlementResponseHeader(rawHeader);
    if (!parsed) {
      return false;
    }
    if (parsed.success !== false) {
      return false;
    }
    const tx = parsed.transaction;
    const hasTransaction =
      typeof tx === 'string'
        ? tx.trim().length > 0
        : tx !== undefined && tx !== null;
    return !hasTransaction;
  }

  return true;
}

/**
 * Pre-validate a standard 402 challenge against the ledger (dry check, no
 * reservation) before the SDK sees it. The SDK applies its spend controls
 * during requirement selection, before `onBeforePaymentCreation`, so an
 * over-cap / wrong-asset / wrong-network challenge would otherwise surface
 * as a generic SDK error and lose the domain `SpendingLimitError` code.
 * If at least one offered requirement passes, the stock SDK flow proceeds
 * (SDK caps retained as a second barrier, reservation still made in
 * `onBeforePaymentCreation`). Unparseable challenges are left to the SDK.
 */
async function assertChallengeWithinLedgerLimits(
  response: Response,
  ledger: SpendingLedger
): Promise<void> {
  let challenge: unknown = null;
  const header = response.headers.get('PAYMENT-REQUIRED');
  if (header) {
    challenge = parseSettlementResponseHeader(header);
  }
  if (!challenge) {
    try {
      challenge = JSON.parse(await response.clone().text()) as unknown;
    } catch {
      return;
    }
  }
  if (!challenge || typeof challenge !== 'object') {
    return;
  }
  const accepts = (challenge as { accepts?: unknown }).accepts;
  if (!Array.isArray(accepts) || accepts.length === 0) {
    return;
  }
  let firstError: SpendingLimitError | null = null;
  for (const accept of accepts) {
    try {
      ledger.verifyBeforePay(accept as Raw402Requirement);
      return;
    } catch (err) {
      if (err instanceof SpendingLimitError && !firstError) {
        firstError = err;
      }
    }
  }
  if (firstError) {
    throw firstError;
  }
}

/**
 * Create an `@x402/fetch` payment-enabled fetch function bound to the session
 * `SpendingLedger` and the user's Stellar signer.
 *
 * All per-call 402 state (requirement, facilitator URL, endpoint, and fee reservation)
 * is strictly scoped to each individual request invocation so concurrent calls never
 * cross-contaminate state or bypass `AGENT_FEE_BUDGET`.
 */
export type FetchInput = Parameters<typeof globalThis.fetch>[0];

export interface PaymentFetchInit extends RequestInit {
  /**
   * Optional synchronous guard invoked immediately before reserving/creating an
   * x402 payment payload (after any initial 402 round-trip yield).
   */
  onBeforePayment?: () => void;
}

export function createPaymentFetch(
  options: CreateX402FetchOptions
): (input: FetchInput, init?: PaymentFetchInit) => Promise<Response> {
  const baseFetch = options.baseFetch ?? globalThis.fetch;
  const { ledger } = options;
  const config = ledger.getConfig();
  const caip2Network = toCaip2Network(config.network) as `${string}:${string}`;

  const signer: ClientStellarSigner =
    typeof options.signerOrSecret === 'string'
      ? createEd25519Signer(options.signerOrSecret, caip2Network)
      : options.signerOrSecret;

  const stellarRpcUrl =
    options.rpcConfig?.url?.trim() ||
    config.stellarRpcUrl ||
    process.env.STELLAR_RPC_URL?.trim() ||
    undefined;
  if (config.network === 'mainnet' && !stellarRpcUrl) {
    throw new Error(
      'STELLAR_RPC_URL is required on mainnet: the @x402/stellar SDK has no default mainnet RPC. Refusing to start.'
    );
  }
  const schemeClient: SchemeNetworkClient =
    options.schemeClient ??
    new ExactStellarScheme(signer, {
      ...options.rpcConfig,
      ...(stellarRpcUrl ? { url: stellarRpcUrl } : {}),
    });

  /** Settlement of the proof a 2xx paid retry sent (see `confirmSettlement`). */
  const confirmPaidRetrySettlement = async (
    reservationId: string
  ): Promise<FeeSettlementStatus> => {
    if (!options.confirmSettlement) return 'settled';
    const proofHash = ledger.getFeeReservation(reservationId)?.proofHash;
    if (!proofHash) return 'unknown';
    try {
      return await options.confirmSettlement(proofHash);
    } catch {
      return 'unknown';
    }
  };

  return async (input: FetchInput, init?: PaymentFetchInit): Promise<Response> => {
    const { onBeforePayment, ...fetchInit } = init ?? {};
    const requestInit: RequestInit | undefined = init ? fetchInit : undefined;
    const client = new x402Client();
    // SDK spend cap as a second barrier at AGENT_MAX_FEE_PER_CALL; the
    // SpendingLedger check in onBeforePaymentCreation remains authoritative
    // (network/asset/payTo/budget) and runs before anything is signed.
    client.setSpendControls({
      maxAmountPerPayment: `$${atomicToDecimalString(config.maxFeePerCallAtomic)}`,
      allowedAssets: [
        {
          network: caip2Network,
          asset: config.expectedAssetContract,
          maxAmountPerPayment: config.maxFeePerCallAtomic,
        },
      ],
    });
    client.register(caip2Network, schemeClient);
    // Also register `stellar:mainnet` alias when on mainnet
    if (config.network === 'mainnet') {
      client.register('stellar:mainnet', schemeClient);
    }

    // Per-call isolated payment state
    let callEndpoint = '';
    let callReservation: FeeReservation | null = null;
    let callPaidRecord: PaidCallRecord | null = null;
    let callSpendingLimitError: SpendingLimitError | null = null;
    let paidRetrySent = false;

    client.onBeforePaymentCreation(
      async ({
        selectedRequirements,
      }: {
        selectedRequirements: PaymentRequirements;
      }) => {
        // Atomically verify any caller pre-payment guard and reserve budget before
        // creating the signed payload so concurrent updates or overlapping calls
        // cannot bypass spending limits.
        try {
          onBeforePayment?.();
          callReservation = ledger.reserveFeePayment(
            {
              scheme: selectedRequirements.scheme,
              network: selectedRequirements.network,
              amount: selectedRequirements.amount,
              asset: selectedRequirements.asset,
              payTo: selectedRequirements.payTo,
            },
            callEndpoint
          );
        } catch (err) {
          if (err instanceof SpendingLimitError) {
            callSpendingLimitError = err;
          }
          throw err;
        }
      }
    );

    const httpClient = new x402HTTPClient(client);

    // Stock @x402/fetch flow: the server's standard PAYMENT-REQUIRED
    // challenge is passed through untouched (no rewriting, no legacy
    // X-Payment header). This wrapper only tracks the paid retry so the
    // ledger reservation can be committed/released/kept pending, and
    // records the endpoint for the reservation made in
    // onBeforePaymentCreation.
    const transportFetch: typeof globalThis.fetch = async (
      reqInput: FetchInput,
      reqInit?: RequestInit
    ): Promise<Response> => {
      const req = new Request(reqInput, reqInit);
      const isPaidRetry = req.headers.has('PAYMENT-SIGNATURE');

      if (!isPaidRetry) {
        callEndpoint = req.url;
      } else {
        paidRetrySent = true;
        // SafeTrust reads PAYMENT-SIGNATURE first, then X-Payment, and keys the
        // fee settlement by the SHA-256 of that exact (trimmed) header value.
        const sentProof = (
          req.headers.get('PAYMENT-SIGNATURE') ?? req.headers.get('X-Payment') ?? ''
        ).trim();
        if (callReservation && sentProof) {
          ledger.setFeeReservationProofHash(
            callReservation.id,
            paymentProofHash(sentProof)
          );
        }
      }

      let response: Response;
      if (isPaidRetry) {
        // A settled fee whose hold is not active yet is resumed by sending the
        // same request with the same payment header: SafeTrust reuses the
        // settled receipt, so this never creates a second payment.
        response = await baseFetch(req.clone());
        const retries = options.resumeRetries ?? DEFAULT_RESUME_RETRIES;
        for (let attempt = 0; attempt < retries && (await isResumablePaidResponse(response)); attempt++) {
          const delayMs = resumeDelayFor(response, options.resumeDelayMs);
          if (delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
          response = await baseFetch(req.clone());
        }
      } else {
        response = await baseFetch(req);
      }

      if (!isPaidRetry && response.status === 402) {
        // Preserve domain error codes: SDK spend controls run before
        // onBeforePaymentCreation, so validate the challenge here first.
        try {
          await assertChallengeWithinLedgerLimits(response, ledger);
        } catch (err) {
          if (err instanceof SpendingLimitError) {
            callSpendingLimitError = err;
          }
          throw err;
        }
      }

      if (isPaidRetry && callReservation) {
        if (response.ok) {
          const settlement = await confirmPaidRetrySettlement(callReservation.id);
          if (settlement === 'settled') {
            // Save PAYMENT-RESPONSE tx hash in the ledger when the server
            // sends it (#920); absence is recorded honestly as no hash.
            const txHash = extractX402TxHash(response);
            callPaidRecord = ledger.commitFeeReservation(callReservation.id, {
              txHash,
            });
          } else if (settlement === 'not_settled') {
            ledger.releaseFeeReservation(callReservation.id);
          } else {
            ledger.markFeeReservationPendingReconciliation(callReservation.id);
            const latest = ledger.getFeeReservation(callReservation.id);
            if (latest) {
              responsePendingReservations.set(response, latest);
            }
          }
        } else if (isDefinitivePaymentRejection(response)) {
          ledger.releaseFeeReservation(callReservation.id);
        } else {
          ledger.markFeeReservationPendingReconciliation(callReservation.id);
          const latest = ledger.getFeeReservation(callReservation.id);
          if (latest) {
            responsePendingReservations.set(response, latest);
          }
        }
      }
      return response;
    };

    const wrappedFetch = wrapFetchWithPayment(transportFetch, httpClient);
    try {
      const finalResponse = await wrappedFetch(input, requestInit);
      if (callPaidRecord) {
        responsePaymentRecords.set(finalResponse, callPaidRecord);
      } else if (callReservation) {
        const latest = ledger.getFeeReservation(
          (callReservation as FeeReservation).id
        );
        if (latest && latest.status === 'reserved') {
          responsePendingReservations.set(finalResponse, latest);
        }
      }
      return finalResponse;
    } catch (err) {
      // Release reservation only if signing/setup failed before the paid retry was sent.
      // If the paid retry was sent and failed due to network/timeout, keep the reservation
      // pending and surface the reservation ID / settlement reference on the error so the
      // caller can reconcile it within the session.
      if (callReservation) {
        const res = callReservation as FeeReservation;
        if (!paidRetrySent) {
          ledger.releaseFeeReservation(res.id);
        } else {
          ledger.markFeeReservationPendingReconciliation(res.id);
          const latest = ledger.getFeeReservation(res.id) ?? res;
          if (latest.status === 'reserved') {
            throw new PendingPaymentSettlementError({
              reservation: latest,
              cause: err,
            });
          }
        }
      }
      if (callSpendingLimitError) {
        throw callSpendingLimitError;
      }
      throw err;
    }
  };
}
export interface CreateMppFetchOptions {
  /** Base fetch implementation (defaults to globalThis.fetch). */
  baseFetch?: typeof globalThis.fetch;
  /** Shared SpendingLedger that checks and reserves every payment. */
  ledger: SpendingLedger;
  /**
   * Stellar secret key (S...) passed as plain data to `@safetrust/mpp`
   * so Stellar SDK 15 and SDK 17 never share instances across packages.
   */
  secretKey: string;
  /** Optional custom Soroban RPC URL for `@stellar/mpp`. */
  rpcUrl?: string;
  /** Charge submission mode (pull-only until push tracks broadcast/confirmation separately). */
  mode?: 'pull';
  /**
   * Optional custom credential creator override for unit tests that exercise
   * the full MPP challenge/receipt flow without live Soroban RPC calls.
   */
  createCredentialOverride?: (challenge: MppChallengeInfo) => Promise<string>;
}

type MppModule = typeof import('@safetrust/mpp');

let cachedMppModule: MppModule | null = null;

function loadMppModule(): MppModule {
  if (!cachedMppModule) {
    // Load the ESM @safetrust/mpp package via Node's native require(esm)
    // (unflagged since Node.js 22.12.0) so both compiled CJS and Jest resolve
    // its isolated @stellar/stellar-sdk v15 graph cleanly.
    const builtinModule =
      typeof process.getBuiltinModule === 'function'
        ? (process.getBuiltinModule('module') as
            | typeof import('node:module')
            | undefined)
        : undefined;
    const nativeRequire = (builtinModule?.createRequire ?? createRequire)(
      __filename
    );
    cachedMppModule = nativeRequire('@safetrust/mpp') as MppModule;
  }
  return cachedMppModule;
}

/**
 * Determine whether a non-2xx response to a paid MPP retry is a definitive
 * rejection without settlement (safe to release the reservation) vs. an
 * ambiguous server/transport failure (must keep the reservation pending).
 */
function isDefinitiveMppRejection(response: Response): boolean {
  if (response.status < 400 || response.status >= 500) {
    return false;
  }

  const rawReceipt = response.headers.get('Payment-Receipt');
  if (rawReceipt !== null) {
    const { parseMppReceipt } = loadMppModule();
    const receipt = parseMppReceipt(response);
    // Any present receipt (valid with reference or malformed) is ambiguous — keep pending.
    if (!receipt || receipt.reference.trim().length > 0) {
      return false;
    }
  }

  return true;
}

/**
 * Create a scoped MPP payment-enabled fetch function bound to the shared
 * `SpendingLedger` via `@safetrust/mpp`.
 *
 * - Never replaces `globalThis.fetch` (`polyfill: false` inside `@safetrust/mpp`).
 * - Shares plain data only across the `x402/mpp` package boundary.
 * - Validates amount, currency, recipient, and network BEFORE signing, then
 *   reserves budget under protocol `'mpp'`.
 * - Never retries with x402 or sends a second payment when settlement is uncertain.
 */
export function createMppPaymentFetch(
  options: CreateMppFetchOptions
): (input: FetchInput, init?: PaymentFetchInit) => Promise<Response> {
  const baseFetch = options.baseFetch ?? globalThis.fetch;
  const { ledger } = options;
  const secretKey = options.secretKey.trim();
  if (options.mode !== undefined && options.mode !== 'pull') {
    throw new SpendingLimitError(
      'INVALID_REQUIREMENT',
      `Unsupported MPP charge mode "${String(options.mode)}": only "pull" mode is supported.`
    );
  }
  const { createMppClient, parseMppReceipt } = loadMppModule();

  return async (input: FetchInput, init?: PaymentFetchInit): Promise<Response> => {
    const { onBeforePayment, ...fetchInit } = init ?? {};
    const requestInit: RequestInit | undefined = init ? fetchInit : undefined;

    // Per-call isolated MPP payment state
    let callEndpoint = '';
    let callReservation: FeeReservation | null = null;
    let callPaidRecord: PaidCallRecord | null = null;
    let callSpendingLimitError: SpendingLimitError | null = null;
    let paidRetrySent = false;

    const transportFetch: typeof globalThis.fetch = async (
      reqInput: FetchInput,
      reqInit?: RequestInit
    ): Promise<Response> => {
      const req = new Request(reqInput, reqInit);
      const authHeader = req.headers.get('Authorization') ?? '';
      const isPaidRetry = /^\s*Payment\s+/i.test(authHeader);

      if (!isPaidRetry) {
        callEndpoint = req.url;
      } else {
        paidRetrySent = true;
      }

      const response = await baseFetch(req);

      if (isPaidRetry && callReservation) {
        if (response.ok) {
          const receipt = parseMppReceipt(response);
          const txHash = receipt?.reference?.trim() || undefined;
          callPaidRecord = ledger.commitFeeReservation(callReservation.id, {
            txHash,
          });
        } else if (isDefinitiveMppRejection(response)) {
          ledger.releaseFeeReservation(callReservation.id);
        } else {
          ledger.markFeeReservationPendingReconciliation(callReservation.id);
          const latest = ledger.getFeeReservation(callReservation.id);
          if (latest) {
            responsePendingReservations.set(response, latest);
          }
        }
        return response;
      }

      return response;
    };

    const mppClient = createMppClient({
      secretKey,
      rpcUrl: options.rpcUrl,
      mode: options.mode ?? 'pull',
      baseFetch: transportFetch,
      createCredentialOverride: options.createCredentialOverride,
      onBeforePayment: async (challenge: MppChallengeInfo) => {
        try {
          if (challenge.method.trim().toLowerCase() !== 'stellar') {
            throw new SpendingLimitError(
              'INVALID_REQUIREMENT',
              `Refusing mpp payment: unsupported payment method "${challenge.method}", expected "stellar"`
            );
          }
          if (challenge.intent.trim().toLowerCase() !== 'charge') {
            throw new SpendingLimitError(
              'INVALID_REQUIREMENT',
              `Refusing mpp payment: unsupported payment intent "${challenge.intent}", expected "charge"`
            );
          }

          onBeforePayment?.();
          callReservation = ledger.reserveFeePayment(
            {
              scheme: 'mpp-charge',
              network: challenge.network,
              amount: challenge.amount,
              asset: challenge.currency,
              payTo: challenge.recipient,
              description: challenge.description,
            },
            callEndpoint,
            'mpp'
          );
        } catch (err) {
          if (err instanceof SpendingLimitError) {
            callSpendingLimitError = err;
          }
          throw err;
        }
      },
    });

    try {
      const finalResponse = await mppClient.fetch(input, requestInit);
      if (callPaidRecord) {
        responsePaymentRecords.set(finalResponse, callPaidRecord);
      } else if (callReservation) {
        const latest = ledger.getFeeReservation(
          (callReservation as FeeReservation).id
        );
        if (latest && latest.status === 'reserved') {
          responsePendingReservations.set(finalResponse, latest);
        }
      }
      return finalResponse;
    } catch (err) {
      if (callReservation) {
        const res = callReservation as FeeReservation;
        if (!paidRetrySent) {
          ledger.releaseFeeReservation(res.id);
        } else {
          ledger.markFeeReservationPendingReconciliation(res.id);
          const latest = ledger.getFeeReservation(res.id) ?? res;
          if (latest.status === 'reserved') {
            throw new PendingPaymentSettlementError({
              reservation: latest,
              cause: err,
            });
          }
        }
      }
      if (callSpendingLimitError) {
        throw callSpendingLimitError;
      }
      throw err;
    }
  };
}
