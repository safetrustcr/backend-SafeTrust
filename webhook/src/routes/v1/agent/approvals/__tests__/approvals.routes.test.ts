/**
 * Route tests for /api/v1/agent/approvals (issue #943).
 *
 * The database is faked in memory below, so these exercise the real route
 * handlers and the real `agent-approval.service` logic: the actor rules, the
 * 201/200 split, the decimal strings and the one-live-request-per-reservation
 * guarantee all come from production code, not from a mocked service.
 */
import express from 'express'
import request from 'supertest'

type ApprovalStatus = 'pending' | 'approved' | 'declined' | 'expired' | 'used'

interface ApprovalRow {
  id: string
  tenant_id: string
  user_id: string
  reservation_id: string
  agent_wallet: string | null
  deposit_amount: string
  remaining_amount: string
  total_amount: string
  asset_code: string
  status: ApprovalStatus
  expires_at: Date
  decided_at: Date | null
  created_at: Date
  updated_at: Date
}

interface ReservationRow {
  id: string
  tenant_id: string
  guest_id: string
  apartment_id: string
  total_amount: string
  asset_code: string
  status: string
  /** Amount already booked into the reservation's escrow. */
  booked_deposit: string | null
}

interface ApartmentRow {
  id: string
  name: string
  address: unknown
  image_url: string | null
  check_in: Date
  check_out: Date
}

