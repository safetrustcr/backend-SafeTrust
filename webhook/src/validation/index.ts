import { z } from 'zod'
import { amountToStroops } from '../lib/stellar-amounts'
import { PROPERTY_TYPES } from '../lib/property-types'
import { DEPOSIT_ERROR, isValidDeposit } from '../lib/deposit'
import { isPositiveCentAmount } from '../lib/usdc-amount'

const nonEmptyString = z.string().trim().min(1)
const positiveNumber = z.union([z.number(), z.string()]).refine((value) => {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0
}, 'Must be a positive number')
const uuid = z.string().uuid()
const databaseUuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
const MAX_SAFE_OFFSET = Number.MAX_SAFE_INTEGER
const MAX_RESERVATION_LIMIT = 100
const nonNegativeAmountQuery = z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/)

function isValidCalendarDate(value: string): boolean {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  return month >= 1 && month <= 12 &&
    day >= 1 &&
    day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
}

export const emptyBodySchema = z.object({}).passthrough().optional()

export const syncWalletSchema = z.object({
  wallet_address: nonEmptyString,
  chain_type: z.enum(['ETH', 'STELLAR', 'BSC']),
  is_primary: z.boolean().optional().default(false),
}).passthrough()
export type SyncWalletBody = z.infer<typeof syncWalletSchema>

export const createWalletChallengeSchema = z.object({
  wallet_address: nonEmptyString,
}).passthrough()
export type CreateWalletChallengeBody = z.infer<typeof createWalletChallengeSchema>

export const verifyWalletChallengeSchema = z.object({
  challengeId: uuid,
  signature: z.string().regex(/^[a-fA-F0-9]{128}$/),
  is_primary: z.boolean().optional().default(false),
}).passthrough()
export type VerifyWalletChallengeBody = z.infer<typeof verifyWalletChallengeSchema>

export const verifyWalletSessionSchema = z.object({
  challengeId: uuid,
  signature: z.string().regex(/^[a-fA-F0-9]{128}$/),
})

export const apartmentParamsSchema = z.object({
  id: databaseUuid,
})

const apartmentListQuerySchema = z.object({
  location: z.string().optional(),
  minPrice: z.string().regex(/^\d+(\.\d+)?$/).optional(),
  maxPrice: z.string().regex(/^\d+(\.\d+)?$/).optional(),
  bedrooms: z.string().regex(/^\d+$/).optional(),
  petFriendly: z.preprocess(
    (value) => typeof value === 'string' ? value.toLowerCase() : value,
    z.enum(['true', 'false', '1', '0', 'yes', 'no'])
  ).optional(),
  category: z.string().optional(),
  checkIn: z.string().optional(),
  checkOut: z.string().optional(),
  page: z.string().regex(/^[1-9]\d*$/).optional(),
  limit: z.string().regex(/^[1-9]\d*$/).optional(),
  sort: z.enum(['price_asc', 'price_desc', 'created_at']).optional(),
})
.refine((query) => query.limit === undefined || Number(query.limit) <= 100, {
  path: ['limit'],
  message: 'Must be 100 or less',
})
.refine(
  (query) => query.checkIn === undefined || isValidCalendarDate(query.checkIn),
  {
    path: ['checkIn'],
    message: 'Must be a valid calendar date',
  }
)
.refine(
  (query) => query.checkOut === undefined || isValidCalendarDate(query.checkOut),
  {
    path: ['checkOut'],
    message: 'Must be a valid calendar date',
  }
)
.refine(
  (query) =>
    (query.checkIn === undefined && query.checkOut === undefined) ||
    (query.checkIn !== undefined &&
      query.checkOut !== undefined &&
      isValidCalendarDate(query.checkIn) &&
      isValidCalendarDate(query.checkOut) &&
      query.checkOut > query.checkIn),
  {
    path: ['checkIn'],
    message: 'Both dates must use YYYY-MM-DD and checkOut must be after checkIn',
  }
)
export { apartmentListQuerySchema }
export type ApartmentListQuery = z.infer<typeof apartmentListQuerySchema>

