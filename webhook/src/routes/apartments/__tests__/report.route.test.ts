jest.mock('../../../middleware/auth.middleware', () => {
  const passThrough = (_req: unknown, _res: unknown, next: (error?: Error) => void) => next()
  return {
    authMiddleware: passThrough,
    optionalAuthMiddleware: passThrough,
  }
})

import express from 'express'
import request from 'supertest'
import apartmentsRouter from '../index'

jest.mock('../report.handler', () => ({
  createReportHandler: (_req: import('express').Request, res: import('express').Response) =>
    res.status(201).end(),
}))

describe('apartment report route rate limiting', () => {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.context = { uid: 'report-user', tenantId: 'safetrust', roles: ['guest'] }
    next()
  })
  app.use('/api/apartments', apartmentsRouter)

  it('rejects report requests after the per-IP limit', async () => {
    const reportPath = '/api/apartments/00000000-0000-4000-8000-000000000001/reports'
    const reportResponses = await Promise.all(
      Array.from({ length: 30 }, () =>
        request(app)
          .post(reportPath)
          .send({
            category: 'other',
            details: 'This listing has inaccurate information.',
            clientOpId: '00000000-0000-0000-0000-000000000001',
          })
      )
    )
    expect(reportResponses.every((response) => response.status === 201)).toBe(true)

    const response = await request(app)
      .post(reportPath)
      .send({
        category: 'other',
        details: 'This listing has inaccurate information.',
        clientOpId: '00000000-0000-0000-0000-000000000001',
      })

    expect(response.status).toBe(429)
  })
})
