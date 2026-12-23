import { Request, Response } from 'express'
import { logger } from '../../../middleware/logger'
import { verifyPropertyDetails } from '../../../services/agent-services.service'
import { AppError, NotFoundError } from '../../../utils/errors'

export async function getPropertyVerificationHandler(
  req: Request<{ id: string }>,
  res: Response
): Promise<Response> {
  try {
    const verification = await verifyPropertyDetails(req.params.id)
    return res.status(200).json(verification)
  } catch (error) {
    logger.error('agent_services.verification.failed', { error })
    if (error instanceof NotFoundError) throw error
    throw new AppError('Failed to verify property details', 500)
  }
}
