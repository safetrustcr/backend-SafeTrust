/**
 * End-to-end MPP Session run on Stellar testnet (#929 acceptance).
 *
 *   MPP_SESSION_TEST_DATABASE_URL=postgres://... \
 *   CHANNEL_WASM=/path/to/channel.wasm \
 *   npm run testnet:e2e
 *
 * What it does, with throwaway keys funded by Friendbot:
 *  1. Issues a test token and deploys its Stellar Asset Contract. (Circle's
 *     testnet USDC needs a web faucet; set MPP_SESSION_CURRENCY in production.)
 *  2. Uploads the reviewed one-way-channel WASM, then the agent deploys and
 *     funds its channel: the ONE funding transaction.
 *  3. Starts the session service, registers the channel, and makes paid
 *     requests with the official @stellar/mpp channel client.
 *  4. Attacks it: replayed, lower, badly signed and over-balance commitments,
 *     and parallel requests spending the same amount.
 *  5. Restarts the service mid-run, then closes the channel: the ONE closing
 *     transaction. Checks that the amount received on-chain equals the sum of
 *     the paid requests and that the remainder went back to the agent.
 */
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import {
  Address,
  Asset,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
  Contract,
  Account,
  hash,
} from '@stellar/stellar-sdk'
import { Pool } from 'pg'
import { Challenge, Credential } from 'mppx'
import { Mppx as MppxClient } from 'mppx/client'
import { stellar as stellarClient } from '@stellar/mpp/channel/client'
import { createSessionApp } from '../src/app'
import { fromBaseUnits } from '../src/amounts'
import { CHANNEL_HEADER } from '../src/gateway'
import { createLogger } from '../src/logger'
import { createSessionRuntime, type SessionRuntime } from '../src/runtime'

const RPC_URL = process.env.MPP_SESSION_RPC_URL || 'https://soroban-testnet.stellar.org'
const PASSPHRASE = Networks.TESTNET
/** The contract binds commitments to the network id: sha256 of the network passphrase (public, not a password). */
const NETWORK_ID = hash(Buffer.from(PASSPHRASE))
const server = new rpc.Server(RPC_URL)
const DEPOSIT = 10_000_000n // 1 token
const PRICE = '0.005'
const PRICE_UNITS = 50_000n
const PAID_REQUESTS = Number(process.env.E2E_PAID_REQUESTS ?? 10)
const REFUND_WAITING_PERIOD = 200

const explorer = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`
const log = (step: string, detail: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ step, ...detail }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)))

/**
 * Errors this script raises itself. The message is printed where it is raised,
 * from values the script built; the final handler never logs a caught error,
 * because errors from pg or the SDK can carry the database URL.
 */
class E2EError extends Error {
  constructor(message: string) {
    super(message)
    console.error(message)
  }
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new E2EError(`CHECK FAILED: ${message}`)
}

async function friendbot(account: string): Promise<void> {
  const res = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(account)}`)
  if (!res.ok && res.status !== 400) throw new E2EError(`Friendbot failed for ${account}: ${res.status}`)
}

async function submit(
  source: Keypair,
  ops: xdr.Operation[],
  options: { soroban?: boolean; extraSigners?: Keypair[] } = {}
): Promise<{ hash: string; returnValue?: xdr.ScVal }> {
  const account = await server.getAccount(source.publicKey())
  let tx = ops
    .reduce((builder, op) => builder.addOperation(op), new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE }))
    .setTimeout(120)
    .build()
  if (options.soroban) tx = await server.prepareTransaction(tx)
  tx.sign(source, ...(options.extraSigners ?? []))
  const sent = await server.sendTransaction(tx)
  if (sent.status !== 'PENDING') throw new E2EError(`Submit failed: ${sent.status} ${JSON.stringify(sent.errorResult ?? '')}`)
  const result = await server.pollTransaction(sent.hash, { attempts: 30, sleepStrategy: () => 1500 })
  if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new E2EError(`Transaction ${sent.hash} ended ${result.status}`)
  return { hash: sent.hash, ...(result.returnValue ? { returnValue: result.returnValue } : {}) }
}

