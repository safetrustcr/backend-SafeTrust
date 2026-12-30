'use strict'

import { Response } from 'express'
import { syncWalletHandler } from '../sync-wallet.handler'
import { AuthenticatedRequest } from '../../../middleware/auth.middleware'
import type { SyncWalletPayload } from '../../../domain'
import { syncWallet as query } from '../../../repositories/wallet.repository'
import { runHandler } from '../../__tests__/run-handler'

jest.mock('../../../repositories/wallet.repository', () => ({ syncWallet: jest.fn() }))

// Real, checksum-valid Stellar address (matches the Karate sync-wallet fixture).
const VALID_STELLAR = 'GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57'
// Fabricated address with the right shape but a bad SEP-23 checksum.
const BAD_CHECKSUM_STELLAR = 'GDQERENWDDSQZS7R7WQZKGESDRXL525W65XHIVZO4QPQCHRILIUQ2J7Z'
const VALID_ETH = '0x71C845137c37D73F4085411A3194134134944111'

function makeResponse(): Response {
  const res: Partial<Response> = {}
  res.status = jest.fn().mockReturnValue(res)
  res.json = jest.fn().mockReturnValue(res)
  return res as Response
}

function makeRequest(
  body: Record<string, unknown>,
  uid = 'user-1'
): AuthenticatedRequest & { body: Partial<SyncWalletPayload> } {
  return { user: { uid }, body } as AuthenticatedRequest & {
    body: Partial<SyncWalletPayload>
  }
}

describe('syncWalletHandler', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('returns 400 when wallet_address is missing', async () => {
    const req = makeRequest({ chain_type: 'STELLAR', is_primary: false })
    const res = makeResponse()

    await runHandler(syncWalletHandler, req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: 'wallet_address is required' }))
    expect(query).not.toHaveBeenCalled()
  })

  it('returns 400 when chain_type is invalid', async () => {
    const req = makeRequest({
      wallet_address: VALID_STELLAR,
      chain_type: 'INVALID',
      is_primary: false,
    })
    const res = makeResponse()

    await runHandler(syncWalletHandler, req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: 'chain_type must be one of: ETH, STELLAR, BSC' }))
    expect(query).not.toHaveBeenCalled()
  })

  it('returns 400 when is_primary is not a boolean', async () => {
    const req = makeRequest({
      wallet_address: VALID_STELLAR,
      chain_type: 'STELLAR',
      is_primary: 'yes',
    })
    const res = makeResponse()

    await runHandler(syncWalletHandler, req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: 'is_primary must be a boolean' }))
    expect(query).not.toHaveBeenCalled()
  })

  it('returns 400 for a malformed Stellar address', async () => {
    const req = makeRequest({
      wallet_address: 'not-a-stellar-address',
      chain_type: 'STELLAR',
      is_primary: false,
    })
    const res = makeResponse()

    await runHandler(syncWalletHandler, req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: 'Invalid Stellar wallet address' }))
    expect(query).not.toHaveBeenCalled()
  })

  it('requires challenge verification before registering a Stellar address', async () => {
    const req = makeRequest({
      wallet_address: VALID_STELLAR,
      chain_type: 'STELLAR',
      is_primary: true,
    })
    const res = makeResponse()

    await runHandler(syncWalletHandler, req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'WALLET_CHALLENGE_REQUIRED' }))
    expect(query).not.toHaveBeenCalled()
  })

  it.each([
    ['ETH', VALID_STELLAR],
    ['BSC', VALID_STELLAR],
    ['ETH', 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4'],
  ])('refuses a Stellar address labelled %s', async (chain_type, wallet_address) => {
    const res = makeResponse()

    await runHandler(syncWalletHandler, makeRequest({ wallet_address, chain_type }), res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'WALLET_CHALLENGE_REQUIRED' }))
    expect(query).not.toHaveBeenCalled()
  })

  it('still registers an Ethereum address', async () => {
    ;(query as jest.Mock).mockResolvedValueOnce({ wallet_address: VALID_ETH })
    const res = makeResponse()

    await runHandler(syncWalletHandler, makeRequest({ wallet_address: VALID_ETH, chain_type: 'ETH' }), res)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(query).toHaveBeenCalledWith({ uid: 'user-1', address: VALID_ETH, chainType: 'ETH', isPrimary: false })
  })

  it('returns 500 when the database upsert fails', async () => {
    ;(query as jest.Mock).mockRejectedValue(new Error('connection refused'))

    // Must be a non-Stellar address: any G…/C… strkey is rejected with 400
    // WALLET_CHALLENGE_REQUIRED before the upsert runs.
    const req = makeRequest({
      wallet_address: '0x1234567890abcdef1234567890abcdef12345678',
      chain_type: 'ETH',
      is_primary: false,
    })
    const res = makeResponse()

    await runHandler(syncWalletHandler, req, res)

    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: 'Internal server error' }))
  })

  // ── Strkey checks (checksum + Ed25519 public key only) ────────────────────

  it('rejects a G-address with a bad SEP-23 checksum', async () => {
    const req = makeRequest({
      wallet_address: BAD_CHECKSUM_STELLAR,
      chain_type: 'STELLAR',
      is_primary: false,
    })
    const res = makeResponse()

    await runHandler(syncWalletHandler, req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: 'Invalid Stellar wallet address' }))
    expect(query).not.toHaveBeenCalled()
  })

  it('rejects a valid contract (C…) strkey, which is not an account', async () => {
    // Valid SEP-23 contract strkey — passes checksum but is not an Ed25519
    // public key, so it is not a Stellar account address.
    const req = makeRequest({
      wallet_address: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4',
      chain_type: 'STELLAR',
      is_primary: false,
    })
    const res = makeResponse()

    await runHandler(syncWalletHandler, req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: 'Invalid Stellar wallet address' }))
  })
})
