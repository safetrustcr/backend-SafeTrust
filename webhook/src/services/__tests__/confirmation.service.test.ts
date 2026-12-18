'use strict'

import {
  verifyStellarTransaction,
  updateTWIndexerFromTxHash,
  sendTransactionViaTWHelper,
  upsertRetryRecord,
  updateRetryRecordStatus,
  promoteEscrowStatus,
  processHelperSubmission,
  processExternalSubmission,
  processPendingConfirmationRetries,
  calculateBackoffMs,
  validateSignedXdr,
  MAX_ATTEMPTS,
} from '../confirmation.service'
import { assertSignedXdrCannotAdvanceStatus, EscrowValidationError } from '../escrow.service'
import db from '../../db/pool'
import {
  Keypair,
  Account,
  TransactionBuilder,
  Networks,
  Operation,
  Asset,
  xdr,
  Address,
} from '@stellar/stellar-sdk'

function buildSignedXdr(options: {
  action?: 'deploy' | 'fund' | 'release'
  contractId?: string
  keypair?: Keypair
} = {}): { xdr: string; hash: string; keypair: Keypair } {
  const kp = options.keypair ?? Keypair.random()
  const account = new Account(kp.publicKey(), '1')
  const builder = new TransactionBuilder(account, {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })

  const contractAddress = options.contractId ?? 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM'
  const fnName = options.action === 'fund' ? 'fund' : 'initialize'

  builder.addOperation(
    Operation.invokeHostFunction({
      func: xdr.HostFunction.hostFunctionTypeInvokeContract(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(contractAddress).toScAddress(),
          functionName: fnName,
          args: [],
        })
      ),
      auth: [],
    })
  )

  const tx = builder.setTimeout(0).build()
  tx.sign(kp)
  return { xdr: tx.toXDR(), hash: Buffer.from(tx.hash()).toString('hex'), keypair: kp }
}

jest.mock('../../db/pool', () => {
  const query = jest.fn()
  return {
    query,
    withTransaction: jest.fn(async (fn: any) => fn({ query })),
    default: {
      query,
      withTransaction: jest.fn(async (fn: any) => fn({ query })),
    },
  }
})

const mockedDbQuery = db.query as jest.MockedFunction<typeof db.query>

