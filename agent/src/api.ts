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
  page?: number;
  limit?: number;
}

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
