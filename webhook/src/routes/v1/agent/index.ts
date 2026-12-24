import { Router } from 'express'
import { agentActivityHandler } from './activity.handler'
import { AuthError, ForbiddenError } from '../../../utils/errors'

const router = Router()

router.get('/activity', (req, res, next) => {
  if (!req.context) {
    next(new AuthError('Authentication required'))
    return
  }
  if (req.context.actor !== 'user') {
    next(new ForbiddenError('User session required'))
    return
  }
  void agentActivityHandler(req, res, next)
})

export default router
