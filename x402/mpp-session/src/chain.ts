import {
  Address,
  Contract,
  Keypair,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk'
import { getChannelState } from '@stellar/mpp/channel/server'
import type { SessionConfig } from './config'

/** Everything registration and the close job need to know about a channel, read from the network. */
export interface ChannelOnChain {
  channel: string
  wasmHash: string
  token: string
  from: string
  to: string
  /** Commitment verification key as a G... strkey. */
  commitmentKey: string
  refundWaitingPeriod: number
  /** Current token balance held by the channel, base units. */
  balance: bigint
  /** Total already withdrawn by the recipient, base units. */
  withdrawn: bigint
  closeEffectiveAtLedger: number | null
  currentLedger: number
}

export type CloseTxStatus = 'SUCCESS' | 'FAILED' | 'NOT_FOUND'

export interface PreparedClose {
  hash: string
  envelopeXdr: string
  expiresAt: Date
  feeStroops: bigint
}

/** The network operations this package performs; injected so tests stay offline. */
export interface ChainClient {
  readChannel(channel: string): Promise<ChannelOnChain>
  readNativeBalance(account: string): Promise<bigint | null>
  prepareClose(input: { channel: string; amount: bigint; signature: string }): Promise<PreparedClose>
  sendClose(envelopeXdr: string): Promise<void>
  getCloseStatus(hash: string): Promise<CloseTxStatus>
}

/** Upper bound on the fee the closing account will pay for one close (1 XLM). */
export const MAX_CLOSE_FEE_STROOPS = 10_000_000n
const CLOSE_TX_TIMEOUT_SECONDS = 120

function instanceKey(channel: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(channel).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    })
  )
}

/** Decodes the channel contract's instance storage (`DataKey` enum variants). */
export function decodeChannelInstance(instance: xdr.ScContractInstance): {
  wasmHash: string
  storage: Map<string, unknown>
} {
  const executable = instance.executable()
  if (executable.switch().name !== 'contractExecutableWasm') {
    throw new Error('Channel is not a WASM contract')
  }
  const storage = new Map<string, unknown>()
  for (const entry of instance.storage() ?? []) {
    const key = scValToNative(entry.key())
    // Unit enum variants are encoded as Vec([Symbol(name)]).
    if (Array.isArray(key) && key.length === 1 && typeof key[0] === 'string') {
      storage.set(key[0], scValToNative(entry.val()))
    }
  }
  return { wasmHash: executable.wasmHash().toString('hex'), storage }
}

/**
 * Checks that a simulated close transaction does exactly one thing: call
 * `close` on the expected channel, authorised only by the source account. The
 * closing key signs it, so anything else in it must be refused.
 */
export function assertCloseTransactionIsSafe(tx: Transaction, channel: string, maxFee: bigint): void {
  if (tx.operations.length !== 1) throw new Error('Close transaction must contain exactly one operation')
  const op = tx.operations[0]
  if (!op || op.type !== 'invokeHostFunction') throw new Error('Close transaction must invoke a contract')
  const fn = op.func
  if (fn.switch().name !== 'hostFunctionTypeInvokeContract') throw new Error('Close transaction must invoke a contract')
  const invoke = fn.invokeContract()
  const target = Address.fromScAddress(invoke.contractAddress()).toString()
  if (target !== channel) throw new Error('Close transaction targets the wrong contract')
  if (invoke.functionName().toString() !== 'close') throw new Error('Close transaction must call close')
  for (const auth of op.auth ?? []) {
    if (auth.credentials().switch().name !== 'sorobanCredentialsSourceAccount') {
      throw new Error('Close transaction requests an unexpected authorisation')
    }
    const root = auth.rootInvocation().function()
    if (root.switch().name !== 'sorobanAuthorizedFunctionTypeContractFn') {
      throw new Error('Close transaction authorises an unexpected function')
    }
    const rootFn = root.contractFn()
    if (
      Address.fromScAddress(rootFn.contractAddress()).toString() !== channel ||
      rootFn.functionName().toString() !== 'close'
    ) {
      throw new Error('Close transaction authorises an unexpected invocation')
    }
  }
  if (BigInt(tx.fee) > maxFee) {
    throw new Error(`Close transaction fee ${tx.fee} exceeds the ${maxFee} stroop limit`)
  }
}

