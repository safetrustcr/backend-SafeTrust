import { NextFunction, Request, Response } from 'express'

export function requireActor(actor: 'user' | 'agent') {
  return (req: Request & { context?: { actor?: 'user' | 'agent' } }, res: Response, next: NextFunction) => {
    if (req.context?.actor !== actor) {
      return res.status(403).json({ error: 'Forbidden', message: 'Actor is not permitted for this operation' })
    }
    return next()
  }
}

export const AGENT_ALLOWED_ROUTES = Object.freeze([
  'GET:/api/v1/properties',
  'POST:/api/v1/properties/:id/check',
  'POST:/api/v1/bookings/hold',
  'POST:/api/v1/bookings',
  'POST:/api/v1/bookings/:id/submit',
  'GET:/api/v1/bookings',
  'GET:/api/v1/bookings/:id',
  'GET:/api/v1/agent/wallets',
  'POST:/api/v1/agent/wallets/challenge',
  'POST:/api/v1/agent/wallets',
  'DELETE:/api/v1/agent/wallets/:id',
])
