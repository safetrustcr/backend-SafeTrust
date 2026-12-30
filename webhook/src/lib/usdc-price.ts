import { STROOPS_PER_UNIT, amountToStroops } from './stellar-amounts'

/**
 * Exact USDC price formatting for x402. USDC on Stellar has 7 decimals, so
 * prices are converted to integer base units and never rounded.
 */

/** Price in 7-decimal base units. Throws unless it is positive and exact. */
export function usdcPriceToBaseUnits(price: string | number): string {
  const units = amountToStroops(price)
  if (units === null) {
    throw new RangeError(
      `Invalid USDC price '${price}': must be greater than zero with at most 7 decimals`
    )
  }
  return units
}

/**
 * Canonical decimal string: at least two decimals, and more only when needed
 * (`0.01`, `0.10`, `0.005`, `0.0000001`).
 *
 * x402 settlement idempotency keys are derived from this format. Changing it
 * would stop already settled payments from being found on retry.
 */
export function formatUsdcPrice(price: string | number): string {
  const units = BigInt(usdcPriceToBaseUnits(price))
  const fraction = String(units % STROOPS_PER_UNIT).padStart(7, '0')
  return `${units / STROOPS_PER_UNIT}.${fraction.replace(/0{1,5}$/, '')}`
}

/** Price as the x402 packages expect it, for example `$0.005`. */
export function toX402Price(price: string | number): string {
  return `$${formatUsdcPrice(price)}`
}
