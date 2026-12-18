import { NextFunction, Response } from 'express'
import { AuthenticatedRequest } from '../../../middleware/auth.middleware'
import { findFeeSettlementForUser } from '../../../services/x402-settlement.service'
import { AuthError, NotFoundError, ValidationError } from '../../../utils/errors'

const PROOF_HASH_RE = /^[0-9a-f]{64}$/i

/**
 * GET /api/v1/payments/settlements/:proof_hash
 *
 * Settlement status of an x402 fee the caller paid, looked up by the hex
 * SHA-256 of the payment header they sent. A fee paid by another user answers
 * 404 exactly like an unknown hash.
 */
export async function getSettlementStatusHandler(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const ctx = req.context
    if (!ctx) throw new AuthError()

    const proofHash = String(req.params.proof_hash ?? '')
    if (!PROOF_HASH_RE.test(proofHash)) {
      throw new ValidationError('proof_hash must be a hex SHA-256 digest')
    }

    const settlement = await findFeeSettlementForUser(proofHash.toLowerCase(), ctx.uid)
    if (!settlement) throw new NotFoundError('Settlement not found')

    res.status(200).json(settlement)
  } catch (error) {
    next(error)
  }
}
