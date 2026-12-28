import { Request, Response } from 'express'
import { logger } from '../../../middleware/logger'
import { checkBookingConditions } from '../../../services/agent-services.service'
import { AppError, NotFoundError } from '../../../utils/errors'
import { propertyAvailabilityQuerySchema } from '../../../validation'

export async function getBookingConditionsHandler(
  req: Request<{ id: string }>,
  res: Response
): Promise<Response> {
  const { check_in, check_out, guests } = propertyAvailabilityQuerySchema.parse(req.query)

  try {
    const conditions = await checkBookingConditions({
      propertyId: req.params.id,
      checkIn: check_in,
      checkOut: check_out,
      guests,
    })
    return res.status(200).json(conditions)
  } catch (error) {
    logger.error('agent_services.booking_conditions.failed', { error })
    if (error instanceof NotFoundError) throw error
    throw new AppError('Failed to check booking conditions', 500)
  }
}