function createFakeDb() {
  const state: {
    approvals: ApprovalRow[]
    reservations: ReservationRow[]
    apartments: Record<string, ApartmentRow>
    limits: {
      max_per_call: string
      session_budget: string
      max_deposit: string
      asset_code: string
      updated_at: Date
    }
  } = {
    approvals: [],
    reservations: [],
    apartments: {},
    limits: {
      max_per_call: '0.1000000',
      session_budget: '0.1500000',
      max_deposit: '200.0000000',
      asset_code: 'USDC',
      updated_at: new Date(),
    },
  }

  let sequence = 0
  // The routes validate `:id` as a UUID, so the fake hands out UUID-shaped ids.
  const nextId = (_prefix: string) =>
    `33333333-0000-4000-8000-${String(++sequence).padStart(12, '0')}`

  const isLive = (row: ApprovalRow) =>
    (row.status === 'pending' || row.status === 'approved') && row.expires_at.getTime() > Date.now()

  const expire = (predicate: (row: ApprovalRow) => boolean): number => {
    let count = 0
    for (const row of state.approvals) {
      if ((row.status === 'pending' || row.status === 'approved') && row.expires_at.getTime() <= Date.now() && predicate(row)) {
        row.status = 'expired'
        row.updated_at = new Date()
        count += 1
      }
    }
    return count
  }

  const detail = (row: ApprovalRow) => {
    const reservation = state.reservations.find((r) => r.id === row.reservation_id)
    const apartmentId = reservation?.apartment_id ?? 'apartment-missing'
    const apartment = state.apartments[apartmentId]
    return {
      ...row,
      apartment_id: apartmentId,
      apartment_name: apartment?.name ?? null,
      apartment_address: apartment?.address ?? null,
      image_url: apartment?.image_url ?? null,
      check_in_date: apartment?.check_in ?? new Date('2027-01-10T15:00:00Z'),
      check_out_date: apartment?.check_out ?? new Date('2027-01-13T11:00:00Z'),
    }
  }

  const query = jest.fn(async (rawSql: string, params: unknown[] = []) => {
    const sql = rawSql.replace(/\s+/g, ' ').toLowerCase()

    // assertDepositWithinLimit: canonical user id lookup.
    if (sql.includes('from safetrust.users')) {
      return { rows: [{ id: String(params[0]) }], rowCount: 1 }
    }

    // assertDepositWithinLimit: the caller's stored spending limits.
    if (sql.includes('from safetrust.agent_spending_limits')) {
      // Return the seeded row only for the caller; a lookup with any other id
      // must fall back to the platform defaults.
      if (String(params[0]) !== GUEST) {
        return { rows: [], rowCount: 0 }
      }
      return { rows: [{ ...state.limits }], rowCount: 1 }
    }

    // createApprovalRequest: lock and read the reservation.
    if (sql.includes('from safetrust.reservations r') && sql.includes('for update of r')) {
      const found = state.reservations.find(
        (r) => r.id === params[0] && r.tenant_id === params[1]
      )
      return {
        rows: found
          ? [
              {
                id: found.id,
                guest_id: found.guest_id,
                apartment_id: found.apartment_id,
                total_amount: found.total_amount,
                asset_code: found.asset_code,
                status: found.status,
                booked_deposit: found.booked_deposit,
              },
            ]
          : [],
        rowCount: found ? 1 : 0,
      }
    }

    // expireApprovalRequests (global or scoped) and the pre-read lapse.
    if (sql.includes("set status = 'expired'")) {
      const byReservation = sql.includes('reservation_id = $1')
      const count = expire((row) => !byReservation || row.reservation_id === params[0])
      return { rows: [], rowCount: count }
    }

    // claimApprovalForSubmit: approved + unexpired + right reservation.
    if (sql.includes("set status = 'used'")) {
      // /submit binds the XDR to the amount the guest approved, so the claim
      // has to hand the amount back, not just the id.
      if (!sql.includes('deposit_amount::text as amount')) {
        throw new Error('claim query must project deposit_amount::text AS amount')
      }
      const row = state.approvals.find(
        (a) =>
          a.reservation_id === params[0] &&
          a.tenant_id === params[1] &&
          a.status === 'approved' &&
          a.expires_at.getTime() > Date.now()
      )
      if (!row) return { rows: [], rowCount: 0 }
      row.status = 'used'
      row.updated_at = new Date()
      return { rows: [{ id: row.id, amount: row.deposit_amount }], rowCount: 1 }
    }

    // releaseApprovalClaim: used -> approved, still inside the window.
    if (sql.includes("set status = 'approved'")) {
      const row = state.approvals.find(
        (a) => a.id === params[0] && a.status === 'used' && a.expires_at.getTime() > Date.now()
      )
      if (!row) return { rows: [], rowCount: 0 }
      row.status = 'approved'
      row.updated_at = new Date()
      return { rows: [{ id: row.id }], rowCount: 1 }
    }

    // decideApproval: pending + unexpired + owned by the guest.
    if (sql.includes('set status = $1')) {
      const row = state.approvals.find(
        (a) =>
          a.id === params[1] &&
          a.tenant_id === params[2] &&
          a.user_id === params[3] &&
          a.status === 'pending' &&
          a.expires_at.getTime() > Date.now()
      )
      if (!row) return { rows: [], rowCount: 0 }
      row.status = params[0] as ApprovalStatus
      row.decided_at = new Date()
      row.updated_at = new Date()
      return { rows: [{ id: row.id, reservation_id: row.reservation_id, status: row.status }], rowCount: 1 }
    }

    // approvalRequiredDetails: the newest request for the reservation.
    if (sql.includes('select id, status') && sql.includes('order by created_at desc')) {
      const rows = state.approvals
        .filter((a) => a.reservation_id === params[0] && a.tenant_id === params[1])
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
      return { rows: rows.slice(0, 1).map((a) => ({ id: a.id, status: a.status })), rowCount: Math.min(rows.length, 1) }
    }

    // createApprovalRequest: an already-live request for this reservation.
    if (sql.includes('select id, status')) {
      const row = state.approvals.find(
        (a) => a.reservation_id === params[0] && isLive(a)
      )
      return {
        rows: row ? [{ id: row.id, status: row.status }] : [],
        rowCount: row ? 1 : 0,
      }
    }

    // createApprovalRequest: a funded request still inside its window.
    if (sql.includes("status = 'used'")) {
      const row = state.approvals.find(
        (a) =>
          a.reservation_id === params[0] &&
          a.status === 'used' &&
          a.expires_at.getTime() > Date.now()
      )
      return { rows: row ? [{ id: row.id }] : [], rowCount: row ? 1 : 0 }
    }

    // createApprovalRequest: snapshot the amounts from reservation + apartment.
    if (sql.includes('insert into safetrust.agent_approval_requests')) {
      const row: ApprovalRow = {
        id: nextId('approval'),
        tenant_id: String(params[0]),
        user_id: String(params[1]),
        reservation_id: String(params[2]),
        agent_wallet: (params[3] as string | null) ?? null,
        deposit_amount: String(params[4]),
        remaining_amount: String(params[5]),
        total_amount: String(params[6]),
        asset_code: String(params[7]),
        status: 'pending',
        expires_at: new Date(Date.now() + Number(params[8])),
        decided_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      }
      state.approvals.push(row)
      return { rows: [{ id: row.id }], rowCount: 1 }
    }

    // DETAIL_SELECT, by id or by guest.
    if (sql.includes('from safetrust.agent_approval_requests a')) {
      if (sql.includes('a.user_id = $1')) {
        const userId = params[0]
        const tenantId = params[1]
        const status = params.length === 4 ? params[2] : undefined
        const limit = Number(params[params.length - 1])
        const rows = state.approvals
          .filter((a) => a.user_id === userId && a.tenant_id === tenantId)
          .filter((a) => (status ? a.status === status : a.status === 'pending' || a.status === 'approved'))
          .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
          .slice(0, limit)
        return { rows: rows.map(detail), rowCount: rows.length }
      }
      const row = state.approvals.find((a) => a.id === params[0] && a.tenant_id === params[1])
      return { rows: row ? [detail(row)] : [], rowCount: row ? 1 : 0 }
    }

    throw new Error(`unexpected query: ${rawSql}`)
  })

  const withTransaction = jest.fn(
    async (callback: (client: { query: typeof query }) => Promise<unknown>) => callback({ query })
  )

  return { state, query, withTransaction }
}

