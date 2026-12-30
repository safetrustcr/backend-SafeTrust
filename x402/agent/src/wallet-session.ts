import { Keypair } from '@stellar/stellar-sdk';
import { z } from 'zod';

/** Purpose of the message SafeTrust asks an agent to sign (webhook wallet-session.service.ts). */
export const WALLET_SESSION_PURPOSE = 'SafeTrust agent sign-in';

/** Renew the ID token this long before Firebase expires it. */
export const SESSION_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** After a failed refresh, keep using a still-valid token this long before trying again. */
export const SESSION_RETRY_DELAY_MS = 30_000;

/** One deadline for a whole sign-in or refresh, so a stalled server cannot hang the agent. */
export const SESSION_REQUEST_TIMEOUT_MS = 15_000;

const SIGN_IN_URL = 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken';
const REFRESH_URL = 'https://securetoken.googleapis.com/v1/token';

const challengeResponseSchema = z.object({
  challengeId: z.string().min(1),
  challenge: z.string().min(1),
});

const challengeMessageSchema = z.object({
  purpose: z.string(),
  walletAddress: z.string(),
  domain: z.string(),
  network: z.string(),
  expiresAt: z.string(),
});

const verifyResponseSchema = z.object({
  customToken: z.string().min(1),
  firebaseApiKey: z.string().min(1),
});

const signInResponseSchema = z.object({
  idToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresIn: z.coerce.number().positive(),
});

const refreshResponseSchema = z.object({
  id_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.coerce.number().positive(),
});

/** Signing in or renewing failed. The message never contains a token or signature. */
export class WalletSessionError extends Error {
  constructor(step: string, detail: string, public readonly statusCode?: number) {
    super(`SafeTrust sign-in failed at ${step}: ${detail}`);
    this.name = 'WalletSessionError';
  }
}

export interface WalletSessionOptions {
  /** SafeTrust API base URL */
  baseUrl: string;
  /** Stellar wallet secret key (S...); signs the sign-in challenge only here */
  secretKey: string;
  network: string;
  /**
   * Domain the challenge must name (the webhook's WALLET_CHALLENGE_DOMAIN).
   * Default: SAFETRUST_WALLET_DOMAIN, then the host name of `baseUrl`.
   */
  domain?: string;
  fetch?: typeof globalThis.fetch;
}

interface Tokens {
  idToken: string;
  refreshToken: string;
  apiKey: string;
  expiresAt: number;
  /** When to renew: shortly before expiry, or later after a failed refresh. */
  renewAt: number;
}

function lifetime(seconds: number): Pick<Tokens, 'expiresAt' | 'renewAt'> {
  const expiresAt = Date.now() + seconds * 1000;
  return { expiresAt, renewAt: expiresAt - SESSION_REFRESH_MARGIN_MS };
}

/**
 * A SafeTrust session that needs only the agent's wallet: it signs a challenge,
 * exchanges the custom token for a Firebase ID token, and renews that token
 * before it expires. Tokens stay in memory.
 */
export class WalletSession {
  private readonly baseUrl: string;
  private readonly keypair: Keypair;
  private readonly network: string;
  private readonly domain: string;
  private readonly fetch: typeof globalThis.fetch;
  private tokens: Tokens | null = null;
  private pending: Promise<string> | null = null;

