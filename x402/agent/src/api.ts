import { Keypair } from '@stellar/stellar-sdk';
import { z } from 'zod';
import {
  SpendingLedger,
  SpendingLimitError,
  createMppPaymentFetch,
  createPaymentFetch,
  getPaymentRecordForResponse,
  isExact7DecimalAmount,
  type FeeReservation,
  type FeeSettlementResolver,
  type FeeSettlementStatus,
  type PaymentFetchInit,
  type PaymentProtocol,
  type ReconcileFeeReservationResult,
  type StellarNetworkName,
} from './payments';
import { WalletSession } from './wallet-session';

/** Default SafeTrust webhook URL; the webhook listens on port 3000. */
export const DEFAULT_SAFETRUST_API_URL = 'http://localhost:3000';

export class DepositSubmissionError extends Error {
  public readonly definitive: boolean;
  public readonly statusCode?: number;

  constructor(
    message: string,
    options: { definitive: boolean; statusCode?: number }
  ) {
    super(message);
    this.name = 'DepositSubmissionError';
    this.definitive = options.definitive;
    this.statusCode = options.statusCode;
  }
}

/**
 * The SafeTrust API answered with a body that does not match its contract
 * (a missing or malformed required field). Nothing is guessed in its place.
 */
export class ApiContractError extends Error {
  public readonly operation: string;

  constructor(operation: string, detail: string) {
    super(`${operation}: unexpected SafeTrust API response (${detail})`);
    this.name = 'ApiContractError';
    this.operation = operation;
  }
}

// ── Response contracts (webhook/src/routes) ──────────────────────────────────

/** Decimal amount serialized as a string, e.g. "45.00". */
const decimalString = z
  .string()
  .regex(/^\d+(\.\d+)?$/, 'expected a decimal amount string');

const usdcAsset = z.literal('USDC');

/** GET /api/v1/properties/search item (search.handler.ts). */
const propertySearchItemSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  description: z.string().nullable(),
  // `apartments.address` is an unconstrained JSONB column that the route
  // returns as stored, so any JSON value is accepted: one listing with an
  // unexpected shape must not fail the whole search response.
  address: z.json(),
  bedrooms: z.number().int().nullable(),
  max_guests: z.number().int().nullable(),
  available: z.boolean(),
  property_type: z.string().optional(),
  nights: z.number().int().positive(),
  nightly_price: decimalString,
  total: decimalString,
  deposit: decimalString,
  asset: usdcAsset,
});

/** GET /api/v1/properties/search (search.handler.ts). */
export const propertySearchResponseSchema = z.object({
  properties: z.array(propertySearchItemSchema),
  page: z.number().int().positive(),
  limit: z.number().int().positive(),
  has_more: z.boolean(),
});

/** GET /api/v1/properties/:id/availability (availability.handler.ts). */
export const propertyAvailabilityResponseSchema = z.object({
  property_id: z.string().min(1),
  available: z.boolean(),
  nights: z.number().int().positive(),
  nightly_price: decimalString,
  total: decimalString,
  deposit: decimalString,
  asset: usdcAsset,
});

/** POST /api/v1/bookings/hold (hold.handler.ts). */
export const holdResponseSchema = z.object({
  hold_id: z.string().min(1),
  expires_at: z.string().min(1),
  quote: z.object({
    total: decimalString,
    deposit: decimalString,
    asset: usdcAsset,
  }),
});

/** POST /api/v1/bookings (create.handler.ts). */
export const createBookingResponseSchema = z.object({
  reservation_id: z.string().min(1),
  contract_id: z.string().min(1),
  deposit: decimalString,
  asset: usdcAsset,
  unsigned_xdr: z.string().min(1),
});

/** POST /api/v1/bookings/:id/submit, 200 (submit.handler.ts). */
export const submitBookingSuccessSchema = z.object({
  success: z.literal(true),
  reservation_id: z.string().min(1),
  contract_id: z.string().min(1),
  tx_hash: z.string().min(1),
  status: z.string().min(1),
});

/** POST /api/v1/bookings/:id/submit, 202 (submit.handler.ts). */
export const submitBookingPendingSchema = z.object({
  success: z.literal(false),
  reservation_id: z.string().min(1),
  contract_id: z.string().min(1),
  tx_hash: z.string().min(1).optional(),
  stage: z.literal('pending_confirmation'),
  status: z.string().min(1),
});

export const RESERVATION_STATUSES = [
  'pending',
  'escrow_created',
  'funded',
  'checked_in',
  'checked_out',
  'completed',
  'disputed',
  'resolved',
  'cancelled',
] as const;
export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];

/** Statuses the on-chain poller only reaches after the deposit was funded. */
const DEPOSIT_FUNDED_STATUSES: ReadonlySet<ReservationStatus> = new Set([
  'funded',
  'checked_in',
  'checked_out',
  'completed',
  'disputed',
  'resolved',
]);

/** GET /api/reservations/:id (reservations/get.handler.ts, ReservationDto). */
export const reservationResponseSchema = z.object({
  id: z.string().min(1),
  status: z.enum(RESERVATION_STATUSES),
  checkIn: z.string(),
  checkOut: z.string(),
  amount: z.string(),
  asset: z.string(),
  apartment: z.object({ id: z.string(), name: z.string() }),
  contractId: z.string().nullable(),
  party: z.enum(['guest', 'host']),
  allowedActions: z.array(z.string()),
});

/** GET /api/v1/payments/settlements/:proof_hash (payments/settlement-status.handler.ts). */
export const feeSettlementResponseSchema = z.object({
  proof_hash: z.string().regex(/^[0-9a-f]{64}$/),
  purpose: z.string(),
  status: z.enum(['pending', 'settled', 'failed']),
  amount_usdc: z.string(),
  network: z.string().nullable(),
  tx_hash: z.string().nullable(),
  hold_id: z.string().nullable(),
  reservation_id: z.string().nullable(),
  updated_at: z.string(),
});

function parseContract<T>(
  schema: z.ZodType<T>,
  data: unknown,
  operation: string
): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) => `${issue.path.join('.') || '<body>'}: ${issue.message}`)
      .join('; ');
    throw new ApiContractError(operation, detail);
  }
  return result.data;
}

