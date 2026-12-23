import { describe, expect, it } from 'vitest'
import { loadConfig } from './config.js'

const validEnv = {
  MPP_ENABLED: 'true',
  MPP_SECRET_KEY: 'mpp-secret-key-with-at-least-thirty-two-chars',
  MPP_INTERNAL_SECRET: 'internal-secret-with-at-least-thirty-two-chars',
  SAFETRUST_PLATFORM_WALLET: 'GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57',
}

describe('MPP configuration', () => {
  it('requires real secrets and a valid recipient when enabled', () => {
    expect(loadConfig(validEnv).enabled).toBe(true)
    expect(() => loadConfig({ ...validEnv, MPP_SECRET_KEY: 'your-placeholder-secret-value-123456' }))
      .toThrow('MPP_SECRET_KEY')
    expect(() => loadConfig({ ...validEnv, SAFETRUST_PLATFORM_WALLET: 'placeholder' }))
      .toThrow('SAFETRUST_PLATFORM_WALLET')
  })

  it('refuses mainnet while replay protection is in memory', () => {
    expect(() => loadConfig({ ...validEnv, STELLAR_NETWORK: 'mainnet' }))
      .toThrow('in-memory store')
  })
})
