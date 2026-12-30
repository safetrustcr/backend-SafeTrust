import { readFileSync } from 'fs'
import { join } from 'path'
import { defaultDeposit, isValidDeposit, MAX_DEPOSIT_USDC, MIN_DEPOSIT_USDC } from '../deposit'

describe('deposit rules', () => {
  it.each([10, 5000, '10', '5000.00', 45.5, '250.75'])('accepts %p', (value) => {
    expect(isValidDeposit(value)).toBe(true)
  })

  it.each([9.99, 5000.01, 0, -20, '', ' 20', '1e3', '20.123', NaN, Infinity, null, undefined, true, [50]])(
    'rejects %p',
    (value) => {
      expect(isValidDeposit(value)).toBe(false)
    }
  )

  it.each([
    [40, 80],
    [33.33, 66.66],
    [3, MIN_DEPOSIT_USDC],
    [4000, MAX_DEPOSIT_USDC],
  ])('defaults a %p nightly price to a %p deposit', (price, deposit) => {
    expect(defaultDeposit(price)).toBe(deposit)
    expect(isValidDeposit(defaultDeposit(price))).toBe(true)
  })

  it('uses the same limits as the database trigger', () => {
    const sql = readFileSync(join(
      __dirname,
      '../../../../migrations/safetrust/1797000000006_enforce_apartment_deposit_limits/up.sql'
    ), 'utf8')
    expect(sql).toContain(`NOT BETWEEN ${MIN_DEPOSIT_USDC} AND ${MAX_DEPOSIT_USDC} `)
  })
})