const futureDateQuery = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const [year, month, day] = value.split('-').map(Number)
  const parsed = new Date(Date.UTC(year, month - 1, day))
  const validCalendarDate = parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() === month - 1
    && parsed.getUTCDate() === day
  return validCalendarDate && value > new Date().toISOString().slice(0, 10)
}, 'Must be a valid future date')

const MAX_DATABASE_INTEGER = 2_147_483_647
const isDatabaseInteger = (value: number): boolean =>
  Number.isSafeInteger(value) && value <= MAX_DATABASE_INTEGER

const positiveIntegerQuery = z.union([
  z.string().regex(/^[1-9]\d*$/).transform(Number),
  z.number().int().positive(),
])
  .refine(isDatabaseInteger, 'Must be a 32-bit integer')

function validatePropertyDateRange(
  checkIn: string,
  checkOut: string,
  context: z.RefinementCtx
): void {
  if (checkOut <= checkIn) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['check_out'],
      message: 'Must be after check_in',
    })
  }
}

export const propertySearchQuerySchema = z.object({
  guests: positiveIntegerQuery,
  location: z.string().trim().min(1).optional(),
  min_bedrooms: z.union([
    z.string().regex(/^[1-9]\d*$/).transform(Number),
    z.number().int().positive(),
  ]).refine(isDatabaseInteger, 'Must be a 32-bit integer').optional(),
  min_price: nonNegativeAmountQuery.optional(),
  max_price: nonNegativeAmountQuery.optional(),
  max_total_price: nonNegativeAmountQuery.optional(),
  pet_friendly: z.preprocess(
    (value) => typeof value === 'string' ? value.toLowerCase() : value,
    z.union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  ).transform((value) => value === true || value === 'true' || value === '1').optional(),
  property_type: z.union([z.string(), z.array(z.string())])
    .transform((value) =>
      (Array.isArray(value) ? value : [value])
        .flatMap((type) => type.split(','))
        .map((type) => type.trim().toLowerCase())
    )
    .pipe(z.array(z.enum(PROPERTY_TYPES)).min(1))
    .optional(),
  page: positiveIntegerQuery.default(1),
  limit: positiveIntegerQuery.refine((value) => value <= 50, 'Must be 50 or less').default(20),
  check_in: futureDateQuery,
  check_out: futureDateQuery,
}).superRefine((query, context) => {
  validatePropertyDateRange(query.check_in, query.check_out, context)
  const offset = (query.page - 1) * query.limit
  if (!Number.isSafeInteger(offset) || offset + query.limit + 1 > 2147483647) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['page'],
      message: 'Requested page is too large',
    })
  }
})
export type PropertySearchQuery = z.infer<typeof propertySearchQuerySchema>

export const propertyAvailabilityQuerySchema = z.object({
  guests: positiveIntegerQuery,
  check_in: futureDateQuery,
  check_out: futureDateQuery,
}).superRefine((query, context) => {
  validatePropertyDateRange(query.check_in, query.check_out, context)
})
export type PropertyAvailabilityQuery = z.infer<typeof propertyAvailabilityQuerySchema>

export const propertyAvailabilityParamsSchema = z.object({
  id: databaseUuid,
})

export const createApartmentSchema = z.object({
  name: nonEmptyString,
  location: nonEmptyString,
  pricePerNight: z.union([z.number(), z.string()])
    .refine(isPositiveCentAmount, 'Must be a positive amount with at most two decimals'),
  securityDeposit: z.union([z.number(), z.string()]).optional()
    .refine((value) => value === undefined || isValidDeposit(value), DEPOSIT_ERROR),
  promotionPercent: z.union([z.number(), z.string()]).nullable().optional()
    .refine((value) => value == null || (
      Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= 100
    ), 'Must be between 0 and 100'),
  rooms: z.union([z.number(), z.string()]).optional().default(1)
    .refine((value) => Number.isInteger(Number(value)) && Number(value) >= 1, 'Must be a positive integer'),
  bathrooms: z.union([z.number(), z.string()]).optional().default(1)
    .refine((value) => Number.isFinite(Number(value)) && Number(value) >= 1, 'Must be at least 1'),
  petFriendly: z.boolean().optional().default(false),
  description: z.string().optional().default(''),
}).passthrough()
export type CreateApartmentBody = z.infer<typeof createApartmentSchema>