export function createChainClient(config: SessionConfig): ChainClient {
  const server = new rpc.Server(config.rpcUrl)
  // Created lazily so the secret is only parsed when a close is prepared.
  const closingKeypair = (): Keypair => Keypair.fromSecret(config.closingSecret)

  return {
    async readChannel(channel) {
      if (!StrKey.isValidContract(channel)) throw new Error('Not a contract address')
      const [state, entries] = await Promise.all([
        getChannelState({ channel, network: config.network, rpcUrl: config.rpcUrl }),
        server.getLedgerEntries(instanceKey(channel)),
      ])
      const entry = entries.entries[0]
      if (!entry) throw new Error('Channel contract instance not found')
      const instance = entry.val.contractData().val().instance()
      const { wasmHash, storage } = decodeChannelInstance(instance)
      const commitmentKey = storage.get('CommitmentKey')
      if (!(commitmentKey instanceof Uint8Array) || commitmentKey.length !== 32) {
        throw new Error('Channel has no valid commitment key')
      }
      const withdrawn = storage.get('WithdrawnAmount')
      return {
        channel,
        wasmHash,
        token: state.token,
        from: state.from,
        to: state.to,
        commitmentKey: StrKey.encodeEd25519PublicKey(Buffer.from(commitmentKey)),
        refundWaitingPeriod: state.refundWaitingPeriod,
        balance: state.balance,
        withdrawn: typeof withdrawn === 'bigint' ? withdrawn : BigInt((withdrawn as number | undefined) ?? 0),
        closeEffectiveAtLedger: state.closeEffectiveAtLedger,
        currentLedger: state.currentLedger,
      }
    },

    async readNativeBalance(account) {
      const key = xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(account).xdrAccountId() })
      )
      const result = await server.getLedgerEntries(key)
      const entry = result.entries[0]
      return entry ? BigInt(entry.val.account().balance().toString()) : null
    },

    async prepareClose({ channel, amount, signature }) {
      const signatureBytes = Buffer.from(signature, 'hex')
      if (signatureBytes.length !== 64) throw new Error('Commitment signature must be 64 bytes')
      const keypair = closingKeypair()
      const account = await server.getAccount(keypair.publicKey())
      const tx = new TransactionBuilder(account, { fee: '10000', networkPassphrase: config.networkPassphrase })
        .addOperation(
          new Contract(channel).call(
            'close',
            nativeToScVal(amount, { type: 'i128' }),
            xdr.ScVal.scvBytes(signatureBytes)
          )
        )
        .setTimeout(CLOSE_TX_TIMEOUT_SECONDS)
        .build()
      const prepared = await server.prepareTransaction(tx)
      assertCloseTransactionIsSafe(prepared as Transaction, channel, MAX_CLOSE_FEE_STROOPS)
      prepared.sign(keypair)
      const maxTime = Number((prepared as Transaction).timeBounds?.maxTime ?? 0)
      return {
        hash: prepared.hash().toString('hex'),
        envelopeXdr: prepared.toXDR(),
        expiresAt: new Date(maxTime * 1000),
        feeStroops: BigInt(prepared.fee),
      }
    },

    async sendClose(envelopeXdr) {
      const tx = TransactionBuilder.fromXDR(envelopeXdr, config.networkPassphrase)
      const result = await server.sendTransaction(tx)
      // DUPLICATE means an earlier attempt already submitted this exact envelope.
      if (result.status === 'PENDING' || result.status === 'DUPLICATE') return
      throw new Error(`Close submission returned ${result.status}`)
    },

    async getCloseStatus(hash) {
      const result = await server.getTransaction(hash)
      if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) return 'SUCCESS'
      if (result.status === rpc.Api.GetTransactionStatus.FAILED) return 'FAILED'
      return 'NOT_FOUND'
    },
  }
}
