import { loadSessionConfig } from '../config'
import { fromBaseUnits, toBaseUnits } from '../amounts'
import { createLogger, redact, REDACTED } from '../logger'
import { closingKeypair, testConfig, WASM_HASH } from './helpers'

describe('amounts', () => {
  it('converts exactly, including sub-cent prices', () => {
    expect(toBaseUnits('0.005')).toBe(50_000n)
    expect(toBaseUnits('1')).toBe(10_000_000n)
    expect(toBaseUnits('0.0000001')).toBe(1n)
    expect(fromBaseUnits(50_000n)).toBe('0.005')
    expect(fromBaseUnits(10_000_000n)).toBe('1')
    expect(fromBaseUnits(0n)).toBe('0')
  })

  it('never rounds or accepts odd formats', () => {
    expect(() => toBaseUnits('0.00000001')).toThrow(/decimal places/)
    expect(() => toBaseUnits('-1')).toThrow()
    expect(() => toBaseUnits('1e3')).toThrow()
    expect(() => toBaseUnits('')).toThrow()
  })
})

describe('loadSessionConfig', () => {
  it('is disabled by default and needs nothing else', () => {
    const config = loadSessionConfig({})
    expect(config.enabled).toBe(false)
    expect(config.closingSecret).toBe('')
  })

  it('derives the recipient from the closing key', () => {
    const config = testConfig()
    expect(config.enabled).toBe(true)
    expect(config.network).toBe('stellar:testnet')
    expect(config.recipient).toBe(closingKeypair.publicKey())
    expect(config.allowedWasmHashes).toEqual([WASM_HASH])
    expect(config.nearEmptyThreshold).toBe(100_000n)
  })

  it('refuses to run on mainnet', () => {
    expect(() => testConfig({ STELLAR_NETWORK: 'mainnet' })).toThrow(/testnet only/)
    expect(() => testConfig({ STELLAR_NETWORK: 'pubnet' })).toThrow(/testnet only/)
  })

  it('requires a valid closing key without echoing it', () => {
    const secret = closingKeypair.secret();
    const last = secret.slice(-1);
    const bad = `${secret.slice(0, -1)}${last === 'A' ? 'B' : 'A'}`
    let message = ''
    try {
      testConfig({ MPP_SESSION_CLOSE_SECRET: bad })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toMatch(/MPP_SESSION_CLOSE_SECRET/)
    expect(message).not.toContain(bad)
  })

  it('requires the reviewed contract hash and a strong challenge secret', () => {
    expect(() => testConfig({ MPP_SESSION_CHANNEL_WASM_HASHES: '' })).toThrow(/WASM/)
    expect(() => testConfig({ MPP_SESSION_CHANNEL_WASM_HASHES: 'abc' })).toThrow(/Invalid WASM hash/)
    expect(() => testConfig({ MPP_SECRET_KEY: 'short' })).toThrow(/MPP_SECRET_KEY/)
  })
})

describe('logger', () => {
  it('redacts secret seeds anywhere and secret-named fields', () => {
    const seed = closingKeypair.secret()
    const lines: string[] = []
    const logger = createLogger({ write: (line) => lines.push(line) })
    logger.error('close failed', {
      error: new Error(`bad key ${seed}`),
      nested: { closingSecret: 'anything', list: [seed] },
      amount: 5n,
    })
    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toContain(seed)
    expect(lines[0]).toContain(REDACTED)
    expect(JSON.parse(lines[0] ?? '{}').amount).toBe('5')
  })

  it('handles cycles', () => {
    const value: Record<string, unknown> = {}
    value.self = value
    expect(redact(value)).toEqual({ self: '[Circular]' })
  })
})
