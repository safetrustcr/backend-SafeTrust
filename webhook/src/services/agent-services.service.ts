import { calculatePropertyQuote } from '../lib/property-quote'
import { HOLD_DURATION_MS } from '../repositories/hold.repository'
import {
  findPropertyAvailability,
  findPropertyVerification,
} from '../repositories/property.repository'
import { NotFoundError } from '../utils/errors'

export const HOLD_FEE_USDC = '0.01'
export const BOOKING_FEE_USDC = '0.10'
export const UNFUNDED_DEPOSIT_POLICY =
  'If the escrow deposit is not funded before the hold expires, the reservation is automatically cancelled and the dates are released. Hold and booking fees are non-refundable.'

export interface PropertyVerificationResult {
  property_id: string
  listing_active: boolean
  host_has_verified_wallet: boolean
  open_reports_count: number
  capacity: number | null
  bedrooms: number | null
  last_updated_at: string | null
  checked_at: string
  verification_scope: 'database_records_only'
}

export interface BookingConditionsInput {
  propertyId: string
  checkIn: string
  checkOut: string
  guests: number
}

export interface BookingConditionsResult {
  property_id: string
  available: boolean
  nights: number
  nightly_price: string
  total: string
  deposit: string
  remaining_balance: string
  asset: 'USDC'
  fees: {
    hold_fee: string
    booking_fee: string
    asset: 'USDC'
    refundable: false
  }
  hold_duration_seconds: number
  unfunded_deposit_policy: string
  checked_at: string
}

/**
 * Verifies provable database facts for a property without exposing private
 * host data or claiming physical inspection. Payment-method agnostic.
 */
export async function verifyPropertyDetails(
  propertyId: string,
  now: () => Date = () => new Date()
): Promise<PropertyVerificationResult> {
  const row = await findPropertyVerification(propertyId)
  if (!row) {
    throw new NotFoundError('Property not found')
  }

  return {
    property_id: row.id,
    listing_active: Boolean(row.listing_active),
    host_has_verified_wallet: Boolean(row.host_has_verified_wallet),
    open_reports_count: Number(row.open_reports_count ?? 0),
    capacity: row.max_guests ?? null,
    bedrooms: row.bedrooms ?? null,
    last_updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    checked_at: now().toISOString(),
    verification_scope: 'database_records_only',
  }
}

/**
 * Computes availability, stay pricing, deposit, fees, hold duration, and
 * unfunded-deposit policy for a property stay. Payment-method agnostic.
 */
export async function checkBookingConditions(
  input: BookingConditionsInput,
  now: () => Date = () => new Date()
): Promise<BookingConditionsResult> {
  const property = await findPropertyAvailability({
    id: input.propertyId,
    checkIn: input.checkIn,
    checkOut: input.checkOut,
    guests: input.guests,
  })
  if (!property) {
    throw new NotFoundError('Property not found')
  }

  const quote = calculatePropertyQuote({
    nightlyPrice: property.nightly_price,
    warrantyDeposit: property.warranty_deposit,
    checkIn: input.checkIn,
    checkOut: input.checkOut,
  })

  return {
    property_id: property.id,
    available: Boolean(property.available),
    nights: quote.nights,
    nightly_price: quote.nightlyPrice,
    total: quote.total,
    deposit: quote.deposit,
    remaining_balance: quote.total,
    asset: 'USDC',
    fees: {
      hold_fee: HOLD_FEE_USDC,
      booking_fee: BOOKING_FEE_USDC,
      asset: 'USDC',
      refundable: false,
    },
    hold_duration_seconds: Math.floor(HOLD_DURATION_MS / 1000),
    unfunded_deposit_policy: UNFUNDED_DEPOSIT_POLICY,
    checked_at: now().toISOString(),
  }
}
