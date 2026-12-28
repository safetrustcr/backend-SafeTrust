import { Asset, Horizon, Keypair, Networks, Operation, StrKey, TransactionBuilder } from '@stellar/stellar-sdk';
import { addMissingSecrets, isGitIgnored, isTooOpen, readSecretsFile } from './secrets-file';

export const HORIZON_TESTNET_URL = 'https://horizon-testnet.stellar.org';
export const FRIENDBOT_URL = 'https://friendbot.stellar.org';
/** Circle's testnet USDC issuer. Its Stellar Asset Contract is the agent's default USDC contract. */
export const USDC_TESTNET_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
export const USDC_TESTNET = new Asset('USDC', USDC_TESTNET_ISSUER);
export const CIRCLE_FAUCET_URL = 'https://faucet.circle.com';

export type WalletRole = 'agent' | 'host' | 'platform';

export const WALLET_KEYS: Record<WalletRole, { env: string; purpose: string }> = {
  agent: { env: 'AGENT_STELLAR_SECRET_KEY', purpose: "the guest's agent wallet: pays fees and the escrow deposit" },
  host: { env: 'HOST_STELLAR_SECRET_KEY', purpose: 'the host wallet: receives the rental through the escrow' },
  platform: { env: 'PLATFORM_STELLAR_SECRET_KEY', purpose: 'the SafeTrust platform wallet: receives x402 fees' },
};

export interface AccountState {
  exists: boolean;
  xlm: string;
  /** null when there is no USDC trustline. */
  usdc: string | null;
}

/** Network operations, injected so the setup logic can be tested offline. */
export interface TestnetNetwork {
  getAccount(publicKey: string): Promise<AccountState>;
  fundWithFriendbot(publicKey: string): Promise<void>;
  addUsdcTrustline(keypair: Keypair): Promise<string>;
}

export interface SetupResult {
  wallets: Record<WalletRole, { publicKey: string; created: boolean; funded: boolean; trustlineTx: string | null; state: AccountState }>;
  secretsFile: string;
}

export class SetupRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SetupRefusedError';
  }
}

/**
 * Refuses anything that is not testnet, before any key or network call.
 * `STELLAR_NETWORK` may be unset (testnet is the default) or `testnet`.
 */
export function assertTestnet(env: Record<string, string | undefined>): void {
  const network = (env.STELLAR_NETWORK ?? 'testnet').trim().toLowerCase();
  if (network !== 'testnet') {
    throw new SetupRefusedError(
      `setup:testnet only works on Stellar testnet; STELLAR_NETWORK is "${network}". Nothing was created.`
    );
  }
}

/**
 * Creates or reuses the agent, host and platform wallets, funds them with XLM
 * from Friendbot and adds the USDC trustline. Secrets go only to the
 * git-ignored secrets file; existing keys are never replaced.
 */
