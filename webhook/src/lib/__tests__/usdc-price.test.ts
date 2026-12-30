import { ExactStellarScheme } from '@x402/stellar/exact/server'
import { formatUsdcPrice, toX402Price, usdcPriceToBaseUnits } from '../usdc-price'

describe('USDC price helper', () => {
  const prices: Array<[string | number, string, string]> = [
    ['0.001', '$0.001', '10000'],
    ['0.005', '$0.005', '50000'],
    ['0.01', '$0.01', '100000'],
    ['0.10', '$0.10', '1000000'],
    ['0.0000001', '$0.0000001', '1'],
    [0.001, '$0.001', '10000'],
    [0.005, '$0.005', '50000'],
    [0.01, '$0.01', '100000'],
    [0.1, '$0.10', '1000000'],
    [0.0000001, '$0.0000001', '1'],
    ['1', '$1.00', '10000000'],
    ['100', '$100.00', '1000000000'],
    ['1.2345678', '$1.2345678', '12345678'],
    ['0.1000001', '$0.1000001', '1000001'],
  ]

  it.each(prices)('formats %p as %s (%s base units)', async (price, formatted, units) => {
    expect(toX402Price(price)).toBe(formatted)
    expect(usdcPriceToBaseUnits(price)).toBe(units)
    // The x402 scheme must charge exactly the same amount.
    const parsed = await new ExactStellarScheme().parsePrice(formatted, 'stellar:testnet')
    expect(parsed.amount).toBe(units)
  })

  it.each([0, '0', '0.00', -0.01, '-0.01', '0.00000001', 0.00000001, NaN, Infinity, '', 'abc', '$0.01'])(
    'rejects %p',
    (price) => {
      expect(() => formatUsdcPrice(price)).toThrow(RangeError)
    }
  )
})
