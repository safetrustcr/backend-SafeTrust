/** USDC on Stellar uses 7 decimal places; channel amounts are i128 base units. */
export const USDC_DECIMALS = 7

const DECIMAL = /^(0|[1-9]\d*)(?:\.(\d+))?$/

/**
 * Converts a human-readable decimal amount ("0.005") to base units (50000n).
 * Rejects negatives, exponents, and more fractional digits than the asset has,
 * so a price is never rounded silently.
 */
export function toBaseUnits(amount: string, decimals = USDC_DECIMALS): bigint {
  const match = DECIMAL.exec(amount.trim())
  if (!match) throw new Error(`Invalid amount '${amount}'`)
  const whole = match[1] ?? '0'
  const fraction = match[2] ?? ''
  if (fraction.length > decimals) {
    throw new Error(`Amount '${amount}' has more than ${decimals} decimal places`)
  }
  return BigInt(whole + fraction.padEnd(decimals, '0'))
}

/** Converts base units back to a human-readable decimal string. */
export function fromBaseUnits(units: bigint, decimals = USDC_DECIMALS): string {
  const negative = units < 0n
  const digits = (negative ? -units : units).toString().padStart(decimals + 1, '0')
  const whole = digits.slice(0, digits.length - decimals)
  let fraction = digits.slice(digits.length - decimals)
  let end = fraction.length
  while (end > 0 && fraction[end - 1] === '0') end -= 1
  fraction = fraction.slice(0, end)
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`
}
