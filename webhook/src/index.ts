import 'dotenv/config'
import { initializeFirebaseAdmin } from './config/firebase-admin'
import { validateStellarConfig } from './config/stellar'
import { logger } from './middleware/logger'

try {
  initializeFirebaseAdmin()
} catch (error) {
  logger.error('server.firebase_admin.initialization_failed', { error })
  process.exit(1)
}

const stellarValidation = validateStellarConfig()
if (!stellarValidation.valid) {
  for (const err of stellarValidation.errors) {
    logger.error('server.stellar_config.invalid', { error: err })
  }
  process.exit(1)
}

import './server'