  constructor(options: WalletSessionOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.keypair = Keypair.fromSecret(options.secretKey.trim());
    this.network = options.network;
    this.domain = (
      options.domain?.trim() ||
      process.env.SAFETRUST_WALLET_DOMAIN?.trim() ||
      new URL(this.baseUrl).hostname
    ).toLowerCase();
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  /** A valid ID token. Concurrent callers share one sign-in or refresh. */
  public async getToken(): Promise<string> {
    const now = Date.now();
    if (this.tokens && now < this.tokens.renewAt && now < this.tokens.expiresAt) {
      return this.tokens.idToken;
    }
    this.pending ??= this.renew().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  private async renew(): Promise<string> {
    const signal = AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS);
    const current = this.tokens;
    if (current) {
      try {
        this.tokens = await this.refresh(current, signal);
        return this.tokens.idToken;
      } catch (error) {
        const rejected =
          error instanceof WalletSessionError &&
          error.statusCode !== undefined &&
          error.statusCode < 500 &&
          error.statusCode !== 429;
        // An outage does not end a session that is still valid.
        if (!rejected && current.expiresAt > Date.now()) {
          current.renewAt = Date.now() + SESSION_RETRY_DELAY_MS;
          return current.idToken;
        }
        if (!rejected) throw error;
        this.tokens = null;
      }
    }
    this.tokens = await this.signIn(signal);
    return this.tokens.idToken;
  }

  private async signIn(signal: AbortSignal): Promise<Tokens> {
    const { challengeId, challenge } = await this.post(
      'challenge',
      `${this.baseUrl}/api/auth/wallet-session/challenge`,
      { wallet_address: this.keypair.publicKey() },
      challengeResponseSchema,
      signal
    );
    this.assertSafeToSign(challenge);

    const signature = Buffer.from(this.keypair.sign(Buffer.from(challenge, 'utf8'))).toString('hex');
    const { customToken, firebaseApiKey } = await this.post(
      'verify',
      `${this.baseUrl}/api/auth/wallet-session/verify`,
      { challengeId, signature },
      verifyResponseSchema,
      signal
    );
    const issued = await this.post(
      'token exchange',
      `${SIGN_IN_URL}?key=${encodeURIComponent(firebaseApiKey)}`,
      { token: customToken, returnSecureToken: true },
      signInResponseSchema,
      signal
    );
    return {
      idToken: issued.idToken,
      refreshToken: issued.refreshToken,
      apiKey: firebaseApiKey,
      ...lifetime(issued.expiresIn),
    };
  }

  private async refresh(current: Tokens, signal: AbortSignal): Promise<Tokens> {
    const renewed = await this.post(
      'token refresh',
      `${REFRESH_URL}?key=${encodeURIComponent(current.apiKey)}`,
      new URLSearchParams({ grant_type: 'refresh_token', refresh_token: current.refreshToken }),
      refreshResponseSchema,
      signal
    );
    return {
      idToken: renewed.id_token,
      refreshToken: renewed.refresh_token,
      apiKey: current.apiKey,
      ...lifetime(renewed.expires_in),
    };
  }

  /**
   * Sign only a sign-in for this wallet, on this network, at the server the
   * agent is configured for. Otherwise a hostile server could relay another
   * site's challenge, or have the agent sign something else entirely.
   */
  private assertSafeToSign(challenge: string): void {
    let message: z.infer<typeof challengeMessageSchema>;
    try {
      message = challengeMessageSchema.parse(JSON.parse(challenge));
    } catch {
      throw new WalletSessionError('challenge', 'the challenge is not a sign-in message');
    }
    const refuse = (detail: string): never => {
      throw new WalletSessionError('challenge', `refused to sign, ${detail}`);
    };
    if (message.purpose !== WALLET_SESSION_PURPOSE) refuse('the purpose is not agent sign-in');
    if (message.walletAddress !== this.keypair.publicKey()) refuse('it names another wallet');
    if (message.network !== this.network) refuse(`it is not for ${this.network}`);
    if (message.domain !== this.domain) {
      refuse(`its domain is not ${this.domain} (set SAFETRUST_WALLET_DOMAIN if the API uses another one)`);
    }
    if (!(Date.parse(message.expiresAt) > Date.now())) refuse('it has already expired');
  }

  private async post<T>(
    step: string,
    url: string,
    body: Record<string, unknown> | URLSearchParams,
    schema: z.ZodType<T>,
    signal: AbortSignal
  ): Promise<T> {
    let response: Response;
    let data: unknown;
    try {
      response = await this.fetch(url, {
        method: 'POST',
        ...(body instanceof URLSearchParams
          ? { body }
          : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        signal,
      });
      data = await response.json().catch(() => null);
    } catch (error) {
      const reason = error instanceof Error && error.name === 'TimeoutError' ? 'timed out' : 'network error';
      throw new WalletSessionError(step, reason);
    }
    if (!response.ok) {
      throw new WalletSessionError(step, errorCode(data) ?? `HTTP ${response.status}`, response.status);
    }
    // Zod messages can quote the received value, so they are not repeated.
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new WalletSessionError(step, 'unexpected response body');
    return parsed.data;
  }
}

/** The short error code of a SafeTrust or Firebase error body, never the body itself. */
function errorCode(data: unknown): string | null {
  const body = data as { code?: unknown; error?: { message?: unknown } } | null;
  const code = typeof body?.code === 'string' ? body.code : body?.error?.message;
  const match = typeof code === 'string' ? /^[A-Za-z_]{1,64}(?= :|$)/.exec(code) : null;
  return match ? match[0] : null;
}
