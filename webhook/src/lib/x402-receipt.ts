import type { Response } from 'express'
import { encodePaymentResponseHeader } from '@x402/core/http'
import type { Network } from '@x402/core/types'
import { logger } from '../middleware/logger'

export interface SettledPayment {
  transactionHash: string | null
  network?: string | null
  payer?: string | null
}

/**
 * Attach the standard x402 receipt of a settled payment.
 *
 * Call it as soon as settlement is confirmed, before any later step can fail:
 * Express keeps the header on an error response, so a caller that was charged
 * always learns the transaction hash. Never call it when nothing was charged.
 */
export function setPaymentResponseHeader(
  res: Response,
  payment: SettledPayment,
  fallbackNetwork: string
): void {
  if (!payment.transactionHash) {
    logger.warn('x402.receipt_without_transaction')
    return
  }
  res.set(
    'PAYMENT-RESPONSE',
    encodePaymentResponseHeader({
      success: true,
      transaction: payment.transactionHash,
      network: (payment.network || fallbackNetwork) as Network,
      ...(payment.payer ? { payer: payment.payer } : {}),
    })
  )
}
