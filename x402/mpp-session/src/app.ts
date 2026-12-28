import express, { type Express, type Request, type Response } from 'express'
import { rateLimit } from 'express-rate-limit'
import { StrKey } from '@stellar/stellar-sdk'
import { fromBaseUnits } from './amounts'
import type { SessionConfig } from './config'
import type { SessionGateway, SessionPaymentInfo } from './gateway'
import type { Logger } from './logger'
import { ChannelRejectedError, type ChannelRegistry, type ChannelRow } from './registry'
import { type AtomicStore, cumulativeKey, readCumulative } from './store/types'

function channelView(row: ChannelRow, extra: Record<string, unknown> = {}) {
  return {
    channel: row.channel_address,
    network: row.network,
    funder: row.funder_address,
    recipient: row.recipient_address,
    asset: row.token_address,
    status: row.status,
    refund_waiting_period: row.refund_waiting_period,
    initial_balance: fromBaseUnits(BigInt(row.initial_balance)),
    close_reason: row.close_reason,
    close_amount: row.close_amount === null ? null : fromBaseUnits(BigInt(row.close_amount)),
    close_tx_hash: row.close_tx_hash,
    closed_at: row.closed_at,
    registered_at: row.registered_at,
    ...extra,
  }
}

const REJECTION_STATUS: Record<ChannelRejectedError['code'], number> = {
  invalid_channel: 400,
  not_found: 404,
  wasm_not_allowed: 422,
  wrong_recipient: 422,
  wrong_asset: 422,
  refund_period_too_short: 422,
  closing: 409,
  already_withdrawn: 409,
  insufficient_balance: 422,
  already_closed: 409,
  chain_unavailable: 503,
}

export function createSessionApp(deps: {
  config: SessionConfig
  registry: ChannelRegistry
  gateway: SessionGateway
  store: AtomicStore
  logger: Logger
  trustProxy?: number | boolean
}): Express {
  const { config, registry, gateway, store, logger } = deps
  const app = express()
  app.disable('x-powered-by')
  if (deps.trustProxy !== undefined) app.set('trust proxy', deps.trustProxy)
  app.use(express.json({ limit: '4kb' }))

  // Registration reads the network several times per call: keep it cheap to refuse.
  const registrationLimit = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false })

  app.get('/mpp/session/health', (_req, res) => {
    res.json({ enabled: config.enabled, network: config.network, price: config.price, asset: config.currency })
  })

  app.post('/mpp/session/channels', registrationLimit, async (req: Request, res: Response) => {
    if (!config.enabled) {
      res.status(404).json({ error: 'disabled', message: 'MPP Session payments are not enabled' })
      return
    }
    const channel = typeof req.body?.channel === 'string' ? req.body.channel.trim() : ''
    try {
      const { row, created } = await registry.register(channel)
      logger.info('mpp_session.channel_registered', { channel: row.channel_address, funder: row.funder_address, created })
      res.status(created ? 201 : 200).json(channelView(row))
    } catch (error) {
      if (error instanceof ChannelRejectedError) {
        logger.warn('mpp_session.channel_rejected', { channel, code: error.code })
        res.status(REJECTION_STATUS[error.code]).json({ error: error.code, message: error.message })
        return
      }
      logger.error('mpp_session.registration_failed', { channel, error })
      res.status(500).json({ error: 'internal_error', message: 'Channel could not be registered' })
    }
  })

  app.get('/mpp/session/channels', async (req: Request, res: Response) => {
    const funder = typeof req.query.funder === 'string' ? req.query.funder : ''
    if (!StrKey.isValidEd25519PublicKey(funder)) {
      res.status(400).json({ error: 'invalid_funder', message: 'funder must be a Stellar account address (G...)' })
      return
    }
    const rows = await registry.listByFunder(funder)
    res.json({ channels: rows.map((row) => channelView(row)) })
  })

  app.get('/mpp/session/channels/:channel', async (req: Request, res: Response) => {
    const channel = String(req.params.channel ?? '')
    const row = StrKey.isValidContract(channel) ? await registry.get(channel) : null
    if (!row) {
      res.status(404).json({ error: 'not_found', message: 'Channel is not registered' })
      return
    }
    const record = readCumulative(await store.get(cumulativeKey(channel)))
    const totals = await registry.paymentTotals(channel)
    res.json(
      channelView(row, {
        cumulative_amount: fromBaseUnits(BigInt(record?.amount ?? '0')),
        last_payment_at: record?.acceptedAt ?? null,
        paid_requests: totals.count,
        paid_total: fromBaseUnits(totals.total),
      })
    )
  })

  /**
   * Paid testnet resource for exercising a session end to end. Real services
   * (#926, via the #927 MPP service) mount `gateway.payment()` the same way.
   */
  app.get(
    '/mpp/session/v1/ping',
    gateway.payment({ description: 'SafeTrust MPP Session test resource' }),
    (_req: Request, res: Response) => {
      const paid = res.locals.mppSession as SessionPaymentInfo
      res.json({
        ok: true,
        channel: paid.channel,
        paid: fromBaseUnits(paid.amount),
        cumulative: fromBaseUnits(paid.cumulativeAmount),
      })
    }
  )

  return app
}
