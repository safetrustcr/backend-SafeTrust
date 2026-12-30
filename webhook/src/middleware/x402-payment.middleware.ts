import { Request, Response, NextFunction, RequestHandler } from 'express'
import type {
  PaymentPayload,
  PaymentRequirements,
} from '@x402/core/types'
import {
  getActiveX402ResourceServer,
  getX402Config,
  resolveStellarNetwork,
  type StellarPaymentNetwork,
} from '../config/x402'
import {
  exceedsUsdcLimit,
  getAgentSpendingLimits,
} from '../services/agent-spending-limits.service'
import { toX402Price, usdcPriceToBaseUnits } from '../lib/usdc-price'
import { logger } from './logger'

export interface X402SettlementResult {
  settled: boolean
  transaction_hash?: string | null
  network?: string
  error?: string | null
}

/**
 * Payment-processor seam. The default engine verifies and settles through the
 * official `@x402` Stellar packages; tests inject a fake through
 * {@link setX402Engine}.
 */
export interface X402Engine {
  /** Verify a payment header; returns a JSON string of `{ is_valid, ... }`. */
  validateX402Payment: (header: string, requiredAmount: number) => string | Promise<string>
  /** Verify and settle a payment header with the facilitator. */
  settleX402Payment?: (
    header: string,
    requiredAmount: number
  ) => Promise<X402SettlementResult>
}

interface ValidationResult {
  is_valid: boolean
  payer_address?: string | null
  amount_usdc?: number
  network?: string
  invalid_reason?: string | null
}

/**
 * The payment header carries the base64-encoded x402 payment payload, either
 * bare or prefixed with the `x402` scheme token.
 */
function decodePaymentPayload(header: string): PaymentPayload {
  const trimmed = header.trim()
  const encoded = trimmed.toLowerCase().startsWith('x402 ')
    ? trimmed.slice(5).trim()
    : trimmed
  const decoded = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new Error('X-Payment header does not contain an x402 payment payload')
  }
  return decoded as PaymentPayload
}

/** Payment requirements for an amount, built by the registered Stellar scheme. */
export async function requirementsFor(amountUsdc: number): Promise<PaymentRequirements[]> {
  const config = getX402Config()
  const server = getActiveX402ResourceServer()
  return server.buildPaymentRequirementsFromOptions(
    [
      {
        scheme: 'exact',
        payTo: config.payTo,
        price: toX402Price(amountUsdc),
        network: config.network,
      },
    ],
    {}
  )
}

function buildResourceInfo(req: Request, amountUsdc: number) {
  const protocol = req.protocol || 'https'
  const host = typeof req.get === 'function' ? req.get('host') : req.headers?.host
  const path = req.originalUrl || req.url || '/'
  const url = host ? `${protocol}://${host}${path}` : path
  return {
    url,
    description: `SafeTrust x402 payment (${toX402Price(amountUsdc)} USDC)`,
    mimeType: 'application/json',
  }
}

async function buildPaymentRequiredChallenge(
  req: Request,
  amountUsdc: number,
  errorMessage = 'Payment Required'
) {
  const server = getActiveX402ResourceServer()
  const requirements = await requirementsFor(amountUsdc)
  return server.createPaymentRequiredResponse(
    requirements,
    buildResourceInfo(req, amountUsdc),
    errorMessage
  )
}

function unusable(reason: string): string {
  return JSON.stringify({ is_valid: false, invalid_reason: reason })
}

/**
 * Verify a payment header against the requirements this service advertises.
 * Only the facilitator decides whether the signed authorization is valid.
 */
async function verifyPayment(
  header: string,
  requiredAmount: number
): Promise<{ result: ValidationResult; requirements?: PaymentRequirements }> {
  let payload: PaymentPayload
  try {
    payload = decodePaymentPayload(header)
  } catch (error) {
    return {
      result: {
        is_valid: false,
        invalid_reason:
          error instanceof Error ? error.message : 'Invalid X-Payment header',
      },
    }
  }

  const server = getActiveX402ResourceServer()
  const requirements = await requirementsFor(requiredAmount)
  const matched = server.findMatchingRequirements(requirements, payload)
  if (!matched) {
    return {
      result: {
        is_valid: false,
        invalid_reason:
          'Payment does not match the required scheme, network, asset or payee',
      },
    }
  }

  const verified = await server.verifyPayment(payload, matched)
  if (!verified.isValid) {
    return {
      result: {
        is_valid: false,
        invalid_reason: verified.invalidReason ?? 'Payment verification failed',
        payer_address: verified.payer ?? null,
        network: matched.network,
      },
      requirements: matched,
    }
  }

  return {
    result: {
      is_valid: true,
      payer_address: verified.payer ?? null,
      amount_usdc: requiredAmount,
      network: matched.network,
    },
    requirements: matched,
  }
}

