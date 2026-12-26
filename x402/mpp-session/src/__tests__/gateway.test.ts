import request from 'supertest'
import { Challenge, Credential } from 'mppx'
import { createSessionApp } from '../app'
import { CHANNEL_HEADER, createDefaultIntentFactory, createSessionGateway, type ChannelIntentFactory } from '../gateway'
import { withCommitmentCapture } from '../store/commitment-capture'
import { type AtomicStore, cumulativeKey, readCumulative } from '../store/types'
import { CHANNEL, channelRow, memoryLogger, memoryRegistry, memoryStore, testConfig } from './helpers'

const config = testConfig()
const SIG = 'ef'.repeat(64)

function credentialFor(channel: string, payload: Record<string, unknown>, id = `challenge-${Math.random()}`): string {
  const challenge = Challenge.from({
    id,
    realm: config.realm,
    method: 'stellar',
    intent: 'channel',
    request: { amount: '50000', channel },
  })
  return Credential.serialize(Credential.from({ challenge, payload }))
}

/**
 * Stands in for `stellar.channel` on the voucher path (which needs Soroban RPC
 * to check signatures): it performs the library's atomic cumulative write.
 */
function libraryLikeFactory(store: AtomicStore, options: { skipWrite?: boolean } = {}): ChannelIntentFactory {
  return (row) => () => async (req) => {
    const header = req.headers.get('authorization')
    if (!header) {
      return {
        status: 402 as const,
        challenge: new Response('{}', { status: 402, headers: { 'www-authenticate': `Payment channel="${row.channel_address}"` } }),
      }
    }
    const credential = Credential.deserialize<{ amount: string }>(header)
    const commitment = BigInt(credential.payload.amount)
    const ok = options.skipWrite
      ? true
      : await store.update(cumulativeKey(row.channel_address), (current) => {
          const previous = BigInt(readCumulative(current)?.amount ?? '0')
          if (commitment < previous + 50_000n) return { op: 'noop' as const, result: false }
          return { op: 'set' as const, value: { amount: commitment.toString() }, result: true }
        })
    if (!ok) return { status: 402 as const, challenge: new Response('{"detail":"stale"}', { status: 402 }) }
    return {
      status: 200 as const,
      withReceipt: (response?: Response) => {
        const out = new Response(null, { status: 200, headers: response?.headers })
        out.headers.set('payment-receipt', 'receipt')
        return out
      },
    }
  }
}

function setup(options: { rows?: ReturnType<typeof channelRow>[]; skipWrite?: boolean; enabled?: boolean } = {}) {
  const cfg = options.enabled === false ? { ...config, enabled: false } : config
  const store = withCommitmentCapture(memoryStore())
  const registry = memoryRegistry(options.rows ?? [channelRow(config)])
  const logger = memoryLogger()
  const gateway = createSessionGateway({
    config: cfg,
    registry,
    logger,
    intentFactory: libraryLikeFactory(store, options),
  })
  const app = createSessionApp({ config: cfg, registry, gateway, store, logger })
  return { app, store, registry, logger }
}

