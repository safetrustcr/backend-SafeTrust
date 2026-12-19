import express, { Application, Request, Response, NextFunction } from 'express'
import cors from 'cors'
import morgan from 'morgan'
import helmet from 'helmet'
import dotenv from 'dotenv'
dotenv.config()

if (process.env.MPP_ENABLED !== undefined &&
    process.env.MPP_ENABLED !== 'true' &&
    process.env.MPP_ENABLED !== 'false') {
  throw new Error('MPP_ENABLED must be either true or false')
}

if (process.env.MPP_ENABLED === 'true') {
  const secret = process.env.MPP_INTERNAL_SECRET
  if (
    !secret ||
    secret.length < 32 ||
    /placeholder|your[-_ ]|replace|change[-_ ]?me|example|<|>/i.test(secret)
  ) {
    throw new Error('MPP_INTERNAL_SECRET must be set to a non-placeholder value of at least 32 characters')
  }
}

import routes from './routes'
import reconciliationRoutes from './routes/reconciliation/sync-escrows.route'

const app: Application = express()

// ── Security headers FIRST — before any route mounts ─────────────────────────
app.use(helmet())
app.use(helmet.noSniff())
app.use(helmet.frameguard({ action: 'deny' }))
app.use(helmet.hsts({
  maxAge: 31_536_000,
  includeSubDomains: true,
  preload: true,
}))

// ── Core middleware ───────────────────────────────────────────────────────────
app.use(cors())
app.use(morgan('dev'))
app.use(express.json({
  verify: (req: any, _res, buf) => {
    req.rawBody = buf
  }
}))

// ── Routes ────────────────────────────────────────────────────────────────────
app.use('/', routes)
app.use('/reconciliation', reconciliationRoutes)

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/health', (_req: Request, res: Response) => {
  res.status(200).json({ status: 'ok' })
})

// ── Global error handler ──────────────────────────────────────────────────────
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err.stack)
  res.status(500).json({ error: 'Internal Server Error' })
})

export default app
