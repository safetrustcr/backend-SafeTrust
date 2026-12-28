import type { Queryable } from './store';

export type MppNetwork = 'testnet' | 'mainnet' | 'futurenet';
export type SettlementStatus = 'recorded' | 'confirmed' | 'failed' | 'recovered';

/**
 * What gets written for a paid request.
 *
 * `amount` is a decimal **string** (e.g. `"0.0050000"`), never a JS number:
 * `NUMERIC` in, `NUMERIC` out, and money never round-trips through a float.
 */
export interface SettlementReceipt {
  intent?: string;
  service: string;
  amount: string;
  network: MppNetwork;
  payerAddress: string;
  /** On-chain transaction hash. Unique — recording it twice is a no-op. */
  txHash: string;
  /** Store key of the replay marker this payment spent, for reconciliation. */
  storeKey?: string | null;
  /**
   * `recovered` is only ever set by `recoverOnChainCharge`; callers recording a
   * fresh payment should leave this alone (defaults to `recorded`).
   */
  status?: SettlementStatus;
  metadata?: Record<string, unknown>;
}

export interface RecordedSettlement {
  id: string;
  txHash: string;
  /** `false` when the same `tx_hash` was already recorded (idempotent replay). */
  created: boolean;
}

const TABLE = 'safetrust.mpp_settlements';

/**
 * Persists the receipt for a payment.
 *
 * Call this **before** returning the paid data. Pull-mode MPP moves the money
 * immediately, so a receipt that is written after the response is a receipt
 * that does not exist when the process dies in between.
 *
 * Idempotent on `tx_hash`: recording the same payment again returns the
 * existing row with `created: false` instead of creating a duplicate receipt.
 */
export async function recordSettlement(
  db: Queryable,
  receipt: SettlementReceipt,
): Promise<RecordedSettlement> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO ${TABLE}
       (intent, service, amount, network, payer_address, tx_hash, store_key, status, metadata)
     VALUES ($1, $2, $3::numeric, $4, $5, $6, $7, $8, $9::jsonb)
     ON CONFLICT (tx_hash) DO NOTHING
     RETURNING id`,
    [
      receipt.intent ?? 'charge',
      receipt.service,
      receipt.amount,
      receipt.network,
      receipt.payerAddress,
      receipt.txHash,
      receipt.storeKey ?? null,
      receipt.status ?? 'recorded',
      JSON.stringify(receipt.metadata ?? {}),
    ],
  );

  const [inserted] = rows;
  if (inserted) {
    return { id: inserted.id, txHash: receipt.txHash, created: true };
  }

  const existing = await findSettlementByTxHash(db, receipt.txHash);
  if (!existing) {
    // Row is neither inserted nor visible: the conflicting row disappeared
    // between INSERT and SELECT. Surface it instead of pretending we recorded.
    throw new Error(
      `recordSettlement: receipt for ${receipt.txHash} vanished after conflict`,
    );
  }

  return { id: existing.id, txHash: existing.txHash, created: false };
}

/** Looks a receipt up by its on-chain hash. */
export async function findSettlementByTxHash(
  db: Queryable,
  txHash: string,
): Promise<{ id: string; txHash: string; status: SettlementStatus } | null> {
  const { rows } = await db.query<{
    id: string;
    tx_hash: string;
    status: SettlementStatus;
  }>(
    `SELECT id, tx_hash, status FROM ${TABLE} WHERE tx_hash = $1`,
    [txHash],
  );

  const [row] = rows;
  if (!row) return null;
  return { id: row.id, txHash: row.tx_hash, status: row.status };
}

/** Moves a receipt to `confirmed` (payment observed on-chain) or `failed`. */
export async function markSettlement(
  db: Queryable,
  txHash: string,
  status: SettlementStatus,
): Promise<void> {
  await db.query(
    `UPDATE ${TABLE}
        SET status = $2,
            updated_at = NOW(),
            confirmed_at = CASE WHEN $2 = 'confirmed' THEN NOW() ELSE confirmed_at END
      WHERE tx_hash = $1`,
    [txHash, status],
  );
}

/**
 * Recovery path for a charge that succeeded on-chain but never got recorded
 * (the process died between settling and writing the receipt).
 *
 * Inserts the missing receipt with status `recovered`. Idempotent: if the
 * receipt already exists nothing is overwritten, so running reconciliation
 * twice is safe.
 */
export async function recoverOnChainCharge(
  db: Queryable,
  receipt: SettlementReceipt,
): Promise<RecordedSettlement> {
  return recordSettlement(db, { ...receipt, status: 'recovered' });
}

/**
 * Receipts that were written but never confirmed on-chain, oldest first.
 *
 * These are the candidates for reconciliation: a payment recorded as
 * `recorded`/`recovered` whose confirmation never arrived.
 */
export async function listUnconfirmedSettlements(
  db: Queryable,
  olderThan: Date,
  limit = 100,
): Promise<
  Array<{
    id: string;
    txHash: string;
    amount: string;
    network: MppNetwork;
    payerAddress: string;
    status: SettlementStatus;
    recordedAt: Date;
  }>
> {
  const { rows } = await db.query<{
    id: string;
    tx_hash: string;
    amount: string;
    network: MppNetwork;
    payer_address: string;
    status: SettlementStatus;
    recorded_at: Date;
  }>(
    `SELECT id, tx_hash, amount, network, payer_address, status, recorded_at
       FROM ${TABLE}
      WHERE status IN ('recorded', 'recovered')
        AND recorded_at < $1
      ORDER BY recorded_at ASC
      LIMIT $2`,
    [olderThan, Math.max(1, Math.min(limit, 1000))],
  );

  return rows.map((row) => ({
    id: row.id,
    txHash: row.tx_hash,
    amount: row.amount,
    network: row.network,
    payerAddress: row.payer_address,
    status: row.status,
    recordedAt: row.recorded_at,
  }));
}
