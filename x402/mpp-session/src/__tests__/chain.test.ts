import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk'
import { assertCloseTransactionIsSafe, decodeChannelInstance, MAX_CLOSE_FEE_STROOPS } from '../chain'
import { CHANNEL, commitmentKeypair, contractAddress } from './helpers'

const source = Keypair.random()

function build(ops: xdr.Operation[], fee = '100000'): Transaction {
  let builder = new TransactionBuilder(new Account(source.publicKey(), '1'), { fee, networkPassphrase: Networks.TESTNET })
  for (const op of ops) builder = builder.addOperation(op)
  return builder.setTimeout(60).build()
}

function closeCall(channel = CHANNEL, fn = 'close'): xdr.Operation {
  return new Contract(channel).call(fn, nativeToScVal(100n, { type: 'i128' }), xdr.ScVal.scvBytes(Buffer.alloc(64)))
}

function authEntry(channel: string, fn: string, credentials: 'source' | 'address'): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials:
      credentials === 'source'
        ? xdr.SorobanCredentials.sorobanCredentialsSourceAccount()
        : xdr.SorobanCredentials.sorobanCredentialsAddress(
            new xdr.SorobanAddressCredentials({
              address: new Address(source.publicKey()).toScAddress(),
              nonce: xdr.Int64.fromString('1'),
              signatureExpirationLedger: 10,
              signature: xdr.ScVal.scvVoid(),
            })
          ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(channel).toScAddress(),
          functionName: fn,
          args: [],
        })
      ),
      subInvocations: [],
    }),
  })
}

function invokeWithAuth(auth: xdr.SorobanAuthorizationEntry[]): xdr.Operation {
  const func = xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: new Address(CHANNEL).toScAddress(),
      functionName: 'close',
      args: [nativeToScVal(100n, { type: 'i128' }), xdr.ScVal.scvBytes(Buffer.alloc(64))],
    })
  )
  return Operation.invokeHostFunction({ func, auth })
}

describe('assertCloseTransactionIsSafe', () => {
  it('accepts a single close call on the channel', () => {
    expect(() => assertCloseTransactionIsSafe(build([closeCall()]), CHANNEL, MAX_CLOSE_FEE_STROOPS)).not.toThrow()
    expect(() =>
      assertCloseTransactionIsSafe(build([invokeWithAuth([authEntry(CHANNEL, 'close', 'source')])]), CHANNEL, MAX_CLOSE_FEE_STROOPS)
    ).not.toThrow()
  })

  it.each([
    ['another contract', () => build([closeCall(contractAddress(9))]), /wrong contract/],
    ['another function', () => build([closeCall(CHANNEL, 'settle')]), /must call close/],
    ['extra operations', () => build([closeCall(), closeCall()]), /exactly one operation/],
    ['a non-contract operation', () => build([Operation.bumpSequence({ bumpTo: '5' })]), /must invoke a contract/],
    ['address-signed auth', () => build([invokeWithAuth([authEntry(CHANNEL, 'close', 'address')])]), /unexpected authorisation/],
    ['auth for another call', () => build([invokeWithAuth([authEntry(contractAddress(8), 'transfer', 'source')])]), /unexpected invocation/],
    ['an excessive fee', () => build([closeCall()], String(MAX_CLOSE_FEE_STROOPS + 1n)), /exceeds/],
  ])('rejects %s', (_name, make, message) => {
    expect(() => assertCloseTransactionIsSafe(make(), CHANNEL, MAX_CLOSE_FEE_STROOPS)).toThrow(message)
  })
})

describe('decodeChannelInstance', () => {
  it('reads the WASM hash, commitment key and withdrawn amount from instance storage', () => {
    const variant = (name: string) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name)])
    const instance = new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 0xab)),
      storage: [
        new xdr.ScMapEntry({ key: variant('CommitmentKey'), val: xdr.ScVal.scvBytes(commitmentKeypair.rawPublicKey()) }),
        new xdr.ScMapEntry({ key: variant('WithdrawnAmount'), val: nativeToScVal(7n, { type: 'i128' }) }),
        new xdr.ScMapEntry({ key: variant('RefundWaitingPeriod'), val: nativeToScVal(100, { type: 'u32' }) }),
      ],
    })
    const { wasmHash, storage } = decodeChannelInstance(instance)
    expect(wasmHash).toBe('ab'.repeat(32))
    expect(StrKey.encodeEd25519PublicKey(Buffer.from(storage.get('CommitmentKey') as Uint8Array))).toBe(
      commitmentKeypair.publicKey()
    )
    expect(storage.get('WithdrawnAmount')).toBe(7n)
    expect(storage.get('RefundWaitingPeriod')).toBe(100)
  })
})
