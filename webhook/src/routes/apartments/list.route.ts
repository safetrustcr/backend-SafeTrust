import { Router, type RequestHandler } from 'express'
import { authMiddleware } from '../../middleware/auth.middleware'
import { requireX402Payment } from '../../middleware/x402-payment.middleware'
import { listApartments, createApartment, getApartmentById } from './list.handler'

const router = Router()
const x402Middleware = requireX402Payment(0.005)

const requireX402OrAuth: RequestHandler = (req, res, next) => {
  const hasX402Header =
    req.headers['x-payment'] !== undefined ||
    req.headers['x-payment-protocol'] !== undefined ||
    req.headers['x-payment-required'] !== undefined

  if (process.env.X402_ENABLED === 'true' || hasX402Header) {
    return x402Middleware(req, res, next)
  }
  return authMiddleware(req, res, next)
}

router.get('/', requireX402OrAuth, listApartments)
router.post('/', authMiddleware, createApartment)
router.get('/:id', requireX402OrAuth, getApartmentById)

export default router
