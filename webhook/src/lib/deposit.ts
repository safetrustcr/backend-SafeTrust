/**
 * Security deposit rules for host listings, in USDC.
 *
 * The limits are flat amounts, not multiples of the nightly price: what a guest
 * could damage does not scale with the room rate. They are also enforced by the
 * enforce_apartment_deposit_limits trigger, because hosts can write
 * warranty_deposit through Hasura. Change both together.
 */
export const MIN_DEPOSIT_USDC = 10
export const MAX_DEPOSIT_USDC = 5000
export const DEFAULT_DEPOSIT_NIGHTS = 2

export const DEPOSIT_ERROR =
  `Must be between ${MIN_DEPOSIT_USDC} and ${MAX_DEPOSIT_USDC} USDC with at most two decimals`

export function isValidDeposit(value: unknown): value is number | string {
  if (typeof value !== 'number' && typeof value !== 'string') return false
  if (!/^\d+(?:\.\d{1,2})?$/.test(String(value))) return false
  const amount = Number(value)
  return amount >= MIN_DEPOSIT_USDC && amount <= MAX_DEPOSIT_USDC
}

/** Deposit for a listing whose host did not choose one. */
export function defaultDeposit(pricePerNight: number): number {
  const amount = Math.round(pricePerNight * DEFAULT_DEPOSIT_NIGHTS * 100) / 100
  return Math.min(MAX_DEPOSIT_USDC, Math.max(MIN_DEPOSIT_USDC, amount))
}
