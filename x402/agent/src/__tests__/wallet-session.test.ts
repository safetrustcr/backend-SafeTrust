import { Keypair } from '@stellar/stellar-sdk';
import {
  SESSION_REFRESH_MARGIN_MS,
  SESSION_RETRY_DELAY_MS,
  WALLET_SESSION_PURPOSE,
  WalletSession,
} from '../wallet-session';

const BASE_URL = 'https://api.safetrust.test';
const HOUR_MS = 60 * 60 * 1000;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Fake SafeTrust and Firebase servers; `calls` lists the steps in order. */
function setup(options: { challenge?: Record<string, unknown>; domain?: string } = {}) {
  const wallet = Keypair.random();
  const calls: string[] = [];
  const state = { issued: 0, refresh: async (): Promise<Response> => refreshed() };
  const refreshed = () =>
    json({ id_token: `id-${(state.issued += 1)}`, refresh_token: `refresh-${state.issued}`, expires_in: '3600' });
  const message = () =>
    JSON.stringify({
      purpose: WALLET_SESSION_PURPOSE,
      walletAddress: wallet.publicKey(),
      tenant: 'safetrust',
      domain: 'api.safetrust.test',
      network: 'testnet',
      nonce: 'n',
      expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      ...options.challenge,
    });
  let sent = '';

  const fetchMock = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = new URL(input.toString());
    if (url.pathname.endsWith('/wallet-session/challenge')) {
      calls.push('challenge');
      sent = message();
      return json({ challengeId: 'c1', challenge: sent, expiresAt: 'x' });
    }
    if (url.pathname.endsWith('/wallet-session/verify')) {
      calls.push('verify');
      const { signature } = JSON.parse(String(init?.body));
      expect(wallet.verify(Buffer.from(sent), Buffer.from(signature, 'hex'))).toBe(true);
      return json({ customToken: 'custom-secret', firebaseApiKey: 'key', uid: 'u', wallet_address: 'w' });
    }
    if (url.hostname === 'identitytoolkit.googleapis.com') {
      calls.push('exchange');
      expect(JSON.parse(String(init?.body))).toEqual({ token: 'custom-secret', returnSecureToken: true });
      state.issued += 1;
      return json({ idToken: `id-${state.issued}`, refreshToken: `refresh-${state.issued}`, expiresIn: '3600' });
    }
    if (url.hostname === 'securetoken.googleapis.com') {
      calls.push(`refresh ${(init?.body as URLSearchParams).get('refresh_token')}`);
      return state.refresh();
    }
    throw new Error(`unexpected request to ${url.hostname}`);
  };
  const session = new WalletSession({
    baseUrl: BASE_URL,
    secretKey: wallet.secret(),
    network: 'testnet',
    domain: options.domain,
    fetch: fetchMock as typeof fetch,
  });
  return { session, calls, state };
}

describe('WalletSession', () => {
  let now: number;
  beforeEach(() => {
    now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => jest.restoreAllMocks());

  it('signs in once and shares the token between concurrent callers', async () => {
    const { session, calls } = setup();
    expect(await Promise.all([session.getToken(), session.getToken()])).toEqual(['id-1', 'id-1']);
    expect(await session.getToken()).toBe('id-1');
    expect(calls).toEqual(['challenge', 'verify', 'exchange']);
  });

  it('refreshes before the token expires, with the latest refresh token', async () => {
    const { session, calls } = setup();
    await session.getToken();
    now += HOUR_MS - SESSION_REFRESH_MARGIN_MS;
    expect(await session.getToken()).toBe('id-2');
    now += HOUR_MS;
    expect(await session.getToken()).toBe('id-3');
    expect(calls.slice(3)).toEqual(['refresh refresh-1', 'refresh refresh-2']);
  });

  it('signs in again when Firebase rejects the refresh token', async () => {
    const { session, calls, state } = setup();
    await session.getToken();
    state.refresh = async () => json({ error: { message: 'TOKEN_EXPIRED' } }, 400);
    now += HOUR_MS;
    expect(await session.getToken()).toBe('id-2');
    expect(calls.slice(3)).toEqual(['refresh refresh-1', 'challenge', 'verify', 'exchange']);
  });

  it('keeps a token that is still valid through a refresh outage', async () => {
    const { session, state } = setup();
    await session.getToken();
    state.refresh = async () => { throw new TypeError('fetch failed'); };
    now += HOUR_MS - 60_000;
    expect(await session.getToken()).toBe('id-1');
    now += 60_000;
    await expect(session.getToken()).rejects.toThrow('token refresh: network error');
  });

  it('waits before it retries a failed refresh', async () => {
    const { session, calls, state } = setup();
    await session.getToken();
    const refresh = state.refresh;
    state.refresh = async () => json({}, 503);
    now += HOUR_MS - SESSION_REFRESH_MARGIN_MS;
    expect(await Promise.all([session.getToken(), session.getToken()])).toEqual(['id-1', 'id-1']);
    now += SESSION_RETRY_DELAY_MS - 1;
    expect(await session.getToken()).toBe('id-1');
    expect(calls.slice(3)).toEqual(['refresh refresh-1']);

    state.refresh = refresh;
    now += 1;
    expect(await session.getToken()).toBe('id-2');
    expect(calls.slice(3)).toEqual(['refresh refresh-1', 'refresh refresh-1']);
  });

  it('does not reuse an expired token while waiting to retry', async () => {
    const { session, state } = setup();
    await session.getToken();
    const refresh = state.refresh;
    state.refresh = async () => json({}, 503);
    now += HOUR_MS - 1_000;
    expect(await session.getToken()).toBe('id-1');
    state.refresh = refresh;
    now += 1_000;
    expect(await session.getToken()).toBe('id-2');
  });

  it.each([
    ['the wallet-linking purpose', { purpose: 'SafeTrust wallet ownership verification' }],
    ['another wallet', { walletAddress: Keypair.random().publicKey() }],
    ['another domain', { domain: 'real-safetrust.example' }],
    ['another network', { network: 'mainnet' }],
    ['a past expiry', { expiresAt: '2020-01-01T00:00:00.000Z' }],
    ['no purpose', { purpose: undefined }],
  ])('does not sign a challenge with %s', async (_name, challenge) => {
    const { session, calls } = setup({ challenge });
    await expect(session.getToken()).rejects.toThrow('sign-in failed at challenge');
    expect(calls).toEqual(['challenge']);
  });

  it('accepts a configured domain that differs from the API host', async () => {
    const { session } = setup({ domain: 'safetrust.example', challenge: { domain: 'safetrust.example' } });
    expect(await session.getToken()).toBe('id-1');
  });

  it('keeps tokens out of errors', async () => {
    const { session, state } = setup();
    await session.getToken();
    now += 2 * HOUR_MS;
    state.refresh = async () => json({ error: { message: 'bad refresh-1 id-1' }, id_token: 'id-1' }, 503);
    const error = await session.getToken().catch((e: Error) => e);
    expect((error as Error).message).toBe('SafeTrust sign-in failed at token refresh: HTTP 503');
  });
});