async function tokenBalance(token: string, holder: string): Promise<bigint> {
  const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), '0'), { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(token).call('balance', new Address(holder).toScVal()))
    .setTimeout(30)
    .build()
  const sim = await server.simulateTransaction(tx)
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new E2EError('balance simulation failed')
  return BigInt(scValToNative(sim.result.retval))
}

/** Signs a commitment exactly as the contract verifies it (see its Commitment struct). */
function signCommitment(signer: Keypair, channel: string, amount: bigint): string {
  const commitment = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('amount'), val: nativeToScVal(amount, { type: 'i128' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('channel'), val: new Address(channel).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('domain'), val: xdr.ScVal.scvSymbol('chancmmt') }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('network'),
      val: xdr.ScVal.scvBytes(NETWORK_ID),
    }),
  ])
  return signer.sign(commitment.toXDR()).toString('hex')
}

async function startService(env: Record<string, string>): Promise<{ runtime: SessionRuntime; server: Server; url: string }> {
  const runtime = createSessionRuntime({ env, logger: createLogger({ level: 'warn' }) })
  const app = createSessionApp(runtime)
  const http = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  return { runtime, server: http, url: `http://127.0.0.1:${(http.address() as AddressInfo).port}` }
}

async function stopService(service: { runtime: SessionRuntime; server: Server }): Promise<void> {
  await new Promise<void>((resolve) => service.server.close(() => resolve()))
  await service.runtime.pool.end()
}