export const createListingReportSchema = z.object({
  category: z.enum(['inaccurate', 'scam_or_fraud', 'offensive', 'safety', 'duplicate', 'other']),
  details: z.string().trim().max(1000).optional().nullable(),
  clientOpId: databaseUuid,
}).passthrough().superRefine((value, context) => {
  if (value.category === 'other' && (value.details ?? '').trim().length < 10) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['details'],
      message: 'Details must be at least 10 characters for the other category',
    })
  }
})
export type CreateListingReportBody = z.infer<typeof createListingReportSchema>

const calendarDate = z.string().refine((value) => {
  const parsed = new Date(value)
  if (!value.trim() || Number.isNaN(parsed.getTime())) return false
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!match) return true
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  return month >= 1 && month <= 12 && day >= 1 &&
    day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
}, 'Must be a valid calendar date')

export const createBidRequestSchema = z.object({
  apartmentId: databaseUuid.optional(),
  apartment_id: databaseUuid.optional(),
  proposedPrice: positiveNumber.optional(),
  proposed_price: positiveNumber.optional(),
  desiredMoveIn: calendarDate.optional(),
  desired_move_in: calendarDate.optional(),
}).passthrough().superRefine((value, context) => {
  if (!value.apartmentId && !value.apartment_id) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['apartmentId'], message: 'Required' })
  }
  if (value.proposedPrice === undefined && value.proposed_price === undefined) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['proposedPrice'], message: 'Required' })
  }
  if (!value.desiredMoveIn && !value.desired_move_in) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['desiredMoveIn'], message: 'Required' })
  }
})
export type CreateBidRequestBody = z.infer<typeof createBidRequestSchema>

export const updateBidRequestSchema = z.object({
  status: z.enum(['APPROVED', 'CANCELLED', 'CONFIRMED']),
}).passthrough()
export type UpdateBidRequestBody = z.infer<typeof updateBidRequestSchema>

export const createReservationSchema = z.object({
  apartment_id: nonEmptyString,
  check_in_date: z.string().refine((value) => !Number.isNaN(Date.parse(value)), 'Must be a valid date'),
  check_out_date: z.string().refine((value) => !Number.isNaN(Date.parse(value)), 'Must be a valid date'),
  total_amount: z.number().finite().positive(),
  asset_code: z.string().optional(),
  tenant_id: z.string().optional(),
}).passthrough().superRefine((value, context) => {
  if (Date.parse(value.check_out_date) <= Date.parse(value.check_in_date)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['check_out_date'],
      message: 'Must be after check_in_date',
    })
  }
})
export type CreateReservationBody = z.infer<typeof createReservationSchema>

export const reservationListQuerySchema = z.object({
  role: z.enum(['guest', 'host', 'both']).optional(),
  limit: z.string().regex(/^[1-9]\d*$/).optional(),
  offset: z.string().regex(/^\d+$/).optional(),
  page: z.string().regex(/^[1-9]\d*$/).optional(),
}).superRefine((query, context) => {
  if (query.offset !== undefined) {
    const parsedOffset = Number(query.offset)
    if (!Number.isSafeInteger(parsedOffset) || parsedOffset > MAX_SAFE_OFFSET) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['offset'],
        message: 'Must be a non-negative safe integer',
      })
    }
  }

  if (query.page !== undefined && query.offset === undefined) {
    const parsedPage = Number(query.page)
    const requestedLimit = query.limit === undefined
      ? 50
      : Math.min(Number(query.limit), MAX_RESERVATION_LIMIT)
    const derivedOffset = (parsedPage - 1) * requestedLimit
    if (!Number.isSafeInteger(derivedOffset) || derivedOffset > MAX_SAFE_OFFSET) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['page'],
        message: 'Derived offset must be a non-negative safe integer',
      })
    }
  }
})
export type ReservationListQuery = z.infer<typeof reservationListQuerySchema>