/**
 * Default engine: verification and settlement run through the official x402
 * resource server, so the facilitator's signature checks and the settlement
 * transaction are the ones the protocol defines.
 */
const defaultEngine: X402Engine = {
  async validateX402Payment(header, requiredAmount) {
    const { result } = await verifyPayment(header, requiredAmount)
    return JSON.stringify(result)
  },

  async settleX402Payment(header, requiredAmount) {
    const { result, requirements } = await verifyPayment(header, requiredAmount)
    if (!result.is_valid || !requirements) {
      return { settled: false, error: result.invalid_reason ?? 'Payment was not verified' }
    }

    const server = getActiveX402ResourceServer()
    const payload = decodePaymentPayload(header)
    const settled = await server.settlePayment(payload, requirements)
    return {
      settled: Boolean(settled.success),
      transaction_hash: settled.success ? settled.transaction : null,
      network: settled.network ?? requirements.network,
      error: settled.success ? null : settled.errorReason ?? 'Settlement declined',
    }
  },
}

// undefined = not resolved yet; null = explicitly injected as absent.
let injectedEngine: X402Engine | null | undefined

/** Test seam: override or remove the payment engine. */
export function setX402Engine(engine: X402Engine | null): void {
  injectedEngine = engine
}

/** The active payment engine, or null when none is available. */
export function getX402Engine(): X402Engine | null {
  if (injectedEngine !== undefined) return injectedEngine
  return defaultEngine
}

export interface X402Context {
  payer?: string | null
  amountUsdc: number
  network: string
  /** Raw payment header, used to settle and derive an idempotency key. */
  paymentHeader: string
}

/**
 * Recovery hook for an already-settled proof. Replaying a settled payment is
 * rejected by the facilitator, so verification alone cannot tell a legitimate
 * retry from a forged proof: the hook answers only from the settlement ledger,
 * and the handler it feeds never charges that proof a second time.
 */
export type SettledProofRecovery = (
  paymentHeader: string,
  amountUsdc: number,
  /** Verified session of the caller; undefined on public routes. */
  context?: { uid: string; tenantId: string }
) => Promise<{ payer?: string | null; amountUsdc: number; network: string } | null>

export interface X402PaymentOptions {
  /** Consulted only when verification fails, before answering 402. */
  recoverSettledProof?: SettledProofRecovery
  /**
   * Ownership check for an already-settled proof. A retry of a paid hold whose
   * fee settled must reach the handler that resumes it even when the user has
   * since lowered max_per_call, but only when the settlement belongs to this
   * caller: `findSettledHoldFee` proves settlement, not ownership.
   */
  settledProofBelongsTo?: (
    paymentHeader: string,
    amountUsdc: number,
    context: { uid: string; tenantId: string }
  ) => Promise<boolean>
}

/**
 * The v2 payment proof travels in `PAYMENT-SIGNATURE`; `X-Payment` is the
 * legacy spelling and is still accepted so older clients keep working.
 */
function readPaymentHeader(req: Request): string | undefined {
  const raw = req.headers['payment-signature'] ?? req.headers['x-payment']
  const value = Array.isArray(raw) ? raw[0] : raw
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Network the resource server verifies against, resolved the same way. */
function verificationNetwork(): StellarPaymentNetwork {
  return resolveStellarNetwork(process.env.STELLAR_NETWORK || process.env.X402_NETWORK)
}

/**
 * Fails closed with the documented `503 Feature Unavailable` body whenever
 * `X402_ENABLED` is not `true`. Shared by every x402-gated route so the
 * disabled contract is identical everywhere.
 */
export function requireX402Enabled(
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  if (process.env.X402_ENABLED !== 'true') {
    res.status(503).json({
      error: 'Feature Unavailable',
      feature: 'x402',
      message: 'x402 payments are disabled',
    })
    return
  }
  next()
}

/**
 * Enforce the agent per-call limit before an x402 challenge is advertised.
 * User sessions and anonymous callers pass through unchanged. Used by paid
 * routes that sit outside the `/api` auth boundary and run their own payment
 * gate instead of `requireX402Payment`.
 */
export function requireAgentPerCallLimit(amountUsdc: number): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.context?.actor !== 'agent') {
      next()
      return
    }
    void getAgentSpendingLimits(req.context.uid)
      .then((limits) => {
        if (exceedsUsdcLimit(amountUsdc, limits.max_per_call)) {
          res.status(403).json({ error: 'limit_exceeded', limit: 'max_per_call' })
          return
        }
        next()
      })
      .catch(next)
  }
}