async function main(): Promise<void> {
  const databaseUrl = process.env.MPP_SESSION_TEST_DATABASE_URL
  const wasmPath = process.env.CHANNEL_WASM
  check(databaseUrl, 'set MPP_SESSION_TEST_DATABASE_URL to a disposable database')
  check(wasmPath, 'set CHANNEL_WASM to the built one-way-channel wasm')
  const wasm = readFileSync(wasmPath)
  const wasmHash = createHash('sha256').update(wasm).digest('hex')

  // Schema (idempotent).
  const admin = new Pool({ connectionString: databaseUrl })
  await admin.query('CREATE SCHEMA IF NOT EXISTS safetrust')
  await admin.query(
    readFileSync(join(__dirname, '../../../migrations/safetrust/1796700000000_mpp_session_channels/up.sql'), 'utf8')
  )
  await admin.end()

  // 1. Accounts and token.
  const issuer = Keypair.random()
  const agent = Keypair.random()
  const commitmentKey = Keypair.random()
  const closing = Keypair.random()
  await Promise.all([friendbot(issuer.publicKey()), friendbot(agent.publicKey()), friendbot(closing.publicKey())])
  const asset = new Asset('USDC', issuer.publicKey())
  const token = asset.contractId(PASSPHRASE)
  await submit(agent, [Operation.changeTrust({ asset })])
  await submit(closing, [Operation.changeTrust({ asset })])
  await submit(issuer, [Operation.payment({ destination: agent.publicKey(), asset, amount: '10' })])
  await submit(issuer, [Operation.createStellarAssetContract({ asset })], { soroban: true })
  log('setup', { token, agent: agent.publicKey(), recipient: closing.publicKey(), wasmHash })

  // 2. Upload the reviewed WASM, then the agent opens and funds its channel.
  await submit(agent, [Operation.uploadContractWasm({ wasm })], { soroban: true })
  const agentBefore = await tokenBalance(token, agent.publicKey())
  const funding = await submit(
    agent,
    [
      Operation.createCustomContract({
        address: new Address(agent.publicKey()),
        wasmHash: Buffer.from(wasmHash, 'hex'),
        salt: Keypair.random().rawPublicKey(),
        constructorArgs: [
          new Address(token).toScVal(),
          new Address(agent.publicKey()).toScVal(),
          xdr.ScVal.scvBytes(commitmentKey.rawPublicKey()),
          new Address(closing.publicKey()).toScVal(),
          nativeToScVal(DEPOSIT, { type: 'i128' }),
          nativeToScVal(REFUND_WAITING_PERIOD, { type: 'u32' }),
        ],
      }),
    ],
    { soroban: true }
  )
  const channel = Address.fromScVal(funding.returnValue as xdr.ScVal).toString()
  log('funding_tx', { channel, hash: funding.hash, link: explorer(funding.hash), deposit: fromBaseUnits(DEPOSIT) })

  const env: Record<string, string> = {
    MPP_SESSION_ENABLED: 'true',
    STELLAR_NETWORK: 'testnet',
    MPP_SESSION_DATABASE_URL: databaseUrl,
    MPP_SESSION_RPC_URL: RPC_URL,
    MPP_SESSION_CLOSE_SECRET: closing.secret(),
    MPP_SECRET_KEY: randomBytes(32).toString('hex'),
    MPP_SESSION_CURRENCY: token,
    MPP_SESSION_CHANNEL_WASM_HASHES: wasmHash,
    MPP_SESSION_MIN_REFUND_WAITING_PERIOD: '100',
    MPP_SESSION_PRICE: PRICE,
  }

  // 3. Start, register, pay.
  let service = await startService(env)
  const registration = await fetch(`${service.url}/mpp/session/channels`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ channel }),
  })
  const registrationBody = await registration.text()
  check(registration.status === 201, `registration returned ${registration.status}: ${registrationBody}`)
  let registrationJson: any = null
  try {
    registrationJson = JSON.parse(registrationBody)
  } catch {
    registrationJson = registrationBody
  }
  log('registered', registrationJson)

  const client = MppxClient.create({
    polyfill: false,
    methods: [
      stellarClient.channel({
        commitmentKey,
        allowedChannels: [channel],
        network: 'stellar:testnet',
        rpcUrl: RPC_URL,
      }),
    ],
  })
  const paid = async (base: string) => {
    const res = await client.fetch(`${base}/mpp/session/v1/ping`, { headers: { [CHANNEL_HEADER]: channel } })
    return { status: res.status, body: await res.json().catch(() => null), receipt: res.headers.get('payment-receipt') }
  }

  let accepted = 0
  const half = Math.ceil(PAID_REQUESTS / 2)
  let last: unknown = null
  for (let i = 0; i < half; i += 1) {
    const res = await paid(service.url)
    check(res.status === 200 && res.receipt, `paid request ${i + 1} returned ${res.status} ${JSON.stringify(res.body)}`)
    accepted += 1
    last = res.body
  }
  log('paid_requests', { count: accepted, last })

  // 4. Attacks. Each needs a fresh challenge from the server.
  const challengeFor = async (base: string) => {
    const res = await fetch(`${base}/mpp/session/v1/ping`, { headers: { [CHANNEL_HEADER]: channel } })
    check(res.status === 402, 'expected a challenge')
    const challenge = Challenge.fromResponse(res)
    const cumulative = BigInt((challenge.request as { methodDetails?: { cumulativeAmount?: string } }).methodDetails?.cumulativeAmount ?? '0')
    return { challenge, cumulative }
  }
  const sendVoucher = async (base: string, challenge: ReturnType<typeof Challenge.fromResponse>, amount: bigint, signer: Keypair) => {
    const authorization = Credential.serialize(
      Credential.from({ challenge, payload: { action: 'voucher', amount: amount.toString(), signature: signCommitment(signer, channel, amount) } })
    )
    const res = await fetch(`${base}/mpp/session/v1/ping`, { headers: { authorization } })
    return { status: res.status, authorization }
  }

  {
    const { challenge, cumulative } = await challengeFor(service.url)
    const good = await sendVoucher(service.url, challenge, cumulative + PRICE_UNITS, commitmentKey)
    check(good.status === 200, `valid raw voucher returned ${good.status}`)
    accepted += 1
    const replay = await fetch(`${service.url}/mpp/session/v1/ping`, { headers: { authorization: good.authorization } })
    check(replay.status === 402, `replayed voucher returned ${replay.status}`)
    log('rejected_replay', { status: replay.status })
  }
  {
    const { challenge, cumulative } = await challengeFor(service.url)
    const lower = await sendVoucher(service.url, challenge, cumulative - PRICE_UNITS, commitmentKey)
    check(lower.status === 402, `lower commitment returned ${lower.status}`)
    log('rejected_lower', { status: lower.status })
  }
  {
    const { challenge, cumulative } = await challengeFor(service.url)
    const forged = await sendVoucher(service.url, challenge, cumulative + PRICE_UNITS, Keypair.random())
    check(forged.status === 402, `badly signed commitment returned ${forged.status}`)
    log('rejected_bad_signature', { status: forged.status })
  }
  {
    const { challenge } = await challengeFor(service.url)
    const over = await sendVoucher(service.url, challenge, DEPOSIT + 1n, commitmentKey)
    check(over.status === 402, `over-balance commitment returned ${over.status}`)
    log('rejected_over_balance', { status: over.status })
  }
  {
    // Parallel: five requests try to spend the same next amount.
    const challenges = await Promise.all(Array.from({ length: 5 }, () => challengeFor(service.url)))
    const target = (challenges[0]?.cumulative ?? 0n) + PRICE_UNITS
    const results = await Promise.all(challenges.map(({ challenge }) => sendVoucher(service.url, challenge, target, commitmentKey)))
    const wins = results.filter((r) => r.status === 200).length
    check(wins === 1, `parallel same-amount vouchers: ${wins} accepted, expected exactly 1`)
    accepted += wins
    log('parallel_same_amount', { attempted: results.length, accepted: wins })
  }

  // 5. Restart, keep paying, then close.
  await stopService(service)
  service = await startService(env)
  const restartedStatus = await (await fetch(`${service.url}/mpp/session/channels/${channel}`)).json()
  log('after_restart', restartedStatus as Record<string, unknown>)
  for (let i = half; i < PAID_REQUESTS; i += 1) {
    const res = await paid(service.url)
    check(res.status === 200, `paid request after restart returned ${res.status} ${JSON.stringify(res.body)}`)
    accepted += 1
  }

  const row = await service.runtime.registry.get(channel)
  check(row, 'channel row missing')
  const outcome = await service.runtime.closer.closeNow(row, 'operator')
  check(outcome.outcome === 'closed' && outcome.hash, `close outcome ${JSON.stringify(outcome, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`)
  log('closing_tx', { hash: outcome.hash, link: explorer(outcome.hash), amount: fromBaseUnits(outcome.amount) })

  // Verification.
  const totals = await service.runtime.registry.paymentTotals(channel)
  const onChain = await service.runtime.chain.readChannel(channel)
  const received = await tokenBalance(token, closing.publicKey())
  const agentAfter = await tokenBalance(token, agent.publicKey())
  const afterClose = await fetch(`${service.url}/mpp/session/v1/ping`, { headers: { [CHANNEL_HEADER]: channel } })

  log('verify', {
    paidRequests: totals.count,
    paidTotal: fromBaseUnits(totals.total),
    closedAmount: fromBaseUnits(outcome.amount),
    withdrawnOnChain: fromBaseUnits(onChain.withdrawn),
    recipientReceived: fromBaseUnits(received),
    agentRefunded: fromBaseUnits(agentAfter - (agentBefore - DEPOSIT)),
    channelBalanceAfter: fromBaseUnits(onChain.balance),
  })
  check(totals.count === accepted, `payment rows ${totals.count} != accepted ${accepted}`)
  check(totals.count >= 10, `only ${totals.count} paid requests`)
  check(totals.total === BigInt(accepted) * PRICE_UNITS, 'payments total mismatch')
  check(onChain.withdrawn === totals.total, 'on-chain withdrawn != sum of paid requests')
  check(received === totals.total, 'recipient balance != sum of paid requests')
  check(agentAfter === agentBefore - totals.total, 'agent did not get the remainder back')
  check(onChain.balance === 0n, 'channel still holds funds')
  check(afterClose.status === 409, `closed channel still challenged (${afterClose.status})`)

  await stopService(service)
  log('PASS', { fundingTx: funding.hash, closingTx: outcome.hash, paidRequests: totals.count })
}

main().catch(() => {
  console.error('E2E FAILED: see the last step logged above.')
  process.exit(1)
})
