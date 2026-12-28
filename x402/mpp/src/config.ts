import { Keypair, StrKey } from '@stellar/stellar-sdk'

export interface MppConfig {
  enabled: boolean
  mppSecretKey?: string
  internalSecret?: string
  feePayerSecret?: string
  platformWallet?: string
  webhookUrl: string
  stellarNetwork: string
  port: number
}

function requiredSecret(name: string, env: NodeJS.ProcessEnv): string {
  const value = env[name]?.trim()
  if (
    !value ||
    value.length < 32 ||
    /placeholder|your[-_ ]|replace|change[-_ ]?me|example|<|>/i.test(value)
  ) {
    throw new Error(`${name} must be set to a non-placeholder value of at least 32 characters`)
  }
  return value
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): MppConfig {
  const enabledValue = env.MPP_ENABLED ?? 'false'
  if (enabledValue !== 'true' && enabledValue !== 'false') {
    throw new Error('MPP_ENABLED must be either true or false')
  }

  const enabled = enabledValue === 'true'
  const webhookUrl = env.WEBHOOK_URL ?? 'http://localhost:3000'
  let parsedWebhookUrl: URL
  try {
    parsedWebhookUrl = new URL(webhookUrl)
  } catch {
    throw new Error('WEBHOOK_URL must be a valid absolute URL')
  }
  if (parsedWebhookUrl.protocol !== 'http:' && parsedWebhookUrl.protocol !== 'https:') {
    throw new Error('WEBHOOK_URL must use HTTP or HTTPS')
  }

  const port = Number(env.PORT ?? '3001')
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535')
  }

  const stellarNetwork = env.STELLAR_NETWORK ?? 'testnet'
  if (enabled && stellarNetwork === 'mainnet') {
    throw new Error('MPP mainnet is disabled while replay protection uses an in-memory store')
  }
  if (enabled && stellarNetwork !== 'testnet') {
    throw new Error('MPP currently supports only STELLAR_NETWORK=testnet')
  }

  const config: MppConfig = {
    enabled,
    webhookUrl: parsedWebhookUrl.toString().replace(/\/$/, ''),
    stellarNetwork,
    port,
  }

  if (!enabled) return config

  config.mppSecretKey = requiredSecret('MPP_SECRET_KEY', env)
  config.internalSecret = requiredSecret('MPP_INTERNAL_SECRET', env)

  const platformWallet = env.SAFETRUST_PLATFORM_WALLET?.trim()
  if (
    !platformWallet ||
    /placeholder|your[-_ ]|replace|change[-_ ]?me|example|<|>/i.test(platformWallet) ||
    !StrKey.isValidEd25519PublicKey(platformWallet)
  ) {
    throw new Error('SAFETRUST_PLATFORM_WALLET must be a valid non-placeholder Stellar public key')
  }
  config.platformWallet = platformWallet

  const feePayerSecret = env.MPP_FEE_PAYER_SECRET?.trim()
  if (feePayerSecret) {
    try {
      Keypair.fromSecret(feePayerSecret)
    } catch {
      throw new Error('MPP_FEE_PAYER_SECRET must be a valid Stellar secret key')
    }
    config.feePayerSecret = feePayerSecret
  }

  return config
}
