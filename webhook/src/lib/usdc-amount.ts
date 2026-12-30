/**
 * True for a positive amount with at most two decimals, the precision of the
 * DECIMAL(10,2) price columns. Anything finer would be rounded when stored.
 */
export function isPositiveCentAmount(value: unknown): value is number | string {
  if (typeof value !== 'number' && typeof value !== 'string') return false
  return /^\d+(?:\.\d{1,2})?$/.test(String(value)) && Number(value) > 0
}
