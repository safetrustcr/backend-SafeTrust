import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { Mppx } from 'mppx/server'
import { Credential } from 'mppx'
import { stellar } from '@stellar/mpp/channel/server'
import type { SessionConfig } from './config'
import { type Logger, toMppLogger } from './logger'
import type { ChannelRegistry, ChannelRow } from './registry'
import { runWithVoucher, type VoucherContext } from './store/commitment-capture'
import { paymentOutboxPrefix, type AtomicStore } from './store/types'

/** Header an agent uses to say which of its registered channels pays for a request. */
export const CHANNEL_HEADER = 'x-mpp-channel'

type IntentResult =
  | { status: 402; challenge: globalThis.Response }
  | { status: 200; withReceipt: (response?: globalThis.Response) => globalThis.Response }

/** `(options) => (request) => result`, as `Mppx.create(...)['stellar/channel']` returns. */
export type ChannelIntent = (options: {
  amount: string
  description?: string
}) => (request: globalThis.Request) => Promise<IntentResult>

/** Builds the paid-request handler for one channel. Replaceable in tests. */
export type ChannelIntentFactory = (row: ChannelRow) => ChannelIntent

export interface SessionPaymentInfo {
  channel: string
  /** Amount this request added to the channel, base units. */
  amount: bigint
  /** Highest cumulative commitment after this request, base units. */
  cumulativeAmount: bigint
}

interface ParsedCredential {
  challenge: { id: string; method?: string; intent?: string; request?: Record<string, unknown> }
  payload?: { action?: unknown; amount?: unknown; signature?: unknown }
}

function problem(res: Response, status: number, code: string, detail: string): void {
  res.status(status).type('application/problem+json').json({ type: `https://safetrust.dev/problems/mpp-session/${code}`, title: code, status, detail })
}

async function sendWebResponse(res: Response, response: globalThis.Response): Promise<void> {
  res.status(response.status)
  response.headers.forEach((value, key) => res.setHeader(key, value))
  res.send(Buffer.from(await response.arrayBuffer()))
}

function toWebRequest(req: Request): globalThis.Request {
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) value.forEach((item) => headers.append(key, item))
    else if (value !== undefined) headers.set(key, value)
  }
  return new globalThis.Request(`${req.protocol}://${req.get('host') ?? 'localhost'}${req.originalUrl}`, {
    method: req.method,
    headers,
  })
}

/**
 * Default factory: one `stellar.channel` method per registered channel.
 *
 * The library binds a method to one fixed channel, so the gateway keeps one
 * instance per channel. Every instance shares the same atomic store, which is
 * what serialises concurrent vouchers across processes. Values the library
 * verifies against (commitment key, recipient, asset) come from the registry,
 * which read them from the network at registration, never from the request.
 */
export function createDefaultIntentFactory(deps: {
  config: SessionConfig
  store: AtomicStore
  logger: Logger
}): ChannelIntentFactory {
  const { config, store, logger } = deps
  return (row) => {
    const mppx = Mppx.create({
      secretKey: config.challengeSecret,
      realm: config.realm,
      methods: [
        stellar.channel({
          channel: row.channel_address,
          commitmentKey: row.commitment_key,
          store,
          network: config.network,
          rpcUrl: config.rpcUrl,
          recipient: config.recipient,
          currency: config.currency,
          checkOnChainState: true,
          // No feePayer: a request can never trigger an on-chain close. Closing
          // is done only by the close job, which holds the closing key.
          logger: toMppLogger(logger),
        }),
      ],
    })
    return (mppx as unknown as Record<string, ChannelIntent>)['stellar/channel'] as ChannelIntent
  }
}

export interface SessionGateway {
  /** Express middleware that requires an MPP Session voucher for `price`. */
  payment(options: { description: string; price?: string }): RequestHandler
}

