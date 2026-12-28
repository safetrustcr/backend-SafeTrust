import { Request, Response } from 'express'
import { confirmTransactionHandler } from '../confirm-transaction.handler'
import { runHandler } from '../../__tests__/run-handler'

// The escrow party lookup is a database call; the guard under test has to run
// before it, so a plain stub keeps these cases offline.
jest.mock('../../../services/escrow.service', () => ({
  isEscrowParty: jest.fn().mockResolvedValue(false),
  assertSignedXdrCannotAdvanceStatus: jest.fn(),
}))

import { isEscrowParty } from '../../../services/escrow.service'

describe('confirmTransactionHandler Network & Input Validation', () => {
  const originalEnv = process.env.STELLAR_NETWORK

  beforeEach(() => {
    process.env.STELLAR_NETWORK = 'testnet'
  })

  afterAll(() => {
    process.env.STELLAR_NETWORK = originalEnv
  })

  function createMockRes(): {
    res: Response
    status: jest.Mock
    json: jest.Mock
  } {
    const json = jest.fn()
    const status = jest.fn().mockReturnValue({ json })
    const res = { status, json } as unknown as Response
    return { res, status, json }
  }

  it('rejects request when client specifies mismatched network', async () => {
    process.env.STELLAR_NETWORK = 'testnet'
    const req = {
      body: {
        escrowId: 'escrow-1',
        action: 'fund',
        network: 'mainnet', // Mismatch!
        txHash: 'a'.repeat(64),
      },
    } as Request<any, any, any>

    const { res, status, json } = createMockRes()

    await runHandler(confirmTransactionHandler, req, res)

    expect(status).toHaveBeenCalledWith(400)
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.stringContaining('Network mismatch'),
      })
    )
  })

  it('rejects when escrowId is missing', async () => {
    const req = {
      body: {
        action: 'fund',
        txHash: 'a'.repeat(64),
      },
    } as Request<any, any, any>

    const { res, status, json } = createMockRes()

    await runHandler(confirmTransactionHandler, req, res)

    expect(status).toHaveBeenCalledWith(400)
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'escrowId is required' })
    )
  })

  it('rejects when action is invalid', async () => {
    const req = {
      body: {
        escrowId: 'escrow-1',
        action: 'invalid_action',
        txHash: 'a'.repeat(64),
      },
    } as Request<any, any, any>

    const { res, status, json } = createMockRes()

    await runHandler(confirmTransactionHandler, req, res)

    expect(status).toHaveBeenCalledWith(400)
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'action must be either "deploy" or "fund"' })
    )
  })

  it('rejects when signingOnly is true', async () => {
    const req = {
      body: {
        escrowId: 'escrow-1',
        action: 'fund',
        signingOnly: true,
      },
    } as Request<any, any, any>

    const { res, status, json } = createMockRes()

    await runHandler(confirmTransactionHandler, req, res)

    expect(status).toHaveBeenCalledWith(400)
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.stringContaining('Client-side wallet signing cannot advance escrow status'),
      })
    )
  })

  describe('agent sessions may not fund a deposit here (issue #943)', () => {
    const isEscrowPartyMock = isEscrowParty as jest.Mock

    beforeEach(() => {
      isEscrowPartyMock.mockClear()
    })

    it('refuses a fund confirmation from an agent session, before any escrow lookup', async () => {
      const req = {
        body: {
          escrowId: 'escrow-1',
          action: 'fund',
          txHash: 'a'.repeat(64),
        },
        context: { uid: 'guest-alice', tenantId: 'safetrust', actor: 'agent' },
      } as unknown as Request<any, any, any>

      const { res, status, json } = createMockRes()

      await runHandler(confirmTransactionHandler, req, res)

      // /bookings/:id/submit is the only path that claims the guest's approval
      // and binds the XDR to the approved amount, so this one is closed to it.
      expect(status).toHaveBeenCalledWith(403)
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining('/api/v1/bookings/:id/submit'),
        })
      )
      expect(isEscrowPartyMock).not.toHaveBeenCalled()
    })

    it('leaves a user session on the existing path', async () => {
      const req = {
        body: {
          escrowId: 'escrow-1',
          action: 'fund',
          txHash: 'a'.repeat(64),
        },
        context: { uid: 'guest-alice', tenantId: 'safetrust', actor: 'user' },
      } as unknown as Request<any, any, any>

      const { res, status, json } = createMockRes()

      await runHandler(confirmTransactionHandler, req, res)

      // The stub says the caller is not a party, so the request gets past the
      // agent guard and stops at the ordinary party check, not the new one.
      expect(isEscrowPartyMock).toHaveBeenCalledWith('guest-alice', 'escrow-1', 'safetrust')
      expect(status).toHaveBeenCalledWith(403)
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining('not a recognized party'),
        })
      )
    })
  })
})
