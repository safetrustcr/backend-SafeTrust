import { RequestHandler, Router } from 'express'
import { requireRole } from '../../middleware/require-role'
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

router.post('/sync-wallet', requireRole(['guest', 'host', 'admin']), syncWalletHandler as RequestHandler)
router.post('/sync-user', requireRole(['guest', 'host', 'admin']), syncUserHandler as RequestHandler)
router.get('/me', meHandler as RequestHandler)
router.post('/wallet/challenge', requireRole(['guest', 'host', 'admin']), createWalletChallengeHandler as RequestHandler)
router.post('/wallet/verify', requireRole(['guest', 'host', 'admin']), verifyWalletChallengeHandler as RequestHandler)
router.get('/wallets', listWalletsHandler as RequestHandler)
router.delete('/wallets/:address', requireRole(['guest', 'host', 'admin']), unlinkWalletHandler as RequestHandler)
router.post('/wallets/:address/primary', requireRole(['guest', 'host', 'admin']), setPrimaryWalletHandler as RequestHandler)

export default router
