import { Keypair } from '@stellar/stellar-sdk'
import { USDC_SAC_TESTNET } from '@stellar/mpp'
import { Mppx, stellar, Store } from '@stellar/mpp/charge/server'
import { createApp, type ChargeRequest } from './app.js'
import { loadConfig } from './config.js'

const config = loadConfig()

const charge: ChargeRequest | undefined = (() => {
  if (!config.enabled) return undefined

  const { mppSecretKey, internalSecret, platformWallet, feePayerSecret } = config
  if (!mppSecretKey || !internalSecret || !platformWallet) {
    throw new Error('MPP enabled configuration is incomplete')
  }

  const mppx = Mppx.create({
    secretKey: mppSecretKey,
    methods: [
      stellar.charge({
        recipient: platformWallet,
        currency: USDC_SAC_TESTNET,
        network: 'stellar:testnet',
        store: Store.memory(),
        ...(feePayerSecret
          ? { feePayer: { envelopeSigner: Keypair.fromSecret(feePayerSecret) } }
          : {}),
      }),
    ],
  })

  return (request) =>
    mppx.charge({ amount: '0.005', description: 'SafeTrust apartment data access' })(request)
})()

const app = createApp({ config, charge })

app.listen(config.port, () => {
  console.log(`[mpp] Listening on port ${config.port}; enabled=${config.enabled}`)
})
