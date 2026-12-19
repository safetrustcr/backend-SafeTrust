import { RequestHandler, Router } from 'express'
import { requireRole } from '../../middleware/require-role'
import {
  agentChallengeHandler,
  linkAgentWalletHandler,
  listAgentWalletsHandler,
  revokeAgentWalletHandler,
} from '../auth/agent-wallets.handler'

const router = Router()

router.post('/wallets/challenge', requireRole(['guest', 'host', 'admin']), agentChallengeHandler as RequestHandler)
router.post('/wallets', requireRole(['guest', 'host', 'admin']), linkAgentWalletHandler as RequestHandler)
router.get('/wallets', requireRole(['guest', 'host', 'admin']), listAgentWalletsHandler as RequestHandler)
router.delete('/wallets/:id', requireRole(['guest', 'host', 'admin']), revokeAgentWalletHandler as RequestHandler)

export default router