describe('session payment middleware', () => {
  it('asks for a channel when none is named', async () => {
    const { app } = setup()
    const res = await request(app).get('/mpp/session/v1/ping')
    expect(res.status).toBe(402)
    expect(res.body.title).toBe('channel_required')
  })

  it('refuses unregistered and closed channels', async () => {
    const { app } = setup({ rows: [channelRow(config, { status: 'closed', closed_at: new Date() })] })
    expect((await request(app).get('/mpp/session/v1/ping').set(CHANNEL_HEADER, 'CUNKNOWN')).body.title).toBe(
      'channel_not_registered'
    )
    const closed = await request(app).get('/mpp/session/v1/ping').set(CHANNEL_HEADER, CHANNEL)
    expect(closed.status).toBe(409)
  })

  it('serves a paid request and records what it added', async () => {
    const { app, store, registry } = setup()
    const res = await request(app)
      .get('/mpp/session/v1/ping')
      .set('Authorization', credentialFor(CHANNEL, { action: 'voucher', amount: '50000', signature: SIG }, 'c1'))
    expect(res.status).toBe(200)
    expect(res.headers['payment-receipt']).toBe('receipt')
    expect(res.body).toMatchObject({ ok: true, paid: '0.005', cumulative: '0.005' })
    expect(registry.payments).toEqual([{ channel: CHANNEL, challengeId: 'c1', amount: 50_000n, cumulativeAmount: 50_000n }])
    expect(readCumulative(await store.get(cumulativeKey(CHANNEL)))).toMatchObject({ amount: '50000', signature: SIG })
  })

  it('rejects lower and repeated commitments', async () => {
    const { app, registry } = setup()
    const pay = (amount: string) =>
      request(app)
        .get('/mpp/session/v1/ping')
        .set('Authorization', credentialFor(CHANNEL, { action: 'voucher', amount, signature: SIG }))
    expect((await pay('100000')).status).toBe(200)
    expect((await pay('100000')).status).toBe(402)
    expect((await pay('60000')).status).toBe(402)
    expect(registry.payments).toHaveLength(1)
  })

  it('never lets a request close the channel', async () => {
    const { app } = setup()
    const res = await request(app)
      .get('/mpp/session/v1/ping')
      .set('Authorization', credentialFor(CHANNEL, { action: 'close', amount: '50000', signature: SIG }))
    expect(res.status).toBe(400)
    expect(res.body.title).toBe('action_not_allowed')
  })

  it('rejects malformed credentials', async () => {
    const { app } = setup()
    expect((await request(app).get('/mpp/session/v1/ping').set('Authorization', 'Payment !!!')).status).toBe(400)
    const noSignature = await request(app)
      .get('/mpp/session/v1/ping')
      .set('Authorization', credentialFor(CHANNEL, { action: 'voucher', amount: '50000' }))
    expect(noSignature.status).toBe(400)
  })

  it('does not serve when the voucher was not captured with its signature', async () => {
    const { app, logger } = setup({ skipWrite: true })
    const res = await request(app)
      .get('/mpp/session/v1/ping')
      .set('Authorization', credentialFor(CHANNEL, { action: 'voucher', amount: '50000', signature: SIG }))
    expect(res.status).toBe(500)
    expect(logger.lines.some((line) => line.message === 'mpp_session.voucher_not_captured')).toBe(true)
  })

  it('is off unless enabled', async () => {
    const { app } = setup({ enabled: false })
    expect((await request(app).get('/mpp/session/v1/ping').set(CHANNEL_HEADER, CHANNEL)).status).toBe(404)
    expect((await request(app).post('/mpp/session/channels').send({ channel: CHANNEL })).status).toBe(404)
  })

  it('reports a channel status with its cumulative amount and payment total', async () => {
    const { app } = setup()
    await request(app)
      .get('/mpp/session/v1/ping')
      .set('Authorization', credentialFor(CHANNEL, { action: 'voucher', amount: '50000', signature: SIG }))
    const res = await request(app).get(`/mpp/session/channels/${CHANNEL}`)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ status: 'open', cumulative_amount: '0.005', paid_requests: 1, paid_total: '0.005' })
    expect(JSON.stringify(res.body)).not.toContain(SIG)
  })
})

describe('real stellar.channel challenge', () => {
  it('issues an MPP challenge for the selected channel with its current cumulative', async () => {
    const store = withCommitmentCapture(memoryStore())
    const registry = memoryRegistry([channelRow(config)])
    const logger = memoryLogger()
    const gateway = createSessionGateway({
      config,
      registry,
      logger,
      intentFactory: createDefaultIntentFactory({ config, store, logger }),
    })
    const app = createSessionApp({ config, registry, gateway, store, logger })

    const res = await request(app).get('/mpp/session/v1/ping').set(CHANNEL_HEADER, CHANNEL)
    expect(res.status).toBe(402)
    const header = res.headers['www-authenticate'] as string
    expect(header).toMatch(/^Payment /)
    const challenge = Challenge.deserialize(header)
    expect(challenge).toMatchObject({ method: 'stellar', intent: 'channel', realm: config.realm })
    expect(challenge.request).toMatchObject({
      channel: CHANNEL,
      amount: '50000',
      methodDetails: { network: 'stellar:testnet', cumulativeAmount: '0' },
    })
    // The challenge id is HMAC-bound to its contents with MPP_SECRET_KEY.
    expect(Challenge.verify(challenge, { secretKey: config.challengeSecret })).toBe(true)
  })
})