async function readJson(response: Response, operation: string): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiContractError(operation, 'body is not JSON');
  }
}

function toAmount(value: string): number {
  return Number(value);
}

/**
 * The 403 body from /submit carries the pending approval (`approval_id`), so the
 * agent can poll instead of asking again. Only an approval refusal is mapped:
 * any other 403 (ownership, role, tenant, expired session) returns null and is
 * reported as itself, because requesting an approval cannot resolve it. A body
 * that is not JSON returns null for the same reason.
 */
function parseApprovalBlock(errText: string): { message: string; approvalId?: string } | null {
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(errText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    body = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const isApprovalRefusal =
    body.code === 'approval_required' || typeof body.approval_status === 'string';
  if (!isApprovalRefusal) return null;

  const approvalId = typeof body.approval_id === 'string' ? body.approval_id : undefined;
  const approvalStatus =
    typeof body.approval_status === 'string' ? body.approval_status : undefined;
  const base = typeof body.error === 'string' ? body.error : 'The deposit needs the guest\'s approval';
  if (approvalId) {
    return {
      message:
        `${base} (approval ${approvalId}, ${approvalStatus ?? 'unknown'}). ` +
        'Call get_deposit_approval with that id and submit only after the guest approves.',
      approvalId,
    };
  }
  return {
    message: `${base}. Call request_deposit_approval for this booking and submit only after the guest approves.`,
  };
}

/**
 * Map the API's approval body onto the agent's record. A `pending` answer is
 * not approval: only `approved` unlocks the deposit, and the agent is told so
 * in plain words rather than left to interpret a status string.
 */
function toDepositApprovalRecord(
  approval: DepositApprovalPayload,
  created: boolean
): DepositApprovalRecord {
  const approved = approval.status === 'approved';
  const expiry = new Date(approval.expires_at).getTime();
  const expired = Number.isFinite(expiry) && expiry <= Date.now();
  const status: DepositApprovalStatus = expired && (approval.status === 'pending' || approval.status === 'approved')
    ? 'expired'
    : approval.status;

  const nextStep =
    status === 'approved'
      ? 'The guest approved this deposit. Call fund_deposit (or confirm_deposit) now; the approval can be used once and expires at ' +
        approval.expires_at +
        '.'
      : status === 'pending'
        ? (approval.approval_url
            ? 'Waiting for the guest to approve at ' +
              approval.approval_url +
              '. Poll get_deposit_approval; do not sign or submit the deposit yourself.'
            : 'Waiting for the guest to approve on the SafeTrust website. Poll get_deposit_approval; do not sign or submit the deposit yourself.')
        : status === 'declined'
          ? 'The guest declined this deposit. Do not submit it; ask the guest before requesting again.'
          : status === 'expired'
            ? 'This approval request expired without an answer. Ask the guest again with request_deposit_approval before submitting.'
            : 'This approval was already used for a submission.';

  return {
    approvalId: approval.id,
    status,
    bookingId: approval.reservation_id,
    approved: status === 'approved',
    propertyName: approval.apartment.name,
    checkIn: approval.check_in,
    checkOut: approval.check_out,
    depositUsdc: Number(approval.deposit),
    remainingUsdc: Number(approval.remaining),
    totalUsdc: Number(approval.total),
    currency: approval.currency,
    expiresAt: approval.expires_at,
    ...(approval.decided_at ? { decidedAt: approval.decided_at } : {}),
    ...(approval.approval_url ? { approvalUrl: approval.approval_url } : {}),
    next_step: created
      ? 'Approval requested. ' + nextStep
      : nextStep,
  };
}

// ── Public types ─────────────────────────────────────────────────────────────

/** Any JSON value, as a JSONB column can store it. */
export type JsonValue = z.infer<ReturnType<typeof z.json>>;

export interface PropertyListing {
  id: string;
  name: string;
  description: string | null;
  /** Stored listing address: usually an object or a string, but any JSON value. */
  address: JsonValue;
  bedrooms: number | null;
  maxGuests: number | null;
  available: boolean;
  propertyType?: string;
  nights: number;
  nightlyPriceUsdc: number;
  totalUsdc: number;
  depositUsdc: number;
  assetCode: 'USDC';
}

export interface SearchPropertiesParams {
  checkIn: string;
  checkOut: string;
  guests: number;
  location?: string;
  minBedrooms?: number;
  /** Maximum nightly price in USDC, at most two decimals. */
  maxPrice?: number;
  /** Minimum nightly price in USDC. */
  minPrice?: string;
  maxTotalPrice?: string;
  propertyType?: PropertyType[];
  petFriendly?: boolean;
  page?: number;
  limit?: number;
}

export const PROPERTY_TYPES = ['apartment', 'house', 'cottage'] as const;
export type PropertyType = (typeof PROPERTY_TYPES)[number];

export interface SearchPropertiesResponse {
  properties: PropertyListing[];
  page: number;
  limit: number;
  hasMore: boolean;
  feePaidUsdc: number;
}

export interface CheckAvailabilityParams {
  propertyId: string;
  checkIn: string;
  checkOut: string;
  guests: number;
}

export interface AvailabilityQuote {
  propertyId: string;
  propertyName?: string;
  available: boolean;
  checkIn: string;
  checkOut: string;
  guests: number;
  nights: number;
  nightlyPriceUsdc: number;
  totalUsdc: number;
  depositUsdc: number;
  assetCode: 'USDC';
  feePaidUsdc: number;
}

export interface HoldDatesParams {
  propertyId: string;
  checkIn: string;
  checkOut: string;
  guests: number;
}

export interface HoldRecord {
  holdId: string;
  propertyId: string;
  propertyName?: string;
  checkIn: string;
  checkOut: string;
  guests: number;
  expiresAt: string;
  heldUntilFormatted: string;
  totalUsdc: number;
  depositUsdc: number;
  assetCode: 'USDC';
  feePaidUsdc: number;
}

export interface ReleaseHoldParams {
  holdId: string;
}

export interface ReleaseHoldResponse {
  holdId: string;
  released: boolean;
  status: string;
}

export interface CreateBookingParams {
  propertyId: string;
  checkIn: string;
  checkOut: string;
  guests: number;
  holdId?: string;
  /** Optional caller estimate, used only as an extra pre-payment cap check. */
  depositUsdc?: number;
}

/**
 * Agent-side deposit state. `submitted` means SafeTrust accepted the signed
 * deposit; only the backend's on-chain poller may report `funded`, which the
 * agent reads from `GET /api/reservations/:id`.
 */
export type BookingFundingStatus = 'escrow_created' | 'submitted' | 'funded';

export interface BookingRecord {
  bookingId: string;
  propertyId: string;
  propertyName?: string;
  contractId: string;
  checkIn: string;
  checkOut: string;
  guests?: number;
  /** Stay total from the hold or availability quote; the booking response has none. */
  totalUsdc?: number;
  depositUsdc: number;
  assetCode: 'USDC';
  assetContract: string;
  unsignedXdr: string;
  status: BookingFundingStatus;
  feePaidUsdc: number;
}

/** The guest's answer is what lets an agent session submit a deposit (#943). */
export type DepositApprovalStatus =
  | 'pending'
  | 'approved'
  | 'declined'
  | 'expired'
  | 'used';

export interface RequestDepositApprovalParams {
  bookingId: string;
}

export interface DepositApprovalRecord {
  approvalId: string;
  status: DepositApprovalStatus;
  bookingId: string;
  /** True only for a fresh `approved` answer: this is what unlocks /submit. */
  approved: boolean;
  propertyName: string | null;
  checkIn: string;
  checkOut: string;
  depositUsdc: number;
  remainingUsdc: number;
  totalUsdc: number;
  currency: string;
  expiresAt: string;
  decidedAt?: string;
  /** Link to the page where the guest answers, when the server is configured with one. */
  approvalUrl?: string;
  /** Plain-words guidance for the model, derived from `status`. */
  next_step: string;
}

export interface SubmitDepositParams {
  bookingId: string;
  contractId: string;
  signedXdr: string;
  txHash: string;
  amountUsdc: number;
}

export interface SubmitDepositResponse {
  bookingId: string;
  contractId: string;
  txHash: string;
  status: 'submitted';
  /** `confirmed` on 200, `pending` when SafeTrust answered 202 pending_confirmation. */
  confirmation: 'confirmed' | 'pending';
  /** Reservation status SafeTrust reported; stays escrow_created until the poller runs. */
  reservationStatus: string;
  amountUsdc: number;
  next_step: string;
}

export interface BookingStatus {
  bookingId: string;
  status: ReservationStatus;
  depositFunded: boolean;
  contractId: string | null;
  propertyName: string;
}

export interface VerifyPropertyDetailsParams {
  propertyId: string;
}

export interface PropertyVerificationReport {
  propertyId: string;
  listingActive: boolean;
  hostHasVerifiedWallet: boolean;
  openReportsCount: number;
  capacity: number | null;
  bedrooms: number | null;
  lastUpdatedAt: string | null;
  checkedAt: string;
  verificationScope: string;
  feePaidUsdc: number;
}

export interface CheckBookingConditionsParams {
  propertyId: string;
  checkIn: string;
  checkOut: string;
  guests: number;
}

export interface BookingConditionsReport {
  propertyId: string;
  available: boolean;
  nights: number;
  nightlyPrice: string;
  total: string;
  deposit: string;
  remainingBalance: string;
  asset: 'USDC';
  fees: {
    holdFee: string;
    bookingFee: string;
    asset: 'USDC';
    refundable: boolean;
  };
  holdDurationSeconds: number;
  unfundedDepositPolicy: string;
  checkedAt: string;
  feePaidUsdc: number;
}

/** One guest deposit approval (`/api/v1/agent/approvals`, issue #943). */
export const depositApprovalSchema = z.object({
  id: z.string().min(1),
  status: z.enum(['pending', 'approved', 'declined', 'expired', 'used']),
  reservation_id: z.string().min(1),
  apartment: z.object({
    id: z.string().min(1),
    name: z.string().nullable(),
    location: z.string().nullable(),
    image_url: z.string().nullable(),
  }),
  check_in: z.string().min(1),
  check_out: z.string().min(1),
  deposit: z.string().min(1),
  remaining: z.string().min(1),
  total: z.string().min(1),
  currency: z.string().min(1),
  expires_at: z.string().min(1),
  created_at: z.string().min(1),
  decided_at: z.string().optional(),
  approval_url: z.string().min(1).optional(),
});
export type DepositApprovalPayload = z.infer<typeof depositApprovalSchema>;

export const depositApprovalListSchema = z.object({
  approvals: z.array(depositApprovalSchema),
});
export type DepositApprovalListPayload = z.infer<typeof depositApprovalListSchema>;

export interface SafeTrustApiClientOptions {
  /** Base URL of the SafeTrust API (default: http://localhost:3000) */
  baseUrl?: string;
  /** Session spending ledger */
  ledger: SpendingLedger;
  /** Stellar wallet secret key (S...) — never logged or exposed */
  secretKey: string;
  /** Optional custom fetch function (for testing or mock transport) */
  baseFetch?: typeof globalThis.fetch;
  /** Optional custom payment-wrapped fetch override */
  paymentFetch?: (input: Parameters<typeof globalThis.fetch>[0], init?: PaymentFetchInit) => Promise<Response>;
  /**
   * Firebase ID token of the SafeTrust account the agent books for
   * (default: SAFETRUST_API_TOKEN). Without one, the agent signs in with its
   * own wallet and keeps that session renewed.
   */
  sessionToken?: string;
  /** Wallet session to share with other callers (default: one for this wallet) */
  walletSession?: WalletSession;
  /** Optional custom settlement query callback for reconciling pending x402/MPP fee reservations */
  queryFeeSettlement?: FeeSettlementResolver;
  /** Payment protocol for paid endpoints ('x402' default or 'mpp') */
  paymentProtocol?: PaymentProtocol;
  /** Optional Soroban RPC URL override for MPP/x402 clients */
  stellarRpcUrl?: string;
}

function formatTimeHHMM(isoString: string): string {
  const date = new Date(isoString);
  if (isNaN(date.getTime())) return isoString;
  const hours = String(date.getUTCHours()).padStart(2, '0');
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

/** The search route accepts `max_price` with at most two decimals. */
function formatMaxPrice(maxPrice: number): string {
  if (!Number.isFinite(maxPrice) || maxPrice < 0) {
    throw new Error('max_price must be a non-negative amount');
  }
  const formatted = maxPrice.toFixed(2);
  if (Math.abs(Number(formatted) - maxPrice) > 1e-9) {
    throw new Error('max_price supports at most two decimals');
  }
  return formatted;
}

async function failureText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

/**
 * Typed client for the SafeTrust webhook API.
 *
 * - Every call is authenticated with a Firebase ID token: the one supplied
 *   (`SAFETRUST_API_TOKEN`), or one obtained by signing in with the wallet.
 *   With a session, discovery is free.
 * - Uses `@x402/fetch` bound to `SpendingLedger` for paid endpoints (`hold_dates`, `create_booking`).
 * - Validates each response against the route's contract and fails on a
 *   missing or malformed field instead of filling in a default.
 * - Stores booking quotes (`contract_id`, `deposit`, `unsigned_xdr`) in-memory so
 *   `fund_deposit` can verify the XDR against the exact quoted booking parameters.
 */
export class SafeTrustApiClient {
  private readonly baseUrl: string;
  private readonly ledger: SpendingLedger;
  private readonly keypair: Keypair;
  private readonly baseFetch: typeof globalThis.fetch;
  private readonly paymentProtocol: PaymentProtocol;
  private readonly payFetch: (input: Parameters<typeof globalThis.fetch>[0], init?: PaymentFetchInit) => Promise<Response>;
  private readonly getSessionToken: () => Promise<string>;

  private readonly bookingsById = new Map<string, BookingRecord>();
  private readonly holdsById = new Map<string, HoldRecord>();
  private readonly availabilityByStay = new Map<string, AvailabilityQuote>();
  private readonly propertyNames = new Map<string, string>();
  private readonly queryFeeSettlement?: FeeSettlementResolver;

  private makeStayQuoteKey(
    propertyId: string,
    checkIn: string,
    checkOut: string,
    guests: number
  ): string {
    return JSON.stringify([propertyId, checkIn, checkOut, guests]);
  }

  constructor(options: SafeTrustApiClientOptions) {
    this.baseUrl = (
      options.baseUrl ??
      process.env.SAFETRUST_API_URL ??
      DEFAULT_SAFETRUST_API_URL
    ).replace(/\/+$/, '');
    this.ledger = options.ledger;
    this.keypair = Keypair.fromSecret(options.secretKey.trim());
    this.baseFetch = options.baseFetch ?? globalThis.fetch;
    const token = (options.sessionToken ?? process.env.SAFETRUST_API_TOKEN ?? '').trim();
    if (token) {
      this.getSessionToken = async () => token;
    } else {
      const session =
        options.walletSession ??
        new WalletSession({
          baseUrl: this.baseUrl,
          secretKey: options.secretKey,
          network: this.ledger.getConfig().network,
          fetch: this.baseFetch,
        });
      this.getSessionToken = () => session.getToken();
    }
    this.queryFeeSettlement = options.queryFeeSettlement;
    this.paymentProtocol =
      options.paymentProtocol ?? this.ledger.getConfig().paymentProtocol;

    if (options.paymentFetch) {
      this.payFetch = options.paymentFetch;
    } else if (this.paymentProtocol === 'mpp') {
      this.payFetch = createMppPaymentFetch({
        baseFetch: this.baseFetch,
        ledger: this.ledger,
        secretKey: options.secretKey.trim(),
        rpcUrl: options.stellarRpcUrl ?? process.env.STELLAR_RPC_URL,
      });
    } else {
      // Forward only an explicit override; createPaymentFetch applies its
      // ledger-then-environment fallback, so an env URL must not be
      // promoted above the ledger's configured RPC URL here.
      this.payFetch = createPaymentFetch({
        baseFetch: this.baseFetch,
        ledger: this.ledger,
        signerOrSecret: options.secretKey.trim(),
        confirmSettlement: (proofHash) => this.getCompletedFeeSettlementStatus(proofHash),
        rpcConfig: options.stellarRpcUrl
          ? { url: options.stellarRpcUrl }
          : undefined,
      });
    }
  }

  public getPaymentProtocol(): PaymentProtocol {
    return this.paymentProtocol;
  }

  public getWalletPublicKey(): string {
    return this.keypair.publicKey();
  }

  public getNetwork(): StellarNetworkName {
    return this.ledger.getConfig().network;
  }

  public getBooking(bookingId: string): BookingRecord | undefined {
    return this.bookingsById.get(bookingId);
  }

  public registerBooking(booking: BookingRecord): void {
    this.bookingsById.set(booking.bookingId, booking);
  }

  public getHold(holdId: string): HoldRecord | undefined {
    return this.holdsById.get(holdId);
  }

  private async getSessionHeaders(): Promise<Record<string, string>> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${await this.getSessionToken()}`,
    };
  }

  /**
   * Free session call: search SafeTrust properties for a stay
   * (`GET /api/v1/properties/search`). Dates and guests are required.
   */
  public async searchProperties(
    params: SearchPropertiesParams
  ): Promise<SearchPropertiesResponse> {
    const operation = 'search_properties';
    const headers = await this.getSessionHeaders();
    const qs = new URLSearchParams({
      check_in: params.checkIn,
      check_out: params.checkOut,
      guests: String(params.guests),
    });
    if (params.location) qs.set('location', params.location);
    if (params.minBedrooms !== undefined) {
      qs.set('min_bedrooms', String(params.minBedrooms));
    }
    if (params.minPrice !== undefined) qs.set('min_price', params.minPrice);
    if (params.maxPrice !== undefined) {
      qs.set('max_price', formatMaxPrice(params.maxPrice));
    }
    if (params.maxTotalPrice !== undefined) {
      qs.set('max_total_price', params.maxTotalPrice);
    }
    if (params.propertyType !== undefined) {
      qs.set('property_type', params.propertyType.join(','));
    }
    if (params.petFriendly !== undefined) {
      qs.set('pet_friendly', String(params.petFriendly));
    }
    if (params.page !== undefined) qs.set('page', String(params.page));
    if (params.limit !== undefined) qs.set('limit', String(params.limit));

    const response = await this.baseFetch(
      `${this.baseUrl}/api/v1/properties/search?${qs.toString()}`,
      { method: 'GET', headers }
    );

    if (!response.ok) {
      throw new Error(
        `${operation} failed (${response.status}): ${await failureText(response)}`
      );
    }

    const data = parseContract(
      propertySearchResponseSchema,
      await readJson(response, operation),
      operation
    );

    const properties: PropertyListing[] = data.properties.map((item) => ({
      id: item.id,
      name: item.name,
      description: item.description,
      address: item.address,
      bedrooms: item.bedrooms,
      maxGuests: item.max_guests,
      available: item.available,
      propertyType: item.property_type,
      nights: item.nights,
      nightlyPriceUsdc: toAmount(item.nightly_price),
      totalUsdc: toAmount(item.total),
      depositUsdc: toAmount(item.deposit),
      assetCode: item.asset,
    }));

    // Each result is the server's quote for this exact stay: keep it so a
    // later booking can check AGENT_MAX_DEPOSIT before paying.
    for (const property of properties) {
      this.propertyNames.set(property.id, property.name);
      this.availabilityByStay.set(
        this.makeStayQuoteKey(property.id, params.checkIn, params.checkOut, params.guests),
        {
          propertyId: property.id,
          propertyName: property.name,
          available: property.available,
          checkIn: params.checkIn,
          checkOut: params.checkOut,
          guests: params.guests,
          nights: property.nights,
          nightlyPriceUsdc: property.nightlyPriceUsdc,
          totalUsdc: property.totalUsdc,
          depositUsdc: property.depositUsdc,
          assetCode: 'USDC',
          feePaidUsdc: 0,
        }
      );
    }

    return {
      properties,
      page: data.page,
      limit: data.limit,
      hasMore: data.has_more,
      feePaidUsdc: 0,
    };
  }

  /**
   * Free session call: availability and total + deposit quote for a stay
   * (`GET /api/v1/properties/:id/availability`).
   */
  public async checkAvailability(
    params: CheckAvailabilityParams
  ): Promise<AvailabilityQuote> {
    const operation = 'check_availability';
    const headers = await this.getSessionHeaders();
    const qs = new URLSearchParams({
      check_in: params.checkIn,
      check_out: params.checkOut,
      guests: String(params.guests),
    });

    const response = await this.baseFetch(
      `${this.baseUrl}/api/v1/properties/${encodeURIComponent(params.propertyId)}/availability?${qs.toString()}`,
      { method: 'GET', headers }
    );

    if (!response.ok) {
      throw new Error(
        `${operation} failed (${response.status}): ${await failureText(response)}`
      );
    }

    const data = parseContract(
      propertyAvailabilityResponseSchema,
      await readJson(response, operation),
      operation
    );

    const quote: AvailabilityQuote = {
      propertyId: data.property_id,
      propertyName: this.propertyNames.get(data.property_id),
      available: data.available,
      checkIn: params.checkIn,
      checkOut: params.checkOut,
      guests: params.guests,
      nights: data.nights,
      nightlyPriceUsdc: toAmount(data.nightly_price),
      totalUsdc: toAmount(data.total),
      depositUsdc: toAmount(data.deposit),
      assetCode: data.asset,
      feePaidUsdc: 0,
    };

    this.availabilityByStay.set(
      this.makeStayQuoteKey(params.propertyId, params.checkIn, params.checkOut, params.guests),
      quote
    );
    return quote;
  }

  /**
   * Paid x402 call: place a temporary hold on dates (`POST /api/v1/bookings/hold`).
   */
  public async holdDates(params: HoldDatesParams): Promise<HoldRecord> {
    const operation = 'hold_dates';
    const headers = await this.getSessionHeaders();

    const response = await this.payFetch(`${this.baseUrl}/api/v1/bookings/hold`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        property_id: params.propertyId,
        check_in: params.checkIn,
        check_out: params.checkOut,
        guests: params.guests,
      }),
    });

    if (!response.ok) {
      throw new Error(
        `${operation} failed (${response.status}): ${await failureText(response)}`
      );
    }

    const data = parseContract(
      holdResponseSchema,
      await readJson(response, operation),
      operation
    );
    const feePaidUsdc = getPaymentRecordForResponse(response)?.amountUsdc ?? 0;

    const hold: HoldRecord = {
      holdId: data.hold_id,
      propertyId: params.propertyId,
      propertyName: this.propertyNames.get(params.propertyId),
      checkIn: params.checkIn,
      checkOut: params.checkOut,
      guests: params.guests,
      expiresAt: data.expires_at,
      heldUntilFormatted: formatTimeHHMM(data.expires_at),
      totalUsdc: toAmount(data.quote.total),
      depositUsdc: toAmount(data.quote.deposit),
      assetCode: data.quote.asset,
      feePaidUsdc,
    };

    this.holdsById.set(hold.holdId, hold);
    return hold;
  }

  /**
   * Free session call: release an active date hold (`DELETE /api/v1/bookings/hold/:id`).
   */
  public async releaseHold(
    params: ReleaseHoldParams
  ): Promise<ReleaseHoldResponse> {
    const headers = await this.getSessionHeaders();
    const response = await this.baseFetch(
      `${this.baseUrl}/api/v1/bookings/hold/${encodeURIComponent(params.holdId)}`,
      { method: 'DELETE', headers }
    );

    if (!response.ok) {
      throw new Error(
        `release_hold failed (${response.status}): ${await failureText(response)}`
      );
    }

    this.holdsById.delete(params.holdId);
    return {
      holdId: params.holdId,
      released: true,
      status: 'released',
    };
  }

  /**
   * Paid x402 call: create a booking and deploy its escrow (`POST /api/v1/bookings`).
   *
   * AGENT_MAX_DEPOSIT is checked before paying against the server's own quote
   * for the stay (hold, search or availability), and again against the
   * `deposit` the booking response returns. A booking whose returned deposit
   * is above the limit is kept (its fee is paid) but refused before signing.
   */
  public async createBooking(
    params: CreateBookingParams
  ): Promise<BookingRecord> {
    const operation = 'create_booking';
    const stayKey = this.makeStayQuoteKey(
      params.propertyId,
      params.checkIn,
      params.checkOut,
      params.guests
    );
    const holdMatchesRequest = (hold: HoldRecord): boolean =>
      hold.propertyId === params.propertyId &&
      hold.checkIn === params.checkIn &&
      hold.checkOut === params.checkOut &&
      hold.guests === params.guests;
    const getMatchingHold = (): HoldRecord | undefined => {
      const raw = params.holdId ? this.holdsById.get(params.holdId) : undefined;
      return raw && holdMatchesRequest(raw) ? raw : undefined;
    };

    // SafeTrust books the hold's own stay, so a hold for other terms would be
    // paid for and labeled as this request. Refuse it before paying. A hold
    // this session does not know is checked by the webhook, which answers 409
    // `hold_terms_mismatch` before settling the fee.
    const knownHold = params.holdId ? this.holdsById.get(params.holdId) : undefined;
    if (knownHold && !holdMatchesRequest(knownHold)) {
      throw new Error(
        `${operation}: hold ${knownHold.holdId} is for property ${knownHold.propertyId}, ` +
          `${knownHold.checkIn} to ${knownHold.checkOut}, ${knownHold.guests} guest(s); ` +
          'it does not match the requested booking. Nothing was paid.'
      );
    }

    // The server's quote for this stay, if one is known. Once refreshed
    // below, the current availability quote wins over an older hold or search
    // quote, since the booking route recomputes the deposit itself.
    let refreshedQuote = false;
    const knownServerDeposit = (): number | undefined => {
      const cached = this.availabilityByStay.get(stayKey)?.depositUsdc;
      return refreshedQuote
        ? (cached ?? getMatchingHold()?.depositUsdc)
        : (getMatchingHold()?.depositUsdc ?? cached);
    };
    const exceedsDepositCap = (amount: number): boolean => {
      try {
        this.ledger.verifyDepositLimit(amount);
        return false;
      } catch (err) {
        if (err instanceof SpendingLimitError) return true;
        throw err;
      }
    };

    // Refresh the quote when none is known, and before refusing on a cached
    // one: the host may have lowered the deposit since it was quoted.
    const cachedDeposit = knownServerDeposit();
    if (cachedDeposit === undefined || exceedsDepositCap(cachedDeposit)) {
      try {
        await this.checkAvailability({
          propertyId: params.propertyId,
          checkIn: params.checkIn,
          checkOut: params.checkOut,
          guests: params.guests,
        });
        refreshedQuote = true;
      } catch {
        // The booking route quotes the deposit itself; the check on its
        // returned `deposit` below still refuses an over-limit booking.
      }
    }

    const verifyLatestDepositCap = (): void => {
      const serverDeposit = knownServerDeposit();
      if (serverDeposit !== undefined) {
        this.ledger.verifyDepositLimit(serverDeposit);
      }
      if (params.depositUsdc !== undefined) {
        this.ledger.verifyDepositLimit(params.depositUsdc);
      }
    };

    // Check AGENT_MAX_DEPOSIT before paying, and again right before the x402
    // payment is created so a newer cached quote cannot bypass the cap.
    verifyLatestDepositCap();
    const headers = await this.getSessionHeaders();

    const body: Record<string, unknown> = {
      property_id: params.propertyId,
      check_in: params.checkIn,
      check_out: params.checkOut,
      guests: params.guests,
    };
    if (params.holdId) body.hold_id = params.holdId;

    const response = await this.payFetch(`${this.baseUrl}/api/v1/bookings`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      onBeforePayment: () => verifyLatestDepositCap(),
    });

    if (!response.ok) {
      throw new Error(
        `${operation} failed (${response.status}): ${await failureText(response)}`
      );
    }

    const data = parseContract(
      createBookingResponseSchema,
      await readJson(response, operation),
      operation
    );
    const feePaidUsdc = getPaymentRecordForResponse(response)?.amountUsdc ?? 0;

    // Validate the raw deposit string before Number() so an over-precise
    // value cannot be rounded into range.
    if (!isExact7DecimalAmount(data.deposit)) {
      throw new SpendingLimitError(
        'INVALID_REQUIREMENT',
        `Booking deposit "${data.deposit}" is not an exact 7-decimal USDC amount (booking_id: ${data.reservation_id})`
      );
    }
    const depositUsdc = toAmount(data.deposit);

    const hold = getMatchingHold();
    const quote = this.availabilityByStay.get(stayKey);

    const booking: BookingRecord = {
      bookingId: data.reservation_id,
      propertyId: params.propertyId,
      propertyName:
        hold?.propertyName ?? quote?.propertyName ?? this.propertyNames.get(params.propertyId),
      contractId: data.contract_id,
      checkIn: params.checkIn,
      checkOut: params.checkOut,
      guests: params.guests,
      totalUsdc: hold?.totalUsdc ?? quote?.totalUsdc,
      depositUsdc,
      assetCode: data.asset,
      // The route returns the asset code only; the contract is the configured
      // network USDC, and fund_deposit verifies the XDR against it.
      assetContract: this.ledger.getConfig().expectedAssetContract,
      unsignedXdr: data.unsigned_xdr,
      status: 'escrow_created',
      feePaidUsdc,
    };

    // Keep the paid booking before the cap check so its ID is never lost.
    this.bookingsById.set(booking.bookingId, booking);

    try {
      this.ledger.verifyDepositLimit(depositUsdc);
    } catch (err) {
      if (err instanceof SpendingLimitError) {
        throw new SpendingLimitError(
          err.code,
          `${err.message} (booking_id: ${booking.bookingId})`
        );
      }
      throw err;
    }

    return booking;
  }

  /**
   * Settlement status of a fee paid with the given proof hash
   * (`GET /api/v1/payments/settlements/:proof_hash`). The backend only
   * returns the caller's own fees; any other hash answers 404.
   */
  public async getFeeSettlementStatus(proofHash: string): Promise<FeeSettlementStatus> {
    const operation = 'reconcile_fee_reservation';
    const headers = await this.getSessionHeaders();
    const response = await this.baseFetch(
      `${this.baseUrl}/api/v1/payments/settlements/${encodeURIComponent(proofHash)}`,
      { method: 'GET', headers }
    );

    // 404: SafeTrust holds no settlement of this proof for this account, which
    // can also mean the request never reached it yet. Keep the fee pending.
    // SafeTrust writes `failed` only when settlement was declined or never
    // attempted; a lost facilitator reply stays `pending`.
    if (!response.ok) {
      return 'unknown';
    }

    const data = parseContract(
      feeSettlementResponseSchema,
      await readJson(response, operation),
      operation
    );
    switch (data.status) {
      case 'settled':
        return 'settled';
      case 'failed':
        return 'not_settled';
      default:
        return 'unknown';
    }
  }

  /**
   * Settlement of a fee proof whose paid request already completed with 2xx.
   * SafeTrust settles a fee inside the request, so once the request finished
   * a proof with no settlement row was never charged: an idempotent replay
   * (e.g. a converted hold returning its existing booking) answers 2xx
   * without settling the new proof. A failed lookup stays `unknown`.
   */
  public async getCompletedFeeSettlementStatus(
    proofHash: string
  ): Promise<FeeSettlementStatus> {
    const operation = 'confirm_fee_settlement';
    const response = await this.baseFetch(
      `${this.baseUrl}/api/v1/payments/settlements/${encodeURIComponent(proofHash)}`,
      { method: 'GET', headers: await this.getSessionHeaders() }
    );
    if (response.status === 404) {
      return 'not_settled';
    }
    if (!response.ok) {
      return 'unknown';
    }
    const data = parseContract(
      feeSettlementResponseSchema,
      await readJson(response, operation),
      operation
    );
    switch (data.status) {
      case 'settled':
        return 'settled';
      case 'failed':
        return 'not_settled';
      default:
        return 'unknown';
    }
  }

  /**
   * Reconcile a pending x402 fee reservation by asking SafeTrust for the
   * settlement of the exact payment proof it sent. Commits if settled,
   * releases if the settlement failed, and keeps it pending otherwise.
   */
  public async reconcilePendingFee(
    reservationId: string
  ): Promise<ReconcileFeeReservationResult> {
    const resolver: FeeSettlementResolver =
      this.queryFeeSettlement ??
      (async (reservation: Readonly<FeeReservation>): Promise<FeeSettlementStatus> => {
        if (!reservation.proofHash) {
          return 'unknown';
        }
        return this.getFeeSettlementStatus(reservation.proofHash);
      });

    return this.ledger.reconcileFeeReservation(reservationId, resolver);
  }

  /**
   * Read the booking's reservation status (`GET /api/reservations/:id`). Only
   * the backend's on-chain poller marks a deposit funded.
   */
  public async getBookingStatus(bookingId: string): Promise<BookingStatus> {
    const operation = 'booking_status';
    const headers = await this.getSessionHeaders();
    const response = await this.baseFetch(
      `${this.baseUrl}/api/reservations/${encodeURIComponent(bookingId)}`,
      { method: 'GET', headers }
    );

    if (!response.ok) {
      throw new Error(
        `${operation} failed (${response.status}): ${await failureText(response)}`
      );
    }

    const data = parseContract(
      reservationResponseSchema,
      await readJson(response, operation),
      operation
    );
    const depositFunded = DEPOSIT_FUNDED_STATUSES.has(data.status);
    const existing = this.bookingsById.get(bookingId);
    if (existing && depositFunded) {
      existing.status = 'funded';
    }

    return {
      bookingId: data.id,
      status: data.status,
      depositFunded,
      contractId: data.contractId,
      propertyName: data.apartment.name,
    };
  }

  /**
   * Before retrying a deposit whose submission outcome was uncertain, ask
   * SafeTrust whether it was funded. `escrow_created` does not prove the
   * earlier transaction failed (the poller may not have run yet), so anything
   * short of a funded status stays `unknown` and no second deposit is signed.
   */
  public async reconcileBookingFunding(
    bookingId: string
  ): Promise<'funded' | 'unknown'> {
    try {
      const status = await this.getBookingStatus(bookingId);
      return status.depositFunded ? 'funded' : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  /**
   * Ask the guest to approve this deposit (`POST /api/v1/agent/approvals`).
   *
   * The agent never signs a deposit on its own authority: this creates (or
   * returns the still-live) request, and the guest approves it on the SafeTrust
   * website. The call is safe to retry; it returns the same request instead of
   * a duplicate.
   */
  public async requestDepositApproval(
    params: RequestDepositApprovalParams
  ): Promise<DepositApprovalRecord> {
    const operation = 'request_deposit_approval';
    const response = await this.baseFetch(`${this.baseUrl}/api/v1/agent/approvals`, {
      method: 'POST',
      headers: await this.getSessionHeaders(),
      body: JSON.stringify({ reservation_id: params.bookingId }),
    });

    if (!response.ok) {
      const errText = await failureText(response);
      throw new ApiContractError(
        operation,
        `request failed (${response.status}): ${errText}`
      );
    }

    const body = await readJson(response, operation);
    const approval = parseContract(depositApprovalSchema, body, operation);
    return toDepositApprovalRecord(approval, response.status === 201);
  }

  /**
   * Read one approval request (`GET /api/v1/agent/approvals/:id`). Poll this
   * after asking, then submit only when `approved` is true.
   */
  public async getDepositApproval(approvalId: string): Promise<DepositApprovalRecord> {
    const operation = 'get_deposit_approval';
    const response = await this.baseFetch(
      `${this.baseUrl}/api/v1/agent/approvals/${encodeURIComponent(approvalId)}`,
      { method: 'GET', headers: await this.getSessionHeaders() }
    );

    if (!response.ok) {
      const errText = await failureText(response);
      throw new ApiContractError(
        operation,
        `read failed (${response.status}): ${errText}`
      );
    }

    const body = await readJson(response, operation);
    const approval = parseContract(depositApprovalSchema, body, operation);
    return toDepositApprovalRecord(approval, false);
  }

  /**
   * Submit the signed escrow deposit XDR (`POST /api/v1/bookings/:id/submit`).
   * A success means SafeTrust accepted the deposit (`submitted`); the
   * reservation stays `escrow_created` until the on-chain poller marks it funded.
   */
  public async submitSignedDeposit(
    params: SubmitDepositParams
  ): Promise<SubmitDepositResponse> {
    const operation = 'fund_deposit';
    // Nothing was submitted yet, so a failed sign-in is safe to retry.
    const headers = await this.getSessionHeaders().catch((error: unknown) => {
      throw new DepositSubmissionError(
        `${operation} failed: ${error instanceof Error ? error.message : String(error)}`,
        { definitive: true }
      );
    });
    const response = await this.baseFetch(
      `${this.baseUrl}/api/v1/bookings/${encodeURIComponent(params.bookingId)}/submit`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ signed_xdr: params.signedXdr }),
      }
    );

    if (!response.ok) {
      const errText = await failureText(response);
      const definitive = response.status >= 400 && response.status < 500;
      if (response.status === 403) {
        // Issue #943: an agent session cannot move the deposit without the
        // guest's approval. Say which request is waiting instead of leaving a
        // bare 403 for the model to guess at.
        const blocked = parseApprovalBlock(errText);
        if (blocked) {
          throw new DepositSubmissionError(
            `${operation} refused (403): ${blocked.message}`,
            { definitive: true, statusCode: response.status }
          );
        }
      }
      throw new DepositSubmissionError(
        `${operation} submission failed (${response.status}): ${errText}`,
        { definitive, statusCode: response.status }
      );
    }

    const body = await readJson(response, operation);
    let txHash: string;
    let confirmation: 'confirmed' | 'pending';
    let reservationStatus: string;
    let contractId: string;
    if (response.status === 202) {
      const pending = parseContract(submitBookingPendingSchema, body, operation);
      txHash = pending.tx_hash ?? params.txHash;
      confirmation = 'pending';
      reservationStatus = pending.status;
      contractId = pending.contract_id;
    } else {
      const done = parseContract(submitBookingSuccessSchema, body, operation);
      txHash = done.tx_hash;
      confirmation = 'confirmed';
      reservationStatus = done.status;
      contractId = done.contract_id;
    }

    if (contractId !== params.contractId) {
      throw new ApiContractError(
        operation,
        `contract_id ${contractId} does not match the signed deposit's ${params.contractId}`
      );
    }

    const existing = this.bookingsById.get(params.bookingId);
    if (existing && existing.status !== 'funded') {
      existing.status = 'submitted';
    }

    return {
      bookingId: params.bookingId,
      contractId,
      txHash,
      status: 'submitted',
      confirmation,
      reservationStatus,
      amountUsdc: params.amountUsdc,
      next_step:
        'The deposit is submitted. Call booking_status to read when SafeTrust marks the reservation funded.',
    };
  }

  /**
   * Paid x402/MPP call: verify provable property details
   * (`/api/v1/agent-services/properties/:id/verification`).
   */
  public async verifyPropertyDetails(
    params: VerifyPropertyDetailsParams
  ): Promise<PropertyVerificationReport> {
    const response = await this.payFetch(
      `${this.baseUrl}/api/v1/agent-services/properties/${encodeURIComponent(params.propertyId)}/verification`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
        },
      }
    );

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(
        `verify_property_details failed (${response.status}): ${errText}`
      );
    }

    const data = (await response.json()) as Record<string, unknown>;
    const feePaidUsdc = getPaymentRecordForResponse(response)?.amountUsdc ?? 0;

    return {
      propertyId: String(data.property_id ?? params.propertyId),
      listingActive: Boolean(data.listing_active),
      hostHasVerifiedWallet: Boolean(data.host_has_verified_wallet),
      openReportsCount: Number(data.open_reports_count ?? 0),
      capacity:
        data.capacity !== undefined && data.capacity !== null
          ? Number(data.capacity)
          : null,
      bedrooms:
        data.bedrooms !== undefined && data.bedrooms !== null
          ? Number(data.bedrooms)
          : null,
      lastUpdatedAt:
        typeof data.last_updated_at === 'string' ? data.last_updated_at : null,
      checkedAt: String(data.checked_at ?? ''),
      verificationScope: String(
        data.verification_scope ?? 'database_records_only'
      ),
      feePaidUsdc,
    };
  }

  /**
   * Paid x402/MPP call: check booking conditions, fees, hold duration, and
   * unfunded deposit policy (`/api/v1/agent-services/properties/:id/booking-conditions`).
   */
  public async checkBookingConditions(
    params: CheckBookingConditionsParams
  ): Promise<BookingConditionsReport> {
    const qs = new URLSearchParams({
      check_in: params.checkIn,
      check_out: params.checkOut,
      guests: String(params.guests),
    });

    const response = await this.payFetch(
      `${this.baseUrl}/api/v1/agent-services/properties/${encodeURIComponent(params.propertyId)}/booking-conditions?${qs.toString()}`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
        },
      }
    );

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(
        `check_booking_conditions failed (${response.status}): ${errText}`
      );
    }

    const data = (await response.json()) as Record<string, unknown>;
    const feePaidUsdc = getPaymentRecordForResponse(response)?.amountUsdc ?? 0;
    const rawFees = (data.fees ?? {}) as Record<string, unknown>;

    return {
      propertyId: String(data.property_id ?? params.propertyId),
      available: Boolean(data.available),
      nights: Number(data.nights ?? 0),
      nightlyPrice: String(data.nightly_price ?? '0.00'),
      total: String(data.total ?? '0.00'),
      deposit: String(data.deposit ?? '0.00'),
      remainingBalance: String(data.remaining_balance ?? data.total ?? '0.00'),
      asset: 'USDC',
      fees: {
        holdFee: String(rawFees.hold_fee ?? '0.01'),
        bookingFee: String(rawFees.booking_fee ?? '0.10'),
        asset: 'USDC',
        refundable: Boolean(rawFees.refundable ?? false),
      },
      holdDurationSeconds: Number(data.hold_duration_seconds ?? 600),
      unfundedDepositPolicy: String(data.unfunded_deposit_policy ?? ''),
      checkedAt: String(data.checked_at ?? ''),
      feePaidUsdc,
    };
  }
}
