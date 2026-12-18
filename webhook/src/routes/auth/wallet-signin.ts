import { RequestHandler, Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import { validate } from '../../middleware/validate'
import {
  createWalletChallengeSchema,
  verifyWalletChallengeSchema,
} from '../../validation'
import {
  createWalletSignInChallengeHandler,
  verifyWalletSignInHandler,
} from './wallet-signin.handler'

/**
 * Wallet-only sign-in for agents: challenge + verify with no Firebase session.
 * Mounted before the `/api` auth boundary in `routes/index.ts`.
 */
const router = Router()

const walletSignInRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'TOO_MANY_REQUESTS' },
})

router.post(
  '/challenge',
  walletSignInRateLimit,
  validate(createWalletChallengeSchema),
  createWalletSignInChallengeHandler as unknown as RequestHandler
)
router.post(
  '/verify',
  walletSignInRateLimit,
  validate(verifyWalletChallengeSchema),
  verifyWalletSignInHandler as unknown as RequestHandler
)

export default router
