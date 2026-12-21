import { Router } from 'express'
import { agentActivityHandler } from './activity.handler'

const router = Router()

router.get('/activity', (req, res, next) => {
  if (!req.context) {
    res.status(401).json({ error: 'Unauthorized', message: 'Authentication required' })
    return
  }
  if (req.context.actor !== 'user') {
    res.status(403).json({ error: 'Forbidden', message: 'User session required' })
    return
  }
  void agentActivityHandler(req, res, next)
})

export default router
