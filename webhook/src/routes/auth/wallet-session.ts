import { Router } from 'express'
import { walletSessionRateLimit } from '../../middleware/rate-limit'
import { validate } from '../../middleware/validate'
import { createWalletChallengeSchema, verifyWalletSessionSchema } from '../../validation'
import {
  createWalletSessionChallengeHandler,
  verifyWalletSessionHandler,
} from './wallet-session.handler'

const router = Router()

router.post(
  '/challenge',
  walletSessionRateLimit,
  validate(createWalletChallengeSchema),
  createWalletSessionChallengeHandler
)
router.post(
  '/verify',
  walletSessionRateLimit,
  validate(verifyWalletSessionSchema),
  verifyWalletSessionHandler
)

export default router