export const cancelReservationSchema = z.object({
  reason: z.string().max(500).nullable().optional(),
}).passthrough().default({})
export type CancelReservationBody = z.infer<typeof cancelReservationSchema>

export const createEscrowClaimSchema = z.object({
  body: z.string().trim().refine((text) => {
    const length = Array.from(text).length
    return length >= 10 && length <= 2000
  }, 'Must contain between 10 and 2000 characters'),
  clientOpId: databaseUuid,
}).passthrough()
export type CreateEscrowClaimBody = z.infer<typeof createEscrowClaimSchema>

const initializeEscrowBaseSchema = z.object({
  contract_id: nonEmptyString,
  marker: nonEmptyString,
  approver: nonEmptyString,
  releaser: nonEmptyString,
  resolver: z.string().nullable().optional(),
  amount: positiveNumber.refine((value) => amountToStroops(value) !== null, {
    message: 'Must be a positive finite numeric value',
  }),
  escrow_type: z.enum(['single_release', 'multi_release']),
  asset_code: z.string().optional(),
  asset_issuer: z.string().nullable().optional(),
  reservation_id: z.string().nullable().optional(),
  booking_id: z.string().nullable().optional(),
  room_id: z.string().nullable().optional(),
  hotel_id: z.string().nullable().optional(),
  guest_id: z.string().nullable().optional(),
  booking_metadata: z.object({ reservation_id: z.string().optional() }).passthrough().nullable().optional(),
}).passthrough()

export const escrowInitializationSchema = initializeEscrowBaseSchema
export type EscrowInitializationPayload = z.infer<typeof escrowInitializationSchema>

export const confirmTransactionSchema = z.object({
  submissionPath: z.enum(['helper', 'external']).optional(),
  txHash: z.string().optional(),
  signedXdr: z.string().optional(),
  escrowId: nonEmptyString,
  action: z.enum(['deploy', 'fund']),
  network: z.enum(['testnet', 'mainnet']).optional(),
  isTWGenerated: z.boolean().optional(),
  signingOnly: z.boolean().optional(),
}).passthrough().superRefine((value, context) => {
  const submissionPath = value.submissionPath ?? 'external'
  if (submissionPath === 'helper' && !value.signedXdr) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['signedXdr'], message: 'Required for helper submission' })
  }
  if (submissionPath === 'external' && !value.txHash) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['txHash'], message: 'Required for external submission' })
  }
  if (value.signingOnly) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['signingOnly'], message: 'Cannot advance escrow status by signing alone' })
  }
})
export type ConfirmTransactionBody = z.infer<typeof confirmTransactionSchema>

export const fundEscrowSchema = z.object({
  contractId: nonEmptyString,
  signer: nonEmptyString,
  amount: z.union([z.number(), z.string()])
    .refine((value) => Number.isFinite(Number(value)) && Number(value) > 0, 'Must be a positive number')
    .transform(Number),
}).passthrough()
export type FundEscrowBody = z.infer<typeof fundEscrowSchema>

export const approveMilestoneSchema = z.object({
  contractId: nonEmptyString,
  milestoneId: nonEmptyString,
  approver: nonEmptyString,
  flag: z.literal(true),
}).passthrough()
export type ApproveMilestoneBody = z.infer<typeof approveMilestoneSchema>

export const releaseFundsSchema = z.object({
  contractId: nonEmptyString,
  releaseSigner: nonEmptyString,
}).passthrough()
export type ReleaseFundsBody = z.infer<typeof releaseFundsSchema>

export const disputeEscrowSchema = z.object({
  contractId: nonEmptyString,
  disputeFlag: z.literal(true),
  disputer: nonEmptyString,
}).passthrough()
export type DisputeEscrowBody = z.infer<typeof disputeEscrowSchema>

export const resolveDisputeSchema = z.object({
  contractId: nonEmptyString,
  resolver: nonEmptyString,
  resolutionNote: z.string().optional(),
}).passthrough()
export type ResolveDisputeBody = z.infer<typeof resolveDisputeSchema>

export const reconciliationSyncSchema = z.object({}).passthrough().optional()

