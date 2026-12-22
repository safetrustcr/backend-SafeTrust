import { readFileSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { Asset, Keypair, Networks } from '@stellar/stellar-sdk';
import { getDefaultUsdcContract } from '../payments';
import { containsSecret } from '../testnet/redact';
import { parseEnvFile } from '../testnet/secrets-file';
import {
  assertTestnet,
  faucetInstructions,
  setupTestnetWallets,
  SetupRefusedError,
  USDC_TESTNET_ISSUER,
  type AccountState,
  type TestnetNetwork,
} from '../testnet/setup';

function fakeNetwork() {
  const accounts = new Map<string, AccountState>();
  const calls: string[] = [];
  const network: TestnetNetwork = {
    async getAccount(publicKey) {
      return accounts.get(publicKey) ?? { exists: false, xlm: '0', usdc: null };
    },
    async fundWithFriendbot(publicKey) {
      calls.push(`friendbot:${publicKey}`);
      accounts.set(publicKey, { exists: true, xlm: '10000.0000000', usdc: null });
    },
    async addUsdcTrustline(keypair) {
      calls.push(`trust:${keypair.publicKey()}`);
      const state = accounts.get(keypair.publicKey());
      if (state) accounts.set(keypair.publicKey(), { ...state, usdc: '0.0000000' });
      return 'b'.repeat(64);
    },
  };
  return { network, accounts, calls };
}

// Setup only writes to files git is confirmed to ignore, so these live in agent/.
const tempFiles: string[] = [];
const tempFile = () => {
  const file = join(process.cwd(), `.env.testnet-${Math.random().toString(36).slice(2)}`);
  tempFiles.push(file);
  return file;
};
afterAll(() => tempFiles.forEach((file) => rmSync(file, { force: true })));

describe('setup:testnet', () => {
  it("uses the USDC issuer whose contract is the agent's testnet USDC", () => {
    expect(new Asset('USDC', USDC_TESTNET_ISSUER).contractId(Networks.TESTNET)).toBe(getDefaultUsdcContract('testnet'));
  });

  it('refuses mainnet before creating anything', async () => {
    expect(() => assertTestnet({ STELLAR_NETWORK: 'mainnet' })).toThrow(SetupRefusedError);
    const file = tempFile();
    const { network, calls } = fakeNetwork();
    await expect(
      setupTestnetWallets({ secretsFile: file, network, env: { STELLAR_NETWORK: 'mainnet' }, log: () => {} })
    ).rejects.toThrow(/only works on Stellar testnet/);
    expect(calls).toHaveLength(0);
    expect(() => statSync(file)).toThrow();
  });

  it('creates three funded wallets with USDC trustlines and never prints a secret', async () => {
    const file = tempFile();
    const { network, calls } = fakeNetwork();
    const lines: string[] = [];
    const result = await setupTestnetWallets({ secretsFile: file, network, env: {}, log: (line) => lines.push(line) });

    const stored = parseEnvFile(readFileSync(file, 'utf8'));
    expect([...stored.keys()].sort()).toEqual(['AGENT_STELLAR_SECRET_KEY', 'HOST_STELLAR_SECRET_KEY', 'PLATFORM_STELLAR_SECRET_KEY']);
    for (const role of ['agent', 'host', 'platform'] as const) {
      expect(result.wallets[role]).toMatchObject({ created: true, funded: true, state: { usdc: '0.0000000' } });
    }
    expect(calls.filter((call) => call.startsWith('friendbot'))).toHaveLength(3);
    expect(calls.filter((call) => call.startsWith('trust'))).toHaveLength(3);
    expect(lines.some(containsSecret)).toBe(false);
    expect(faucetInstructions(result.wallets.agent.publicKey).some(containsSecret)).toBe(false);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('reuses existing keys and never overwrites them', async () => {
    const file = tempFile();
    const agent = Keypair.random();
    writeFileSync(file, `# mine\nAGENT_STELLAR_SECRET_KEY=${agent.secret()}\n`, { mode: 0o600 });
    const { network } = fakeNetwork();
    const first = await setupTestnetWallets({ secretsFile: file, network, env: {}, log: () => {} });
    expect(first.wallets.agent).toMatchObject({ publicKey: agent.publicKey(), created: false });
    expect(first.wallets.host.created).toBe(true);

    const afterFirst = readFileSync(file, 'utf8');
    expect(afterFirst.startsWith(`# mine\nAGENT_STELLAR_SECRET_KEY=${agent.secret()}\n`)).toBe(true);
    const second = await setupTestnetWallets({ secretsFile: file, network, env: {}, log: () => {} });
    expect(readFileSync(file, 'utf8')).toBe(afterFirst);
    expect(second.wallets.host.publicKey).toBe(first.wallets.host.publicKey);
    expect(second.wallets.host).toMatchObject({ created: false, funded: false, trustlineTx: null });
  });

  it('refuses an invalid stored key without echoing or replacing it', async () => {
    const file = tempFile();
    const secret = Keypair.random().secret();
    const last = secret.slice(-1);
    const broken = `${secret.slice(0, -1)}${last === 'A' ? 'B' : 'A'}`;
    writeFileSync(file, `AGENT_STELLAR_SECRET_KEY=${broken}\n`, { mode: 0o600 });
    const { network } = fakeNetwork();
    const error = await setupTestnetWallets({ secretsFile: file, network, env: {}, log: () => {} }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(SetupRefusedError);
    expect((error as Error).message).not.toContain(broken);
    expect(readFileSync(file, 'utf8')).toBe(`AGENT_STELLAR_SECRET_KEY=${broken}\n`);
  });

  it('refuses to write into a file git would commit', async () => {
    // agent/ is inside the repository; this name is not covered by .gitignore.
    const file = join(__dirname, 'not-ignored-secrets.txt');
    const { network } = fakeNetwork();
    await expect(setupTestnetWallets({ secretsFile: file, network, env: {}, log: () => {} })).rejects.toThrow(/not ignored by git/);
    expect(() => statSync(file)).toThrow();
  });

  (process.platform === 'win32' ? it.skip : it)('refuses a secrets file other users can read', async () => {
    const file = tempFile();
    writeFileSync(file, '');
    chmodSync(file, 0o644);
    const { network } = fakeNetwork();
    await expect(setupTestnetWallets({ secretsFile: file, network, env: {}, log: () => {} })).rejects.toThrow(/chmod 600/);
  });
});
