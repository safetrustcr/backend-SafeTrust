import { RequestHandler, Router } from 'express'
import { requireRole } from '../../middleware/require-role'
import { requireActor } from '../../middleware/require-actor'
import {
  agentChallengeHandler,
  linkAgentWalletHandler,
  listAgentWalletsHandler,
  revokeAgentWalletHandler,
} from '../auth/agent-wallets.handler'

const router = Router()

router.post('/wallets/challenge', requireRole(['guest', 'host', 'admin']), requireActor('user'), agentChallengeHandler as RequestHandler)
router.post('/wallets', requireRole(['guest', 'host', 'admin']), requireActor('user'), linkAgentWalletHandler as RequestHandler)
router.get('/wallets', requireRole(['guest', 'host', 'admin']), requireActor('user'), listAgentWalletsHandler as RequestHandler)
router.delete('/wallets/:id', requireRole(['guest', 'host', 'admin']), requireActor('user'), revokeAgentWalletHandler as unknown as RequestHandler)

export default router