export const requireX402Payment =
  (amountUsdc: number, options: X402PaymentOptions = {}) => {
  // Fail at startup, when routes are registered, instead of on a paid request.
  usdcPriceToBaseUnits(amountUsdc)

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (process.env.X402_ENABLED !== 'true') {
      requireX402Enabled(req, res, next)
      return
    }

    const engine = getX402Engine()
    if (!engine) {
      res.status(503).json({
        error: 'Feature Unavailable',
        feature: 'x402',
        message: 'x402 payment processor is unavailable',
      })
      return
    }

    // Same network the resource server verifies against, so the challenge can
    // never advertise requirements that verification would reject.
    const network = verificationNetwork()
    const platformWallet = process.env.SAFETRUST_PLATFORM_WALLET?.trim() ?? ''
    if (!platformWallet) {
      res.status(503).json({
        error: 'Feature Unavailable',
        feature: 'x402',
        message: 'x402 platform wallet is not configured',
      })
      return
    }
    const paymentHeader = readPaymentHeader(req)

    try {
      // Server-side enforcement of the agent's per-call limit: refuse a paid
      // call above max_per_call before any 402 challenge is advertised, so the
      // agent never even starts paying. User sessions are never limited here.
      if (req.context?.actor === 'agent') {
        const limits = await getAgentSpendingLimits(req.context.uid)
        if (exceedsUsdcLimit(amountUsdc, limits.max_per_call)) {
          // A retry of a hold whose fee already settled must resume, not be
          // refused because the limit was later lowered. Only let it past the
          // guard when the settled proof is owned by this caller.
          const ownedProof =
            paymentHeader !== undefined &&
            options.settledProofBelongsTo !== undefined &&
            (await options.settledProofBelongsTo(paymentHeader, amountUsdc, {
              uid: req.context.uid,
              tenantId: req.context.tenantId,
            }))
          if (!ownedProof) {
            res.status(403).json({ error: 'limit_exceeded', limit: 'max_per_call' })
            return
          }
        }
      }

      if (!paymentHeader) {
        const challenge = await buildPaymentRequiredChallenge(
          req,
          amountUsdc,
          'Payment Required'
        )

        // v2 clients read the challenge from `PAYMENT-REQUIRED`, base64 JSON.
        res.set(
          'PAYMENT-REQUIRED',
          Buffer.from(JSON.stringify(challenge)).toString('base64')
        )
        res.status(402).json(challenge)
        return
      }

      const result = JSON.parse(
        await engine.validateX402Payment(paymentHeader, amountUsdc)
      ) as ValidationResult

      if (!result.is_valid) {
        const recovered = options.recoverSettledProof
          ? await options.recoverSettledProof(paymentHeader, amountUsdc, req.context)
          : null
        if (recovered) {
          req.x402 = { ...recovered, paymentHeader }
          next()
          return
        }

        const challenge = await buildPaymentRequiredChallenge(
          req,
          amountUsdc,
          result.invalid_reason || 'Invalid x402 payment'
        )
        res.set(
          'PAYMENT-REQUIRED',
          Buffer.from(JSON.stringify(challenge)).toString('base64')
        )
        res.status(402).json({
          ...challenge,
          error: 'Invalid x402 payment',
          invalid_reason: result.invalid_reason,
        })
        return
      }

      req.x402 = {
        payer: result.payer_address ?? null,
        amountUsdc: result.amount_usdc ?? amountUsdc,
        network: result.network ?? network,
        paymentHeader,
      }
      next()
    } catch (error) {
      const err = error as Error
      logger.error('x402.validation_failed', { error: err })
      res.status(500).json({ error: 'Payment validation failed' })
    }
  }
}
