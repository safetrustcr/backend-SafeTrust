import { stellar } from '@stellar/mpp/charge/client';
import { Challenge, Receipt } from 'mppx';
import { Mppx } from 'mppx/client';

/**
 * Plain-data representation of an MPP 402 payment challenge.
 * Shared across package boundaries without exposing Stellar SDK instances.
 */
export interface MppChallengeInfo {
  id: string;
  realm: string;
  method: string;
  intent: string;
  amount: string;
  currency: string;
  recipient: string;
  network: string;
  description?: string;
  expires?: string;
}

/**
 * Plain-data representation of an MPP Payment-Receipt header.
 */
export interface MppReceiptInfo {
  method: string;
  reference: string;
  status: string;
  timestamp: string;
  externalId?: string;
}

/**
 * Options for creating a scoped SafeTrust MPP payment client.
 * Accepts plain data only — never Stellar SDK objects.
 */
export interface MppClientOptions {
  /** Stellar secret key (S...) kept strictly inside x402/mpp (SDK 15). */
  secretKey: string;
  /** Optional custom Soroban RPC URL. */
  rpcUrl?: string;
  /** Charge submission mode ('pull' by default). */
  mode?: 'pull' | 'push';
  /** Base fetch implementation (defaults to globalThis.fetch). */
  baseFetch?: typeof globalThis.fetch;
  /**
   * Synchronous or async hook invoked with plain challenge details BEFORE any
   * payment credential is signed. Throwing here aborts before signing.
   */
  onBeforePayment?: (challenge: MppChallengeInfo) => Promise<void> | void;
  /**
   * Optional custom credential creator override for offline unit testing
   * without live Soroban RPC calls.
   */
  createCredentialOverride?: (challenge: MppChallengeInfo) => Promise<string>;
}

export interface MppClient {
  /**
   * Payment-aware fetch scoped strictly to this client instance.
   * Does NOT replace or mutate globalThis.fetch.
   */
  fetch: typeof globalThis.fetch;
  /** Parse a Payment-Receipt header from a Response into plain data. */
  parseReceipt: (response: Response) => MppReceiptInfo | null;
}

function toPlainChallengeInfo(
  challenge: Challenge.Challenge
): MppChallengeInfo {
  const req = (challenge.request ?? {}) as Record<string, unknown>;
  const methodDetails =
    req.methodDetails && typeof req.methodDetails === 'object'
      ? (req.methodDetails as Record<string, unknown>)
      : undefined;

  return {
    id: typeof challenge.id === 'string' ? challenge.id : '',
    realm: typeof challenge.realm === 'string' ? challenge.realm : '',
    method: typeof challenge.method === 'string' ? challenge.method : '',
    intent: typeof challenge.intent === 'string' ? challenge.intent : '',
    amount:
      typeof req.amount === 'string'
        ? req.amount
        : req.amount !== undefined && req.amount !== null
          ? String(req.amount)
          : '',
    currency: typeof req.currency === 'string' ? req.currency : '',
    recipient: typeof req.recipient === 'string' ? req.recipient : '',
    network:
      typeof methodDetails?.network === 'string'
        ? methodDetails.network
        : typeof req.network === 'string'
          ? req.network
          : '',
    description:
      typeof challenge.description === 'string'
        ? challenge.description
        : typeof req.description === 'string'
          ? req.description
          : undefined,
    expires:
      typeof challenge.expires === 'string' ? challenge.expires : undefined,
  };
}

/**
 * Parse an MPP `WWW-Authenticate: Payment ...` challenge from a 402 Response
 * into plain data. Returns null if absent or invalid.
 */
export function parseMppChallenge(response: Response): MppChallengeInfo | null {
  try {
    const challenge = Challenge.fromResponse(response);
    return toPlainChallengeInfo(challenge);
  } catch {
    return null;
  }
}

/**
 * Parse an MPP `Payment-Receipt` header from a Response into plain data.
 * Returns null if absent or malformed.
 */
export function parseMppReceipt(response: Response): MppReceiptInfo | null {
  if (!response.headers.get('Payment-Receipt')) {
    return null;
  }
  try {
    const receipt = Receipt.fromResponse(response);
    return {
      method: receipt.method,
      reference: receipt.reference,
      status: receipt.status,
      timestamp: receipt.timestamp,
      externalId: receipt.externalId,
    };
  } catch {
    return null;
  }
}

/**
 * Create a scoped MPP Stellar Charge client that never polyfills globalThis.fetch
 * and exposes only plain data across the package boundary.
 */
export function createMppClient(options: MppClientOptions): MppClient {
  const secretKey = options.secretKey?.trim();
  if (!secretKey) {
    throw new Error('createMppClient requires a non-empty Stellar secretKey');
  }

  const chargeMethod = stellar.charge({
    secretKey,
    rpcUrl: options.rpcUrl,
    mode: options.mode ?? 'pull',
  });

  const mppx = Mppx.create({
    methods: [chargeMethod],
    fetch: options.baseFetch ?? globalThis.fetch,
    polyfill: false,
    onChallenge: async (challenge, helpers) => {
      const info = toPlainChallengeInfo(challenge);
      if (options.onBeforePayment) {
        await options.onBeforePayment(info);
      }
      if (options.createCredentialOverride) {
        return await options.createCredentialOverride(info);
      }
      return await helpers.createCredential();
    },
  });

  const scopedFetch: typeof globalThis.fetch = (input, init) =>
    mppx.fetch(input, init);

  return {
    fetch: scopedFetch,
    parseReceipt: parseMppReceipt,
  };
}