export function createSessionGateway(deps: {
  config: SessionConfig
  registry: ChannelRegistry
  logger: Logger
  intentFactory: ChannelIntentFactory
  store?: AtomicStore
}): SessionGateway {
  const { config, registry, logger, intentFactory, store } = deps
  const intents = new Map<string, ChannelIntent>()

  const intentFor = (row: ChannelRow): ChannelIntent => {
    let intent = intents.get(row.channel_address)
    if (!intent) {
      intent = intentFactory(row)
      intents.set(row.channel_address, intent)
    }
    return intent
  }

  return {
    payment({ description, price }) {
      const amount = price ?? config.price
      return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
          if (!config.enabled) {
            problem(res, 404, 'disabled', 'MPP Session payments are not enabled')
            return
          }

          let credential: ParsedCredential | null = null
          const authorization = req.get('authorization')
          if (authorization && /^Payment\s/i.test(authorization)) {
            try {
              credential = Credential.deserialize(authorization) as unknown as ParsedCredential
            } catch {
              problem(res, 400, 'malformed_credential', 'Authorization header is not a valid MPP credential')
              return
            }
          }

          // The credential's challenge is HMAC-bound by MPP_SECRET_KEY, so the
          // channel it names is the one we issued it for. Without a credential
          // the header only selects which registered channel to challenge for.
          const requested = credential?.challenge.request?.channel ?? req.get(CHANNEL_HEADER)
          if (typeof requested !== 'string' || requested.length === 0) {
            problem(
              res,
              402,
              'channel_required',
              `Register a one-way channel at POST /mpp/session/channels, then send its address in the ${CHANNEL_HEADER} header`
            )
            return
          }

          const row = await registry.get(requested)
          if (!row) {
            problem(res, 402, 'channel_not_registered', 'Channel is not registered with SafeTrust')
            return
          }
          if (row.status !== 'open') {
            problem(res, 409, 'channel_closed', 'Channel is closing or closed; open and register a new channel')
            return
          }

          let voucher: VoucherContext | null = null
          if (credential) {
            const { payload } = credential
            if (payload?.action !== undefined && payload.action !== 'voucher') {
              problem(res, 400, 'action_not_allowed', 'Only voucher credentials are accepted; SafeTrust closes channels itself')
              return
            }
            if (typeof payload?.amount !== 'string' || typeof payload.signature !== 'string') {
              problem(res, 400, 'malformed_credential', 'Voucher must carry an amount and a signature')
              return
            }
            voucher = { channel: row.channel_address, amount: payload.amount, signature: payload.signature }
          }

          const handle = intentFor(row)({ amount, description })
          const request = toWebRequest(req)
          const result = voucher ? await runWithVoucher(voucher, () => handle(request)) : await handle(request)

          if (result.status === 402) {
            await sendWebResponse(res, result.challenge)
            return
          }

          const receipt = result.withReceipt(new globalThis.Response(null, { status: 200 }))
          receipt.headers.forEach((value, key) => res.setHeader(key, value))

          const accepted = voucher?.accepted
          if (!credential || !accepted) {
            // The library accepted the voucher but the capturing store did not
            // record it: refuse to serve rather than serve unpaid.
            logger.error('mpp_session.voucher_not_captured', { channel: row.channel_address })
            problem(res, 500, 'internal_error', 'Payment could not be recorded')
            return
          }
          const info: SessionPaymentInfo = {
            channel: row.channel_address,
            amount: BigInt(accepted.amount) - BigInt(accepted.previousAmount),
            cumulativeAmount: BigInt(accepted.amount),
          }
          res.locals.mppSession = info
          for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
              await registry.recordPayment({
                channel: info.channel,
                challengeId: credential.challenge.id,
                amount: info.amount,
                cumulativeAmount: info.cumulativeAmount,
                resource: `${req.method} ${req.baseUrl}${req.path}`,
              })
              break
            } catch (error) {
              if (attempt === 2) {
                // The commitment and its signature are already stored atomically,
                // so the money is safe; keep the audit row in the outbox,
                // which paymentTotals replays.
                logger.error('mpp_session.payment_record_failed', { channel: info.channel, error })
                if (store) {
                  try {
                    await store.put(`${paymentOutboxPrefix(info.channel)}${credential.challenge.id}`, {
                      channel: info.channel,
                      challengeId: credential.challenge.id,
                      amount: info.amount.toString(),
                      cumulativeAmount: info.cumulativeAmount.toString(),
                      resource: `${req.method} ${req.baseUrl}${req.path}`,
                      createdAt: new Date().toISOString(),
                    })
                  } catch (outboxError) {
                    logger.error('mpp_session.payment_outbox_failed', { channel: info.channel, error: outboxError })
                  }
                }
              }
            }
          }
          logger.info('mpp_session.voucher_accepted', {
            channel: info.channel,
            amount: info.amount,
            cumulativeAmount: info.cumulativeAmount,
          })
          next()
        } catch (error) {
          logger.error('mpp_session.payment_error', { error })
          if (!res.headersSent) problem(res, 500, 'internal_error', 'Payment could not be processed')
        }
      }
    },
  }
}
