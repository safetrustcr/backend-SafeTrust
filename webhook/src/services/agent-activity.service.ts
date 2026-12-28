import db from '../db/pool'
import { resolveStellarNetwork } from '../config/x402'
import type { QueryResultRow } from 'pg'

export type AgentActivityProtocol = 'x402' | 'mpp'

export interface AgentActivityPayment {
  id: string
  kind: string
  protocol: AgentActivityProtocol
  amount: string
  status: string
  tx_hash: string | null
  apartment_name: string | null
  reservation_id: string | null
  created_at: string | Date
}

export interface AgentActivityApproval {
  id: string
  status: string
  reservation_id: string
  apartment: {
    id: string
    name: string
    location: string | null
    image_url: string | null
  }
  check_in: string | Date
  check_out: string | Date
  deposit: string
  remaining: string
  total: string
  currency: string
  expires_at: string | Date
  created_at: string | Date
}

export interface AgentActivity {
  wallet: { address: string; network: string } | null
  budget: {
    spent: string
    limit: string
    currency: 'USDC'
    window: 'last_session'
  }
  payments: AgentActivityPayment[]
  approvals: AgentActivityApproval[]
  next_cursor: string | null
}

export interface AgentActivityCursor {
  createdAt: string
  id: string
  protocol: AgentActivityProtocol
}

interface AgentActivityQueryRow extends QueryResultRow {
  wallet_address: string | null
  budget_spent: string
  budget_limit: string
  payments: AgentActivityPayment[]
  has_more: boolean
  approvals: AgentActivityApproval[]
}

const ACTIVITY_QUERY = `
WITH
wallet_candidates AS (
  SELECT h.agent_wallet AS address, h.created_at, 0 AS source_priority
    FROM safetrust.booking_holds h
   WHERE h.user_id = $1 AND h.tenant_id = $2
     AND h.created_via = 'agent' AND h.agent_wallet IS NOT NULL
  UNION ALL
  SELECT r.agent_wallet AS address, r.created_at, 0 AS source_priority
    FROM safetrust.reservations r
   WHERE r.guest_id = $1 AND r.tenant_id = $2
     AND r.created_via = 'agent' AND r.agent_wallet IS NOT NULL
  UNION ALL
  SELECT w.wallet_address AS address, w.created_at,
         CASE WHEN w.is_primary THEN 1 ELSE 2 END AS source_priority
    FROM safetrust.user_wallets w
   WHERE w.user_id = $1 AND w.chain_type = 'STELLAR'
),
wallet AS (
  SELECT address
    FROM wallet_candidates
   ORDER BY created_at DESC, source_priority ASC
   LIMIT 1
),
payment_sources AS (
  SELECT s.id,
         s.purpose AS kind,
         COALESCE(s.protocol, 'x402')::text AS protocol,
         s.amount_usdc AS amount,
         CASE
           WHEN s.purpose = 'hold_fee' AND h.status IN ('released', 'expired')
             THEN 'released'
           ELSE s.status
         END AS status,
         s.tx_hash,
         COALESCE(a.name, '') AS apartment_name,
         s.reservation_id,
         s.created_at
    FROM safetrust.x402_settlements s
    LEFT JOIN safetrust.booking_holds h
      ON h.id = s.hold_id
     AND h.user_id = s.user_id
     AND h.tenant_id = s.tenant_id
    LEFT JOIN safetrust.reservations r
      ON r.id = s.reservation_id
     AND r.guest_id = s.user_id
     AND r.tenant_id = s.tenant_id
    LEFT JOIN safetrust.apartments a
      ON a.id = COALESCE(r.apartment_id, h.apartment_id)
   WHERE s.user_id = $1 AND s.tenant_id = $2
  UNION ALL
  SELECT m.id,
         COALESCE(NULLIF(m.metadata ->> 'purpose', ''), m.service) AS kind,
         'mpp'::text AS protocol,
         m.amount AS amount,
         CASE WHEN m.status = 'failed' THEN 'failed' ELSE 'settled' END AS status,
         m.tx_hash,
         ''::text AS apartment_name,
         m.reservation_id,
         m.recorded_at AS created_at
    FROM safetrust.mpp_settlements m
   WHERE m.user_id = $1 AND m.tenant_id = $2
),
activity_with_gap AS (
  SELECT p.*,
         LAG(p.created_at) OVER (
           ORDER BY p.created_at DESC, p.id DESC, p.protocol DESC
         ) AS newer_created_at
    FROM payment_sources p
),
activity_sessions AS (
  SELECT p.*,
         SUM(
           CASE
             WHEN p.newer_created_at IS NOT NULL
              AND p.newer_created_at - p.created_at > INTERVAL '2 hours'
               THEN 1
             ELSE 0
           END
         ) OVER (
           ORDER BY p.created_at DESC, p.id DESC, p.protocol DESC
           ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
         ) AS session_group
    FROM activity_with_gap p
),
latest_session AS (
  SELECT MIN(created_at) AS started_at
    FROM activity_sessions
   WHERE session_group = 0
),
budget AS (
  SELECT COALESCE(
           SUM(p.amount) FILTER (
             WHERE p.status <> 'failed'
               AND l.started_at IS NOT NULL
               AND p.created_at >= l.started_at
           ),
           0
         )::numeric(20, 7)::text AS spent
    FROM payment_sources p
    CROSS JOIN latest_session l
),
filtered_payments AS (
  SELECT p.*
    FROM payment_sources p
   WHERE ($7::text IS NULL OR p.status = $7)
     AND (
       $4::timestamptz IS NULL
       OR (p.created_at, p.id, p.protocol)
          < ($4::timestamptz, $5::uuid, $6::text)
     )
),
paginated AS (
  SELECT p.*,
         ROW_NUMBER() OVER (
           ORDER BY p.created_at DESC, p.id DESC, p.protocol DESC
         ) AS page_rank
    FROM filtered_payments p
   ORDER BY p.created_at DESC, p.id DESC, p.protocol DESC
   LIMIT $3 + 1
),
page AS (
  SELECT p.*
    FROM paginated p
   WHERE p.page_rank <= $3
),
approvals AS (
  SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'id', ar.id,
               'status', ar.status,
               'reservation_id', ar.reservation_id,
               'apartment', jsonb_build_object(
                 'id', a.id,
                 'name', a.name,
                 'location', a.address ->> 'location',
                 'image_url', image.image_url
               ),
               'check_in', r.check_in_date,
               'check_out', r.check_out_date,
               'deposit', ar.deposit_amount::text,
               'remaining', ar.remaining_amount::text,
               'total', ar.total_amount::text,
               'currency', ar.asset_code,
               'expires_at', ar.expires_at,
               'created_at', ar.created_at
             )
             ORDER BY ar.created_at DESC, ar.id DESC
           ),
           '[]'::jsonb
         ) AS items
    FROM safetrust.agent_approval_requests ar
    JOIN safetrust.reservations r
      ON r.id = ar.reservation_id
     AND r.guest_id = ar.user_id
     AND r.tenant_id = ar.tenant_id
    JOIN safetrust.apartments a ON a.id = r.apartment_id
    LEFT JOIN LATERAL (
      SELECT ai.image_url
        FROM safetrust.apartment_images ai
       WHERE ai.apartment_id = a.id
       ORDER BY ai.uploaded_at ASC, ai.id ASC
       LIMIT 1
    ) image ON TRUE
   WHERE ar.user_id = $1
     AND ar.tenant_id = $2
     AND ar.status = 'pending'
     AND ar.expires_at > NOW()
)
SELECT
  (SELECT address FROM wallet) AS wallet_address,
  budget.spent AS budget_spent,
  COALESCE(
    (
      SELECT limits.session_budget::numeric(20, 7)::text
        FROM safetrust.agent_spending_limits limits
       WHERE limits.user_id = $1 AND limits.tenant_id = $2
    ),
    '0.1500000'
  ) AS budget_limit,
  COALESCE(
    (
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', p.id,
          'kind', p.kind,
          'protocol', p.protocol,
          'amount', p.amount::numeric(20, 7)::text,
          'status', p.status,
          'tx_hash', p.tx_hash,
          'apartment_name', NULLIF(p.apartment_name, ''),
          'reservation_id', p.reservation_id,
          'created_at', p.created_at
        )
        ORDER BY p.created_at DESC, p.id DESC, p.protocol DESC
      )
      FROM page p
    ),
    '[]'::jsonb
  ) AS payments,
  EXISTS (SELECT 1 FROM paginated WHERE page_rank > $3) AS has_more,
  approvals.items AS approvals
FROM budget
CROSS JOIN approvals
`