export async function setupTestnetWallets(options: {
  secretsFile: string;
  network: TestnetNetwork;
  env?: Record<string, string | undefined>;
  log: (line: string) => void;
  generate?: () => Keypair;
}): Promise<SetupResult> {
  const { secretsFile, network, log } = options;
  assertTestnet(options.env ?? process.env);

  const ignored = isGitIgnored(secretsFile);
  if (ignored === false) {
    throw new SetupRefusedError(
      `${secretsFile} is not ignored by git. Add it to .gitignore before storing secret keys in it.`
    );
  }
  if (isTooOpen(secretsFile)) {
    throw new SetupRefusedError(`${secretsFile} is readable by other users. Run: chmod 600 ${secretsFile}`);
  }

  const stored = readSecretsFile(secretsFile);
  const generate = options.generate ?? (() => Keypair.random());
  const keypairs = {} as Record<WalletRole, Keypair>;
  const created = {} as Record<WalletRole, boolean>;
  const toAdd: Array<{ name: string; value: string; comment: string }> = [];

  for (const role of Object.keys(WALLET_KEYS) as WalletRole[]) {
    const { env, purpose } = WALLET_KEYS[role];
    const value = stored.get(env);
    if (value !== undefined) {
      if (!StrKey.isValidEd25519SecretSeed(value)) {
        // Never echo the stored value, and never replace it.
        throw new SetupRefusedError(`${env} in ${secretsFile} is not a valid secret key. Fix or remove it by hand.`);
      }
      keypairs[role] = Keypair.fromSecret(value);
      created[role] = false;
    } else {
      keypairs[role] = generate();
      created[role] = true;
      toAdd.push({ name: env, value: keypairs[role].secret(), comment: purpose });
    }
  }

  if (toAdd.length > 0) {
    if (ignored !== true) {
      throw new SetupRefusedError(
        `${secretsFile} is not confirmed ignored by git. Add it to .gitignore before storing secret keys in it.`
      );
    }
    addMissingSecrets(secretsFile, toAdd);
    log(`Saved ${toAdd.map((entry) => entry.name).join(', ')} to ${secretsFile} (mode 600, git-ignored).`);
  } else {
    log(`Reusing the wallets in ${secretsFile}.`);
  }
  if (ignored === null) log(`Note: could not confirm with git that ${secretsFile} is ignored. Do not commit it.`);

  const wallets = {} as SetupResult['wallets'];
  for (const role of Object.keys(WALLET_KEYS) as WalletRole[]) {
    const keypair = keypairs[role];
    const publicKey = keypair.publicKey();
    let state = await network.getAccount(publicKey);
    let funded = false;
    if (!state.exists) {
      await network.fundWithFriendbot(publicKey);
      funded = true;
      state = await network.getAccount(publicKey);
    }
    let trustlineTx: string | null = null;
    if (state.usdc === null) {
      trustlineTx = await network.addUsdcTrustline(keypair);
      state = await network.getAccount(publicKey);
    }
    wallets[role] = { publicKey, created: created[role], funded, trustlineTx, state };
    log(
      `${role.padEnd(8)} ${publicKey}  ${state.xlm} XLM  ${state.usdc ?? 'no'} USDC` +
        `${funded ? '  (funded by Friendbot)' : ''}${trustlineTx ? '  (USDC trustline added)' : ''}`
    );
  }
  return { wallets, secretsFile };
}

/** Live Horizon + Friendbot implementation. */
export function createHorizonNetwork(horizonUrl = HORIZON_TESTNET_URL): TestnetNetwork {
  const server = new Horizon.Server(horizonUrl);
  return {
    async getAccount(publicKey) {
      try {
        const account = await server.loadAccount(publicKey);
        const native = account.balances.find((balance) => balance.asset_type === 'native');
        const usdc = account.balances.find(
          (balance) =>
            'asset_code' in balance &&
            balance.asset_code === USDC_TESTNET.getCode() &&
            balance.asset_issuer === USDC_TESTNET.getIssuer()
        );
        return { exists: true, xlm: native?.balance ?? '0', usdc: usdc?.balance ?? null };
      } catch (error) {
        if ((error as { response?: { status?: number } }).response?.status === 404) {
          return { exists: false, xlm: '0', usdc: null };
        }
        throw error;
      }
    },
    async fundWithFriendbot(publicKey) {
      const response = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`);
      if (!response.ok) throw new Error(`Friendbot returned ${response.status} for ${publicKey}`);
    },
    async addUsdcTrustline(keypair) {
      const account = await server.loadAccount(keypair.publicKey());
      const tx = new TransactionBuilder(account, { fee: '1000', networkPassphrase: Networks.TESTNET })
        .addOperation(Operation.changeTrust({ asset: USDC_TESTNET }))
        .setTimeout(60)
        .build();
      tx.sign(keypair);
      const result = await server.submitTransaction(tx);
      return result.hash;
    },
  };
}

export function faucetInstructions(agentPublicKey: string): string[] {
  return [
    'Next: get testnet USDC for the agent wallet (Friendbot only gives XLM).',
    `  1. Open ${CIRCLE_FAUCET_URL}`,
    '  2. Choose "USDC" and the "Stellar Testnet" network.',
    `  3. Paste the agent address: ${agentPublicKey}`,
    '  4. Request USDC. The faucet gives a limited amount per request and per day;',
    '     the scenario needs at least 45.12 USDC (0.12 fees + 45.00 deposit), so repeat if needed.',
    '  5. Run `npm run setup:testnet` again to see the balance, then `npm run scenario:testnet`.',
  ];
}
