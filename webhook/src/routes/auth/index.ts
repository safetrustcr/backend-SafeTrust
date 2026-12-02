import { RequestHandler, Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import { requireRole } from '../../middleware/require-role'
import { validate } from '../../middleware/validate'
import {
  createWalletChallengeSchema,
  emptyBodySchema,
  syncWalletSchema,
  verifyWalletChallengeSchema,
} from '../../validation'
import { meHandler } from './me.handler'
import { syncUserHandler } from './sync-user.handler'
import { syncWalletHandler } from './sync-wallet.handler'
import {
  createWalletChallengeHandler,
  verifyWalletChallengeHandler,
} from './wallet-challenge.handler'
import {
  listWalletsHandler,
  setPrimaryWalletHandler,
  unlinkWalletHandler,
} from './wallets.handler'

const router = Router()
const walletChallengeRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'TOO_MANY_REQUESTS' },
})

router.post(
  '/sync-wallet',
  requireRole(['guest', 'host', 'admin']),
  validate(syncWalletSchema),
  syncWalletHandler as RequestHandler
)
router.post(
  '/sync-user',
  requireRole(['guest', 'host', 'admin']),
  validate(emptyBodySchema),
  syncUserHandler as RequestHandler
)
router.get('/me', meHandler as RequestHandler)
router.post(
  '/wallet/challenge',
  walletChallengeRateLimit,
  requireRole(['guest', 'host', 'admin']),
  validate(createWalletChallengeSchema),
  createWalletChallengeHandler as RequestHandler
)
router.post(
  '/wallet/verify',
  walletChallengeRateLimit,
  requireRole(['guest', 'host', 'admin']),
  validate(verifyWalletChallengeSchema),
  verifyWalletChallengeHandler as RequestHandler
)
router.get('/wallets', listWalletsHandler as RequestHandler)
router.delete('/wallets/:address', requireRole(['guest', 'host', 'admin']), unlinkWalletHandler as RequestHandler)
router.post('/wallets/:address/primary', requireRole(['guest', 'host', 'admin']), setPrimaryWalletHandler as RequestHandler)

export default router