export function encodeAgentActivityCursor(cursor: AgentActivityCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

export function decodeAgentActivityCursor(value: string): AgentActivityCursor {
  if (value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('cursor must be a valid activity cursor')
  }

  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
  } catch {
    throw new Error('cursor must be a valid activity cursor')
  }

  if (!decoded || typeof decoded !== 'object') {
    throw new Error('cursor must be a valid activity cursor')
  }

  const cursor = decoded as Record<string, unknown>
  const createdAt = cursor.createdAt
  if (
    typeof createdAt !== 'string' ||
    !Number.isFinite(Date.parse(createdAt)) ||
    typeof cursor.id !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cursor.id) ||
    (cursor.protocol !== 'x402' && cursor.protocol !== 'mpp')
  ) {
    throw new Error('cursor must be a valid activity cursor')
  }

  return {
    createdAt,
    id: cursor.id,
    protocol: cursor.protocol,
  }
}

export async function getAgentActivity(input: {
  userId: string
  tenantId: string
  limit: number
  cursor: AgentActivityCursor | null
  status: string | null
}): Promise<AgentActivity> {
  const result = await db.query<AgentActivityQueryRow>(ACTIVITY_QUERY, [
    input.userId,
    input.tenantId,
    input.limit,
    input.cursor?.createdAt ?? null,
    input.cursor?.id ?? null,
    input.cursor?.protocol ?? null,
    input.status,
  ])
  const row = result.rows[0]
  if (!row) {
    throw new Error('Agent activity query returned no result')
  }

  const payments = row.payments ?? []
  const lastPayment = payments[payments.length - 1]
  const nextCursor = row.has_more && lastPayment
    ? encodeAgentActivityCursor({
        createdAt: lastPayment.created_at instanceof Date
          ? lastPayment.created_at.toISOString()
          : lastPayment.created_at,
        id: lastPayment.id,
        protocol: lastPayment.protocol,
      })
    : null

  return {
    wallet: row.wallet_address
      ? {
          address: row.wallet_address,
          network: resolveStellarNetwork(
            process.env.STELLAR_NETWORK || process.env.X402_NETWORK
          ),
        }
      : null,
    budget: {
      spent: row.budget_spent,
      limit: row.budget_limit,
      currency: 'USDC',
      window: 'last_session',
    },
    payments,
    approvals: row.approvals ?? [],
    next_cursor: nextCursor,
  }
}