describe('Confirmation Service - Issue #660', () => {
  const VALID_TX_HASH = 'a'.repeat(64)
  const INVALID_TX_HASH = 'invalid-tx-hash-short'
  const ESCROW_ID = 'contract-escrow-123'

  beforeEach(() => {
    jest.clearAllMocks()
    delete (global as any).fetch
  })

  // ── 1. Signed but unsubmitted ─────────────────────────────────────────────
  describe('Criterion 1: Signed but unsubmitted XDR', () => {
    it('rejects signed-but-unsubmitted XDR and asserts it cannot advance escrow status', () => {
      const signedXdr = 'AAAA_SIGNED_XDR_TEST_WALLET_12345'
      expect(() => {
        assertSignedXdrCannotAdvanceStatus(signedXdr)
      }).toThrow(EscrowValidationError)

      // Verify no DB queries were executed
      expect(mockedDbQuery).not.toHaveBeenCalled()
    })

    it('rejects empty or non-string signed XDR in helper submission without advancing', async () => {
      const result = await processHelperSubmission({
        signedXdr: '',
        escrowId: ESCROW_ID,
        action: 'deploy',
        network: 'testnet',
      })

      expect(result.success).toBe(false)
      expect(result.stage).toBe('xdr_issued')
      expect(result.error).toContain('Signed XDR is required')
      expect(mockedDbQuery).not.toHaveBeenCalled()
    })
  })

  // ── 2. Helper submission path (Path A) ────────────────────────────────────
  describe('Criterion 2: Helper submission path (Path A)', () => {
    it('submits signed XDR via helper, verifies ledger, promotes DB to confirmed, and marks retry completed', async () => {
      // Mock fetch: 1st for helper send-transaction, 2nd for Stellar Horizon
      const mockFetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ txHash: VALID_TX_HASH }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ successful: true, ledger: 1234567 }),
        })

      global.fetch = mockFetch
      const signed = buildSignedXdr({ action: 'fund' })
      mockFetch.mockReset()
      mockFetch
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ txHash: signed.hash }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ successful: true, ledger: 1234567 }) })

      // Mock DB: 1st upsertRetryRecord, 2nd promote trustless_work_escrows, 3rd promote escrow_transactions, 4th updateRetryRecordStatus
      mockedDbQuery
        .mockResolvedValueOnce({
          rows: [
            {
              id: 'retry-uuid-1',
              txHash: signed.hash,
              escrowId: ESCROW_ID,
              action: 'fund',
              network: 'testnet',
              submissionPath: 'helper',
              status: 'retrying',
            },
          ],
        } as any)
        .mockResolvedValueOnce({ rows: [] } as any) // update trustless_work_escrows
        .mockResolvedValueOnce({ rows: [] } as any) // update escrow_transactions
        .mockResolvedValueOnce({ rows: [] } as any) // updateRetryRecordStatus completed

      const result = await processHelperSubmission({
        signedXdr: signed.xdr,
        escrowId: ESCROW_ID,
        action: 'fund',
        network: 'testnet',
        expectedSourceAccounts: [signed.keypair.publicKey()],
      })

      expect(result.success).toBe(true)
      expect(result.stage).toBe('confirmed')
      expect(result.txHash).toBe(signed.hash)
      expect(result.ledger).toBe(1234567)
      expect(result.twIndexed).toBe(true)

      // Ensure helper endpoint was called with signedXdr and network
      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('/helper/send-transaction'),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ signedXdr: signed.xdr, network: 'testnet' }),
        })
      )

      // Ensure Stellar Horizon testnet was queried for verification
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        `https://horizon-testnet.stellar.org/transactions/${signed.hash}`,
        expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) })
      )
    })

    it('records a retry record (pending_confirmation) when the helper send times out, without resending', async () => {
      const signed = buildSignedXdr({ action: 'deploy' })
      const mockFetch = jest.fn().mockRejectedValue(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))
      global.fetch = mockFetch as any
      mockedDbQuery.mockResolvedValueOnce({ rows: [{ id: 'retry-uuid-2' }] } as any)

      const result = await processHelperSubmission({
        signedXdr: signed.xdr,
        escrowId: ESCROW_ID,
        action: 'deploy',
        network: 'testnet',
      })

      expect(result.success).toBe(false)
      expect(result.stage).toBe('pending_confirmation')
      expect(result.txHash).toBe(signed.hash)
      expect(result.retryRecordId).toBe('retry-uuid-2')
      expect(mockFetch).toHaveBeenCalledTimes(1)
      const params = (mockedDbQuery.mock.calls[0] as any)[1]
      expect(params[0]).toBe(signed.hash)
      expect(params).toEqual(expect.arrayContaining(['helper', 'retrying']))
    })

    it('keeps xdr_issued and writes no retry record when the helper rejects with a 4xx', async () => {
      const signed = buildSignedXdr({ action: 'deploy' })
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: async () => 'bad',
      }) as any

      const result = await processHelperSubmission({
        signedXdr: signed.xdr,
        escrowId: ESCROW_ID,
        action: 'deploy',
        network: 'testnet',
      })

      expect(result.stage).toBe('xdr_issued')
      expect(mockedDbQuery).not.toHaveBeenCalled()
    })

    it('keeps xdr_issued and never calls the helper for malformed XDR', async () => {
      const mockFetch = jest.fn()
      global.fetch = mockFetch as any
      const result = await processHelperSubmission({
        signedXdr: 'not-a-real-xdr',
        escrowId: ESCROW_ID,
        action: 'deploy',
        network: 'testnet',
      })
      expect(result.stage).toBe('xdr_issued')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockedDbQuery).not.toHaveBeenCalled()
    })

    it('dead-letters the retry and returns a terminal stage when the transaction failed on-ledger', async () => {
      const mockFetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ txHash: VALID_TX_HASH }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ successful: false, ledger: 987654 }),
        })

      global.fetch = mockFetch
      const signed = buildSignedXdr({ action: 'fund' })

      mockedDbQuery
        .mockResolvedValueOnce({ rows: [{ id: 'retry-dead-1', status: 'retrying' }] } as any)
        .mockResolvedValueOnce({ rows: [] } as any) // updateRetryRecordStatus -> dead_letter

      const result = await processHelperSubmission({
        signedXdr: signed.xdr,
        escrowId: ESCROW_ID,
        action: 'fund',
        network: 'testnet',
      })

      expect(result.success).toBe(false)
      // A terminal stage makes the route answer 400 instead of 202.
      expect(result.stage).toBe('dead_letter')
      expect(result.retryRecordId).toBe('retry-dead-1')
      expect(mockedDbQuery).toHaveBeenLastCalledWith(
        expect.stringContaining('UPDATE safetrust.escrow_confirmation_retries'),
        ['dead_letter', 1, expect.stringContaining('failed'), 0, 'retry-dead-1', 'safetrust']
      )
    })

    it('keeps an unconfirmed transaction retryable and reports pending_confirmation', async () => {
      const mockFetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ txHash: VALID_TX_HASH }),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
          json: async () => ({}),
        })

      global.fetch = mockFetch
      const signed = buildSignedXdr({ action: 'fund' })

      mockedDbQuery
        .mockResolvedValueOnce({ rows: [{ id: 'retry-pending-1', status: 'retrying' }] } as any)
        .mockResolvedValueOnce({ rows: [] } as any) // updateRetryRecordStatus -> retrying

      const result = await processHelperSubmission({
        signedXdr: signed.xdr,
        escrowId: ESCROW_ID,
        action: 'fund',
        network: 'testnet',
      })

      expect(result.success).toBe(false)
      expect(result.stage).toBe('pending_confirmation')
      expect(mockedDbQuery).toHaveBeenLastCalledWith(
        expect.stringContaining('UPDATE safetrust.escrow_confirmation_retries'),
        ['retrying', 1, expect.any(String), expect.any(Number), 'retry-pending-1', 'safetrust']
      )
    })
  })

  // ── 3. External submission path (Path B) ──────────────────────────────────
  describe('Criterion 3: External submission path (Path B)', () => {
    it('persists txHash immediately, verifies ledger, invokes indexer/update-from-txHash, and promotes DB', async () => {
      // Mock fetch: 1st for Stellar Horizon, 2nd for TW indexer/update-from-txHash
      const mockFetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ successful: true, ledger: 888888 }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () => 'OK',
        })

      global.fetch = mockFetch

      mockedDbQuery
        .mockResolvedValueOnce({
          rows: [
            {
              id: 'retry-uuid-2',
              txHash: VALID_TX_HASH,
              escrowId: ESCROW_ID,
              action: 'fund',
              network: 'testnet',
              submissionPath: 'external',
              status: 'retrying',
            },
          ],
        } as any)
        .mockResolvedValueOnce({ rows: [] } as any)
        .mockResolvedValueOnce({ rows: [] } as any)
        .mockResolvedValueOnce({ rows: [] } as any)

      const result = await processExternalSubmission({
        txHash: VALID_TX_HASH,
        escrowId: ESCROW_ID,
        action: 'fund',
        network: 'testnet',
        isTWGenerated: true,
      })

      expect(result.success).toBe(true)
      expect(result.stage).toBe('confirmed')
      expect(result.txHash).toBe(VALID_TX_HASH)
      expect(result.ledger).toBe(888888)
      expect(result.twIndexed).toBe(true)

      // Guardrail check: indexer/update-from-txHash was called
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('/indexer/update-from-txHash'),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ txHash: VALID_TX_HASH, network: 'testnet' }),
        })
      )
    })

    it('enforces guardrail: rejects non-TW-generated XDR contexts without calling indexer', async () => {
      const mockFetch = jest.fn()
      global.fetch = mockFetch

      const result = await processExternalSubmission({
        txHash: VALID_TX_HASH,
        escrowId: ESCROW_ID,
        action: 'deploy',
        network: 'testnet',
        isTWGenerated: false,
      })

      expect(result.success).toBe(false)
      expect(result.error).toContain('Guardrail')
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  // ── 4. Invalid confirmations rejected ────────────────────────────────────
  describe('Criterion 4: Rejection of invalid confirmations', () => {
    it('rejects a failed ledger transaction (successful === false)', async () => {
      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ successful: false, ledger: 11111 }),
      })

      mockedDbQuery
        .mockResolvedValueOnce({ rows: [{ id: 'retry-3' }] } as any) // upsert
        .mockResolvedValueOnce({ rows: [] } as any) // update to dead_letter

      const result = await processExternalSubmission({
        txHash: VALID_TX_HASH,
        escrowId: ESCROW_ID,
        action: 'deploy',
        network: 'testnet',
        isTWGenerated: true,
      })

      expect(result.success).toBe(false)
      expect(result.error).toContain('Transaction failed on-ledger')
    })

    it('rejects a pending/expired or missing transaction (404 from Horizon)', async () => {
      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 404,
      })

      mockedDbQuery
        .mockResolvedValueOnce({ rows: [{ id: 'retry-4' }] } as any) // upsert
        .mockResolvedValueOnce({ rows: [] } as any) // update retry

      const result = await processExternalSubmission({
        txHash: VALID_TX_HASH,
        escrowId: ESCROW_ID,
        action: 'deploy',
        network: 'testnet',
        isTWGenerated: true,
      })

      expect(result.success).toBe(false)
      expect(result.error).toContain('pending, expired, or wrong network')
    })

    it('rejects a wrong-network transaction (querying mainnet Horizon for testnet tx fails)', async () => {
      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 404,
      })

      const verification = await verifyStellarTransaction(VALID_TX_HASH, 'mainnet')
      expect(verification.verified).toBe(false)
      expect(verification.error).toContain('mainnet')
      expect(global.fetch).toHaveBeenCalledWith(
        `https://horizon.stellar.org/transactions/${VALID_TX_HASH}`,
        expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) })
      )
    })

    it('rejects invalid or malformed txHash format', async () => {
      const result = await processExternalSubmission({
        txHash: INVALID_TX_HASH,
        escrowId: ESCROW_ID,
        action: 'deploy',
        network: 'testnet',
        isTWGenerated: true,
      })

      expect(result.success).toBe(false)
      expect(result.error).toContain('64-character hex')
      expect(mockedDbQuery).not.toHaveBeenCalled()
    })
  })

  // ── 5. Deployment vs. Funding separation ──────────────────────────────────
  describe('Criterion 5: Strict separation of Deployment vs Funding', () => {
    it('promotes deployment to created status without setting balance or marking funded', async () => {
      mockedDbQuery.mockResolvedValue({
        rows: [{
          id: 'escrow-uuid-1',
          tenant_id: 'safetrust',
          contract_id: ESCROW_ID,
          amount: '100',
          marker: 'marker',
          approver: 'approver',
        }],
      } as any)
      await promoteEscrowStatus(ESCROW_ID, 'deploy', VALID_TX_HASH, 'testnet')

      expect(mockedDbQuery).toHaveBeenCalledWith(
        expect.stringContaining("status = 'created'"),
        [VALID_TX_HASH, 'testnet', ESCROW_ID, 'safetrust']
      )
      expect(mockedDbQuery).not.toHaveBeenCalledWith(
        expect.stringContaining("status = 'funded'"),
        expect.anything()
      )
    })

    it('promotes funding to funded status and updates balance', async () => {
      mockedDbQuery.mockResolvedValue({
        rows: [{
          id: 'escrow-uuid-1',
          tenant_id: 'safetrust',
          contract_id: ESCROW_ID,
          amount: '100',
          marker: 'marker',
          approver: 'approver',
        }],
      } as any)
      await promoteEscrowStatus(ESCROW_ID, 'fund', VALID_TX_HASH, 'testnet')

      expect(mockedDbQuery).toHaveBeenCalledWith(
        expect.stringContaining("status = 'funded'"),
        [VALID_TX_HASH, 'testnet', ESCROW_ID, 'safetrust']
      )
    })
  })

  // ── 6. Indexing delay & durable retry ─────────────────────────────────────
  describe('Criterion 6: Indexing delay & durable retry mechanism', () => {
    it('calculates bounded exponential backoff', () => {
      expect(calculateBackoffMs(1)).toBe(1000)
      expect(calculateBackoffMs(2)).toBe(2000)
      expect(calculateBackoffMs(3)).toBe(4000)
      expect(calculateBackoffMs(4)).toBe(8000)
      expect(calculateBackoffMs(15)).toBe(300000) // bounded at 5 minutes
    })

    it('schedules retry when TW indexer temporarily fails during external submission', async () => {
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ successful: true, ledger: 999 }),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 503,
          text: async () => 'Service Unavailable',
        })

      mockedDbQuery
        .mockResolvedValueOnce({ rows: [{ id: 'retry-temp-fail' }] } as any)
        .mockResolvedValueOnce({ rows: [] } as any)

      const result = await processExternalSubmission({
        txHash: VALID_TX_HASH,
        escrowId: ESCROW_ID,
        action: 'fund',
        network: 'testnet',
        isTWGenerated: true,
      })

      expect(result.success).toBe(false)
      expect(result.stage).toBe('ledger_confirmed')
      expect(result.error).toContain('TW indexer upstream error at /indexer/update-from-txHash')
      expect(result.error).toContain('503')

      // Verify retry was updated with status 'retrying' and attempt 1
      expect(mockedDbQuery).toHaveBeenCalledWith(
        expect.stringContaining("status = $1"),
        ['retrying', 1, expect.stringContaining('503'), expect.any(Number), 'retry-temp-fail', 'safetrust']
      )
    })

    it('processes pending retries and completes them when TW indexer recovers', async () => {
      mockedDbQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 'retry-pending-1',
            txHash: VALID_TX_HASH,
            escrowId: ESCROW_ID,
            escrowAction: 'fund',
            network: 'testnet',
            submissionPath: 'external',
            status: 'retrying',
            attemptCount: 1,
            maxAttempts: 5,
          },
        ],
      } as any)

      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ successful: true, ledger: 1000 }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () => 'OK',
        })

      mockedDbQuery
        .mockResolvedValueOnce({ rows: [] } as any) // promote trustless_work_escrows
        .mockResolvedValueOnce({ rows: [] } as any) // promote escrow_transactions
        .mockResolvedValueOnce({ rows: [] } as any) // updateRetryRecordStatus completed

      const summary = await processPendingConfirmationRetries()
      expect(summary.processed).toBe(1)
      expect(summary.succeeded).toBe(1)
      expect(summary.retried).toBe(0)
      expect(summary.deadLettered).toBe(0)
    })

    it('moves retry to dead_letter when max attempts are exceeded', async () => {
      mockedDbQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 'retry-dead-letter-1',
            txHash: VALID_TX_HASH,
            escrowId: ESCROW_ID,
            escrowAction: 'deploy',
            network: 'testnet',
            submissionPath: 'external',
            status: 'retrying',
            attemptCount: 5,
            maxAttempts: 5,
          },
        ],
      } as any)

      mockedDbQuery.mockResolvedValueOnce({ rows: [] } as any) // update to dead_letter

      const summary = await processPendingConfirmationRetries()
      expect(summary.processed).toBe(1)
      expect(summary.deadLettered).toBe(1)
      expect(summary.succeeded).toBe(0)

      expect(mockedDbQuery).toHaveBeenCalledWith(
        expect.stringContaining("status = $1"),
        ['dead_letter', 5, expect.stringContaining('Exceeded maximum'), 0, 'retry-dead-letter-1', 'safetrust']
      )
    })
  })

  // ── 7. Idempotency ────────────────────────────────────────────────────────
  describe('Criterion 7: Strict Idempotency', () => {
    it('uses a tenant-scoped conflict key to guarantee idempotency within a tenant', async () => {
      mockedDbQuery.mockResolvedValue({
        rows: [
          {
            id: 'retry-idempotent-1',
            txHash: VALID_TX_HASH,
            escrowId: ESCROW_ID,
            action: 'deploy',
            network: 'testnet',
            submissionPath: 'external',
            status: 'retrying',
            attemptCount: 1,
          },
        ],
      } as any)

      const record1 = await upsertRetryRecord({
        txHash: VALID_TX_HASH,
        escrowId: ESCROW_ID,
        action: 'deploy',
        network: 'testnet',
        submissionPath: 'external',
        tenantId: 'tenant-a',
      })

      const record2 = await upsertRetryRecord({
        txHash: VALID_TX_HASH,
        escrowId: ESCROW_ID,
        action: 'deploy',
        network: 'testnet',
        submissionPath: 'external',
        tenantId: 'tenant-a',
      })

      expect(record1.txHash).toBe(record2.txHash)
      expect(mockedDbQuery).toHaveBeenCalledTimes(2)
      expect(mockedDbQuery).toHaveBeenCalledWith(
        expect.stringContaining('ON CONFLICT (tenant_id, tx_hash, escrow_action)'),
        expect.arrayContaining(['tenant-a'])
      )
    })
  })

  // ── 8. validateSignedXdr Security & Correctness ──────────────────────────
  describe('validateSignedXdr Security and Integrity', () => {
    const CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM'

    function buildValidTx(options: {
      keypair?: Keypair
      networkPassphrase?: string
      funcName?: string
      contractId?: string
      addSignatures?: boolean
    } = {}): { xdr: string; keypair: Keypair } {
      const kp = options.keypair ?? Keypair.random()
      const account = new Account(kp.publicKey(), '100')
      const builder = new TransactionBuilder(account, {
        fee: '100',
        networkPassphrase: options.networkPassphrase ?? Networks.TESTNET,
      })

      if (options.funcName && options.contractId) {
        builder.addOperation(
          Operation.invokeHostFunction({
            func: xdr.HostFunction.hostFunctionTypeInvokeContract(
              new xdr.InvokeContractArgs({
                contractAddress: Address.fromString(options.contractId).toScAddress(),
                functionName: options.funcName,
                args: [],
              })
            ),
            auth: [],
          })
        )
      } else {
        builder.addOperation(
          Operation.payment({
            destination: kp.publicKey(),
            asset: Asset.native(),
            amount: '10',
          })
        )
      }

      const tx = builder.setTimeout(30).build()
      if (options.addSignatures !== false) {
        tx.sign(kp)
      }
      return { xdr: tx.toXDR(), keypair: kp }
    }

    it('rejects mock string bypasses (VALID_SIGNED_XDR)', () => {
      const result = validateSignedXdr('VALID_SIGNED_XDR', 'testnet')
      expect(result.valid).toBe(false)
      expect(result.error).toContain('Failed to decode signed XDR')
    })

    it('rejects unsigned transaction envelopes (empty signatures list)', () => {
      const { xdr } = buildValidTx({ addSignatures: false })
      const result = validateSignedXdr(xdr, 'testnet')
      expect(result.valid).toBe(false)
      expect(result.error).toContain('Signed XDR contains no signatures')
    })

    it('accepts validly signed payment XDR matching expected source account', () => {
      const { xdr, keypair } = buildValidTx()
      const result = validateSignedXdr(xdr, 'testnet', undefined, 'fund', [keypair.publicKey()])
      expect(result.valid).toBe(true)
      expect(result.sourceAccount).toBe(keypair.publicKey())
    })

    it('rejects signed XDR from unauthorized source party', () => {
      const { xdr, keypair } = buildValidTx()
      const result = validateSignedXdr(xdr, 'testnet', undefined, 'fund', ['GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'])
      expect(result.valid).toBe(false)
      expect(result.error).toContain('Unauthorized transaction source')
    })

    it('validates contract invocation using SDK 17 HostFunction properties and allows authorized function', () => {
      const { xdr } = buildValidTx({ funcName: 'fund', contractId: CONTRACT_ID })
      const result = validateSignedXdr(xdr, 'testnet', CONTRACT_ID, 'fund')
      expect(result.valid).toBe(true)
    })

    it('accepts the fund_escrow deposit the booking route issues for the fund action', () => {
      const { xdr, keypair } = buildValidTx({ funcName: 'fund_escrow', contractId: CONTRACT_ID })
      const result = validateSignedXdr(xdr, 'testnet', CONTRACT_ID, 'fund', [keypair.publicKey()])
      expect(result).toEqual({ valid: true, sourceAccount: keypair.publicKey() })
    })

    it('still binds a fund_escrow deposit to its contract and action', () => {
      const { xdr } = buildValidTx({ funcName: 'fund_escrow', contractId: CONTRACT_ID })
      const OTHER_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYJLPU6QXN54EXSKRMGQGELN7B57H7W5S3'
      expect(validateSignedXdr(xdr, 'testnet', OTHER_CONTRACT, 'fund').error).toContain(
        'Contract address mismatch'
      )
      expect(validateSignedXdr(xdr, 'testnet', CONTRACT_ID, 'deploy').error).toContain(
        'Action mismatch'
      )
    })

    it('rejects unauthorized contract function invocation', () => {
      const { xdr } = buildValidTx({ funcName: 'unauthorized_dangerous_fn', contractId: CONTRACT_ID })
      const result = validateSignedXdr(xdr, 'testnet', CONTRACT_ID, 'fund')
      expect(result.valid).toBe(false)
      expect(result.error).toContain('Unauthorized contract function invocation')
    })

    it('rejects action mismatch when funding transaction invokes deploy function', () => {
      const { xdr } = buildValidTx({ funcName: 'initialize', contractId: CONTRACT_ID })
      const result = validateSignedXdr(xdr, 'testnet', CONTRACT_ID, 'fund')
      expect(result.valid).toBe(false)
      expect(result.error).toContain('Action mismatch')
    })

    it('rejects contract address mismatch', () => {
      const { xdr } = buildValidTx({ funcName: 'fund', contractId: CONTRACT_ID })
      const DIFFERENT_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYJLPU6QXN54EXSKRMGQGELN7B57H7W5S3'
      const result = validateSignedXdr(xdr, 'testnet', DIFFERENT_CONTRACT, 'fund')
      expect(result.valid).toBe(false)
      expect(result.error).toContain('Contract address mismatch')
    })
  })
})