const db = createFakeDb()

jest.mock('../../../../../db/pool', () => ({
  __esModule: true,
  default: { query: (...args: [string, unknown[]?]) => db.query(...args) },
  query: (sql: string, params?: unknown[]) => db.query(sql, params),
  withTransaction: (callback: (client: { query: unknown }) => Promise<unknown>) =>
    db.withTransaction(callback as never),
}))

import approvalsRouter from '../index'
import { errorHandler } from '../../../../../middleware/error-handler'
import { signInUid } from '../../../../../lib/stellar-wallet'
import { claimApprovalForSubmit } from '../../../../../services/agent-approval.service'

const TENANT = 'safetrust'
const GUEST = 'guest-alice'
const OTHER_GUEST = 'guest-bob'
const RESERVATION = '11111111-1111-4111-8111-111111111111'
const LAPSED_APPROVAL = '44444444-4444-4444-8444-444444444444'
const UNKNOWN_APPROVAL = '55555555-5555-4555-8555-555555555555'
const OTHER_RESERVATION = '22222222-2222-4222-8222-222222222222'

interface Session {
  uid: string
  actor: 'user' | 'agent'
  roles?: string[]
  agentWallet?: string
}

function app(session: Session | null) {
  const a = express()
  a.use(express.json())
  a.use((req, res, next) => {
    if (!session) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    ;(req as unknown as { context: unknown }).context = {
      uid: session.uid,
      tenantId: TENANT,
      roles: session.roles ?? ['guest'],
      actor: session.actor,
      ...(session.agentWallet ? { agentWallet: session.agentWallet } : {}),
    }
    next()
  })
  a.use('/api/v1/agent/approvals', approvalsRouter)
  a.use(errorHandler)
  return a
}

const agent = { uid: GUEST, actor: 'agent' as const, agentWallet: 'GAGENTWALLET' }
const guest = { uid: GUEST, actor: 'user' as const }

function seedReservation(overrides: Partial<ReservationRow> = {}) {
  db.state.reservations.push({
    id: RESERVATION,
    tenant_id: TENANT,
    guest_id: GUEST,
    apartment_id: 'apartment-1',
    total_amount: '150.0000000',
    asset_code: 'USDC',
    status: 'confirmed',
    booked_deposit: '45.0000000',
    ...overrides,
  })
}

