import express, { RequestHandler } from 'express'

import { authMiddleware } from '../middleware/auth.middleware'
import { apiRateLimit, apiRouteIpRateLimit, authRateLimit, publicRateLimit } from '../middleware/rate-limit'

import { getTransitionTable } from '../lib/escrow-transitions'

// ── Routes ────────────────────────────────────────────────────────────────────
import initializeRoute from './escrows/initialize.route'
import confirmTransactionRoute from './escrows/confirm-transaction.route'

import healthRoutes from './health.route'
import authRoutes from './auth'
import walletSessionRoutes from './auth/wallet-session'
import apartmentRoutes from './apartments'
import bidRequestsRoute from './bid-requests'
import reservationsRoute from './reservations'
import mppInternalRoute from './mpp-internal.route'
import escrowClaimsRoute from './escrow-claims'
import v1BookingsRoute from './v1/bookings'
import v1PropertiesRoute from './v1/properties'
import agentWalletRoutes from './v1/agent-wallets'
import v1AgentRoute from './v1/agent'
import v1PaymentsRoute from './v1/payments'
import v1AgentApprovalsRoute from './v1/agent/approvals'
import v1AgentServicesRoute from './v1/agent-services'

const router = express.Router()

// ── 1. Dependency readiness check (public) ────────────────────────────────────
router.use(healthRoutes)

// ── MPP signed internal data lookups ─────────────────────────────────────────
router.use('/internal/mpp', mppInternalRoute)

// ── 2. Escrows / x402 booking entrypoint ──────────────────────────────────────
router.use(initializeRoute)

// ── 3. Optional-session & paid agent service routes ───────────────────────────
router.use('/api/v1/properties', v1PropertiesRoute)
router.use('/api/v1/agent-services', v1AgentServicesRoute)

// Apartment reads are optionally x402-paid; writes enforce auth in their router.
router.use('/api/apartments', publicRateLimit, apartmentRoutes)

// Sign-in with only a Stellar wallet (issue #923): no session exists yet, so it
// is mounted before the /api authentication boundary.
router.use('/api/auth/wallet-session', walletSessionRoutes)

// ── 4. Authenticated routes (Firebase auth required) ──────────────────────────
router.use('/api', apiRouteIpRateLimit, authMiddleware as unknown as RequestHandler, apiRateLimit)
router.use('/api/auth', authRateLimit)
router.use('/api/auth',         authRoutes)
router.use('/api/bid-requests', bidRequestsRoute)
router.use('/api/reservations', reservationsRoute)
router.use('/api/escrow-claims', escrowClaimsRoute)
router.use('/api/v1/bookings', v1BookingsRoute)
router.use('/api/v1/agent', agentWalletRoutes)
router.use('/api/v1/agent', v1AgentRoute)
router.use('/api/v1/payments', v1PaymentsRoute)
// Agent deposit approvals (issue #943): the guest answers what an agent asked.
router.use('/api/v1/agent/approvals', v1AgentApprovalsRoute)
router.use(confirmTransactionRoute)

export default router