/**
 * The limits columns are NUMERIC(20,7): at most 13 integer digits and 7
 * fractional digits. Amounts above this would fail the insert with a generic
 * 500, so validate the bound here and report the offending field as a 400.
 */
const MAX_SPENDING_LIMIT_INTEGER_DIGITS = 13

const SPENDING_LIMIT_DECIMAL_PATTERN = /^\d+(\.\d{1,7})?$/

/**
 * Decimal string (at most 7 fractional digits) -> exact scaled integer, or
 * null when the value is malformed. The format check must run first: BigInt("x")
 * throws, and Zod refinements still execute after an earlier regex failure.
 */
function spendingLimitToAtomic(value: string): bigint | null {
  if (!SPENDING_LIMIT_DECIMAL_PATTERN.test(value)) return null
  const [intPart, fracPart = ''] = value.split('.')
  return BigInt(`${intPart}${`${fracPart}0000000`.slice(0, 7)}`)
}

/** A spending limit: a decimal string with at most 7 decimals, greater than 0. */
const spendingLimitAmount = z
  .string()
  .regex(SPENDING_LIMIT_DECIMAL_PATTERN, 'Must be a decimal string with at most 7 decimals')
  .refine(
    (value) =>
      value.split('.')[0].replace(/^0+/, '').length <= MAX_SPENDING_LIMIT_INTEGER_DIGITS,
    'Must be at most 9999999999999.9999999'
  )
  .refine((value) => {
    const atomic = spendingLimitToAtomic(value)
    return atomic !== null && atomic > 0n
  }, 'Must be greater than 0')

export const updateAgentSpendingLimitsSchema = z
  .object({
    max_per_call: spendingLimitAmount,
    session_budget: spendingLimitAmount,
    max_deposit: spendingLimitAmount,
  })
  .superRefine((value, context) => {
    // Compare exact scaled integers: Number() rounds large decimal strings so
    // two different amounts could pass or fail the check incorrectly. Skip the
    // comparison when either side is malformed; its field refinement reports it.
    const maxPerCallAtomic = spendingLimitToAtomic(value.max_per_call)
    const sessionBudgetAtomic = spendingLimitToAtomic(value.session_budget)
    if (
      maxPerCallAtomic !== null &&
      sessionBudgetAtomic !== null &&
      maxPerCallAtomic > sessionBudgetAtomic
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['max_per_call'],
        message: 'Must be less than or equal to session_budget',
      })
    }
  })
export type UpdateAgentSpendingLimitsBody = z.infer<typeof updateAgentSpendingLimitsSchema>

// ── Agent deposit approvals (issue #943) ──────────────────────────────────────
export const agentApprovalStatusSchema = z.enum([
  'pending',
  'approved',
  'declined',
  'expired',
  'used',
])

/**
 * The agent supplies only the reservation. The deposit, the reservation total
 * and the remainder are read from the database, so a compromised or confused
 * agent cannot ask the guest to approve a smaller amount than is charged.
 */
export const createAgentApprovalSchema = z.object({
  reservation_id: databaseUuid,
}).passthrough()
export type CreateAgentApprovalBody = z.infer<typeof createAgentApprovalSchema>

/**
 * `:id` on the approvals router. Checking it before the handler turns a
 * malformed id into a 400 instead of a driver error from comparing it to a
 * uuid column.
 */
export const agentApprovalParamsSchema = z.object({
  id: databaseUuid,
})
export type AgentApprovalParams = z.infer<typeof agentApprovalParamsSchema>

export const agentApprovalDecisionSchema = z.object({
  note: z.string().trim().max(500).optional(),
}).passthrough().default({})
export type AgentApprovalDecisionBody = z.infer<typeof agentApprovalDecisionSchema>

export const agentApprovalListQuerySchema = z.object({
  status: agentApprovalStatusSchema.optional(),
  limit: z.string().regex(/^[1-9]\d*$/)
    .transform(Number)
    .refine((value) => value <= 100, 'Must be 100 or less')
    .optional(),
}).passthrough()
export type AgentApprovalListQuery = z.infer<typeof agentApprovalListQuerySchema>