describe('/api/v1/agent/approvals (issue #943)', () => {
  beforeEach(() => {
    db.state.approvals.length = 0
    db.state.reservations.length = 0
    db.state.apartments = {
      'apartment-1': {
        id: 'apartment-1',
        name: 'Villa Arenal Vista',
        address: { city: 'La Fortuna', region: 'Alajuela', country: 'CR' },
        image_url: null,
        check_in: new Date('2027-01-10T15:00:00Z'),
        check_out: new Date('2027-01-13T11:00:00Z'),
      },
    }
    db.state.limits = {
      max_per_call: '0.1000000',
      session_budget: '0.1500000',
      max_deposit: '200.0000000',
      asset_code: 'USDC',
      updated_at: new Date(),
    }
    db.query.mockClear()
    db.withTransaction.mockClear()
    seedReservation()
  })

  async function createRequest(session: Session = agent) {
    return request(app(session))
      .post('/api/v1/agent/approvals')
      .send({ reservation_id: RESERVATION })
  }

  describe('POST / - an agent asks the guest', () => {
    it('keeps a large total exact in the snapshot it stores and shows', async () => {
      // Regression: Number(...).toFixed(7) turned 10099999998.9900000 into
      // 10099999998.9899998. The quote allows totals this size, and the guest
      // approves exactly what is persisted, so the strings must not move.
      db.state.reservations.length = 0
      seedReservation({ total_amount: '10099999998.9900000', booked_deposit: '45.0000000' })

      const res = await createRequest()

      expect(res.status).toBe(201)
      expect(res.body.total).toBe('10099999998.9900000')
      expect(res.body.deposit).toBe('45.0000000')
      expect(res.body.remaining).toBe('10099999953.9900000')
      expect(db.state.approvals[0]?.total_amount).toBe('10099999998.9900000')
      expect(db.state.approvals[0]?.remaining_amount).toBe('10099999953.9900000')
    })

    it('creates the request from the reservation amounts, never from the body', async () => {
      const res = await request(app(agent))
        .post('/api/v1/agent/approvals')
        // A confused or hostile agent cannot talk the guest into a smaller
        // deposit: these fields are ignored.
        .send({ reservation_id: RESERVATION, deposit: '1', total: '1', status: 'approved' })

      expect(res.status).toBe(201)
      expect(res.body).toEqual({
        id: expect.any(String),
        status: 'pending',
        reservation_id: RESERVATION,
        apartment: {
          id: 'apartment-1',
          name: 'Villa Arenal Vista',
          location: 'La Fortuna, Alajuela',
          image_url: null,
        },
        check_in: '2027-01-10T15:00:00.000Z',
        check_out: '2027-01-13T11:00:00.000Z',
        deposit: '45.0000000',
        remaining: '105.0000000',
        total: '150.0000000',
        currency: 'USDC',
        expires_at: expect.any(String),
        created_at: expect.any(String),
      })
      expect(db.state.approvals).toHaveLength(1)
      expect(db.state.approvals[0].agent_wallet).toBe('GAGENTWALLET')
      // 15 minutes, no more.
      const ttl = db.state.approvals[0].expires_at.getTime() - Date.now()
      expect(ttl).toBeGreaterThan(14 * 60 * 1000)
      expect(ttl).toBeLessThanOrEqual(15 * 60 * 1000)
    })

    it('is idempotent: a retry returns the same live request with 200', async () => {
      const first = await createRequest()
      const second = await createRequest()

      expect(first.status).toBe(201)
      expect(second.status).toBe(200)
      expect(second.body.id).toBe(first.body.id)
      expect(db.state.approvals).toHaveLength(1)
    })

    it('refuses an agent on its own account, where nobody could answer', async () => {
      const wallet = 'GOWNWALLET'
      const res = await createRequest({ uid: signInUid('agent', wallet), actor: 'agent', agentWallet: wallet })

      expect(res.status).toBe(409)
      expect(res.body.code).toBe('approval_not_required')
      expect(db.state.approvals).toHaveLength(0)
    })

    it('refuses a user session: only an agent asks', async () => {
      const res = await createRequest(guest)

      expect(res.status).toBe(403)
      expect(res.body.code).toBe('agent_session_required')
      expect(db.state.approvals).toHaveLength(0)
    })

    it('refuses a deposit above the caller max_deposit before storing an approval', async () => {
      db.state.limits = { ...db.state.limits, max_deposit: '25.0000000' }

      const res = await createRequest()

      expect(res.status).toBe(403)
      expect(res.body.code).toBe('limit_exceeded')
      expect(res.body.limit).toBe('max_deposit')
      expect(db.state.approvals).toHaveLength(0)
    })

    it('refuses a reservation that belongs to another guest', async () => {
      seedReservation({ id: OTHER_RESERVATION, guest_id: OTHER_GUEST })

      const res = await request(app(agent))
        .post('/api/v1/agent/approvals')
        .send({ reservation_id: OTHER_RESERVATION })

      expect(res.status).toBe(403)
      expect(db.state.approvals).toHaveLength(0)
    })

    it('answers 404 for an unknown reservation', async () => {
      const res = await request(app(agent))
        .post('/api/v1/agent/approvals')
        .send({ reservation_id: OTHER_RESERVATION })

      expect(res.status).toBe(404)
    })

    it('rejects a body without a valid reservation_id', async () => {
      const res = await request(app(agent))
        .post('/api/v1/agent/approvals')
        .send({ reservation_id: 'not-a-uuid' })

      expect(res.status).toBe(400)
      expect(db.state.approvals).toHaveLength(0)
    })

    it('requires a session', async () => {
      const res = await createRequest(null as never)
      expect(res.status).toBe(401)
    })
  })

  describe('GET /:id - the agent polls, the guest reads', () => {
    it('returns the request to the agent that asked', async () => {
      const created = await createRequest()

      const res = await request(app(agent)).get(`/api/v1/agent/approvals/${created.body.id}`)

      expect(res.status).toBe(200)
      expect(res.body.id).toBe(created.body.id)
      expect(res.body.status).toBe('pending')
      expect(res.body.deposit).toBe('45.0000000')
    })

    it('returns the request to its owner', async () => {
      const created = await createRequest()

      const res = await request(app(guest)).get(`/api/v1/agent/approvals/${created.body.id}`)

      expect(res.status).toBe(200)
      expect(res.body.id).toBe(created.body.id)
    })

    it("refuses another guest's request", async () => {
      const created = await createRequest()

      const res = await request(app({ uid: OTHER_GUEST, actor: 'user' })).get(
        `/api/v1/agent/approvals/${created.body.id}`
      )

      expect(res.status).toBe(403)
    })

    it('answers 404 for an unknown id', async () => {
      const res = await request(app(agent)).get(`/api/v1/agent/approvals/${UNKNOWN_APPROVAL}`)
      expect(res.status).toBe(404)
    })

    it('rejects a malformed id before it reaches the database', async () => {
      const res = await request(app(agent)).get('/api/v1/agent/approvals/not-a-uuid')

      expect(res.status).toBe(400)
      expect(res.body.error).toBe('validation_failed')
      expect(db.query).not.toHaveBeenCalled()
    })

    it('reports a lapsed request as expired instead of pending', async () => {
      db.state.approvals.push({
        id: LAPSED_APPROVAL,
        tenant_id: TENANT,
        user_id: GUEST,
        reservation_id: RESERVATION,
        agent_wallet: 'GAGENTWALLET',
        deposit_amount: '45.0000000',
        remaining_amount: '105.0000000',
        total_amount: '150.0000000',
        asset_code: 'USDC',
        status: 'pending',
        expires_at: new Date(Date.now() - 1000),
        decided_at: null,
        created_at: new Date(Date.now() - 16 * 60 * 1000),
        updated_at: new Date(Date.now() - 16 * 60 * 1000),
      })

      const res = await request(app(agent)).get(`/api/v1/agent/approvals/${LAPSED_APPROVAL}`)

      expect(res.status).toBe(200)
      expect(res.body.status).toBe('expired')
    })
  })

  describe('GET / - the guest lists their own requests', () => {
    it('lists the live requests for the website approvals page', async () => {
      const created = await createRequest()

      const res = await request(app(guest)).get('/api/v1/agent/approvals')

      expect(res.status).toBe(200)
      expect(res.body.approvals).toHaveLength(1)
      expect(res.body.approvals[0].id).toBe(created.body.id)
      expect(res.body.approvals[0].deposit).toBe('45.0000000')
    })

    it('filters by status', async () => {
      const created = await createRequest()
      await request(app(guest)).post(`/api/v1/agent/approvals/${created.body.id}/approve`).send({})

      const approved = await request(app(guest)).get('/api/v1/agent/approvals?status=approved')
      const pending = await request(app(guest)).get('/api/v1/agent/approvals?status=pending')

      expect(approved.status).toBe(200)
      expect(approved.body.approvals).toHaveLength(1)
      expect(pending.body.approvals).toHaveLength(0)
    })

    it('does not show another guest the request', async () => {
      await createRequest()

      const res = await request(app({ uid: OTHER_GUEST, actor: 'user' })).get(
        '/api/v1/agent/approvals'
      )

      expect(res.status).toBe(200)
      expect(res.body.approvals).toHaveLength(0)
    })

    it('refuses an agent session', async () => {
      const res = await request(app(agent)).get('/api/v1/agent/approvals')

      expect(res.status).toBe(403)
      expect(res.body.code).toBe('user_session_required')
    })

    it('rejects an unknown status filter with 400', async () => {
      const res = await request(app(guest)).get('/api/v1/agent/approvals?status=whatever')

      expect(res.status).toBe(400)
    })
  })

  describe('POST /:id/approve and /decline - the guest decides', () => {
    it('rejects a malformed id on both decisions', async () => {
      for (const action of ['approve', 'decline']) {
        const res = await request(app(guest))
          .post(`/api/v1/agent/approvals/not-a-uuid/${action}`)
          .send({})

        expect(res.status).toBe(400)
        expect(res.body.error).toBe('validation_failed')
      }
      expect(db.query).not.toHaveBeenCalled()
    })

    it('moves pending to approved', async () => {
      const created = await createRequest()

      const res = await request(app(guest))
        .post(`/api/v1/agent/approvals/${created.body.id}/approve`)
        .send({})

      expect(res.status).toBe(200)
      expect(res.body.status).toBe('approved')
      expect(res.body.decided_at).toEqual(expect.any(String))
    })

    it('moves pending to declined', async () => {
      const created = await createRequest()

      const res = await request(app(guest))
        .post(`/api/v1/agent/approvals/${created.body.id}/decline`)
        .send({ note: 'too much' })

      expect(res.status).toBe(200)
      expect(res.body.status).toBe('declined')
    })

    it('refuses an agent session even when it holds the guest token', async () => {
      const created = await createRequest()

      const approve = await request(app(agent))
        .post(`/api/v1/agent/approvals/${created.body.id}/approve`)
        .send({})
      const decline = await request(app(agent))
        .post(`/api/v1/agent/approvals/${created.body.id}/decline`)
        .send({})

      expect(approve.status).toBe(403)
      expect(approve.body.code).toBe('user_session_required')
      expect(decline.status).toBe(403)
      expect(db.state.approvals[0].status).toBe('pending')
    })

    it('answers 409 for a request that was already answered', async () => {
      const created = await createRequest()
      await request(app(guest)).post(`/api/v1/agent/approvals/${created.body.id}/approve`).send({})

      const res = await request(app(guest))
        .post(`/api/v1/agent/approvals/${created.body.id}/decline`)
        .send({})

      expect(res.status).toBe(409)
      expect(res.body.code).toBe('approval_not_pending')
    })

    it('answers 409 for a lapsed request', async () => {
      db.state.approvals.push({
        id: LAPSED_APPROVAL,
        tenant_id: TENANT,
        user_id: GUEST,
        reservation_id: RESERVATION,
        agent_wallet: null,
        deposit_amount: '45.0000000',
        remaining_amount: '105.0000000',
        total_amount: '150.0000000',
        asset_code: 'USDC',
        status: 'pending',
        expires_at: new Date(Date.now() - 1000),
        decided_at: null,
        created_at: new Date(Date.now() - 16 * 60 * 1000),
        updated_at: new Date(Date.now() - 16 * 60 * 1000),
      })

      const res = await request(app(guest))
        .post(`/api/v1/agent/approvals/${LAPSED_APPROVAL}/approve`)
        .send({})

      expect(res.status).toBe(409)
      expect(res.body.code).toBe('approval_expired')
    })

    it("answers 404 for another guest's request", async () => {
      const created = await createRequest()

      const res = await request(app({ uid: OTHER_GUEST, actor: 'user' }))
        .post(`/api/v1/agent/approvals/${created.body.id}/approve`)
        .send({})

      expect(res.status).toBe(404)
    })
  })

  describe('the acceptance scenario: submit is gated on the approval', () => {
    it('refuses, then works exactly once after the guest approves', async () => {
      // 1. No request yet: the agent cannot submit.
      const refusedEarly = await claimApprovalForSubmit({
        reservationId: RESERVATION,
        tenantId: TENANT,
      }).catch((error) => error)
      expect(refusedEarly.statusCode).toBe(403)
      expect(refusedEarly.code).toBe('approval_required')
      expect(refusedEarly.details).toEqual({ approval_status: 'none' })

      // 2. The agent asks; the guest has not answered yet.
      const created = await createRequest()
      const refusedPending = await claimApprovalForSubmit({
        reservationId: RESERVATION,
        tenantId: TENANT,
      }).catch((error) => error)
      expect(refusedPending.statusCode).toBe(403)
      expect(refusedPending.details).toEqual({
        approval_id: created.body.id,
        approval_status: 'pending',
      })

      // 3. The guest approves.
      await request(app(guest))
        .post(`/api/v1/agent/approvals/${created.body.id}/approve`)
        .send({})

      // 4. The first submit claims it.
      const claim = await claimApprovalForSubmit({
        reservationId: RESERVATION,
        tenantId: TENANT,
      })
      expect(claim).toEqual({ approvalId: created.body.id, amount: '45.0000000' })

      // 5. The approval is spent: a second submit is refused.
      const refusedAgain = await claimApprovalForSubmit({
        reservationId: RESERVATION,
        tenantId: TENANT,
      }).catch((error) => error)
      expect(refusedAgain.statusCode).toBe(403)
      expect(refusedAgain.details).toEqual({
        approval_id: created.body.id,
        approval_status: 'used',
      })
    })

    it('a declined request blocks submit', async () => {
      const created = await createRequest()
      await request(app(guest))
        .post(`/api/v1/agent/approvals/${created.body.id}/decline`)
        .send({})

      const refused = await claimApprovalForSubmit({
        reservationId: RESERVATION,
        tenantId: TENANT,
      }).catch((error) => error)

      expect(refused.statusCode).toBe(403)
      expect(refused.details.approval_status).toBe('declined')
    })

    it('an expired approval blocks submit', async () => {
      db.state.approvals.push({
        id: LAPSED_APPROVAL,
        tenant_id: TENANT,
        user_id: GUEST,
        reservation_id: RESERVATION,
        agent_wallet: null,
        deposit_amount: '45.0000000',
        remaining_amount: '105.0000000',
        total_amount: '150.0000000',
        asset_code: 'USDC',
        status: 'approved',
        expires_at: new Date(Date.now() - 1000),
        decided_at: new Date(Date.now() - 60 * 1000),
        created_at: new Date(Date.now() - 16 * 60 * 1000),
        updated_at: new Date(Date.now() - 16 * 60 * 1000),
      })

      const refused = await claimApprovalForSubmit({
        reservationId: RESERVATION,
        tenantId: TENANT,
      }).catch((error) => error)

      expect(refused.statusCode).toBe(403)
      expect(refused.code).toBe('approval_required')
    })

    it('lets the agent ask again after a decline, without a duplicate live row', async () => {
      const created = await createRequest()
      await request(app(guest))
        .post(`/api/v1/agent/approvals/${created.body.id}/decline`)
        .send({})

      const second = await createRequest()

      expect(second.status).toBe(201)
      expect(second.body.id).not.toBe(created.body.id)
      const live = db.state.approvals.filter(
        (a) => a.status === 'pending' || a.status === 'approved'
      )
      expect(live).toHaveLength(1)
    })
  })
})
