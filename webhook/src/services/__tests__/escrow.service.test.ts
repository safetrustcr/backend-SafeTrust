'use strict';

// Mock hasura service before imports
jest.mock('../../services/hasura', () => ({
  hasuraRequest: jest.fn(),
}));

jest.mock('../../services/db', () => {
  const mockQuery = jest.fn();
  return {
    query: mockQuery,
    withTransaction: jest.fn(async (fn: (client: { query: typeof mockQuery }) => Promise<unknown>) =>
      fn({ query: mockQuery })
    ),
  };
});

jest.mock('../../repositories/webhook-event.repository', () => ({
  getWebhookEventIdentity: jest.fn(() => 'test-event-identity'),
  logAndCheckWebhookEvent: jest.fn(),
  markWebhookEventProcessed: jest.fn(),
}));

// Mock amountToStroops from the shared lib to avoid any native addon chain
jest.mock('../../lib/stellar-amounts', () => ({
  amountToStroops: jest.fn((amount: unknown) => {
    // Minimal real-logic passthrough for the most common test values
    if (amount === 100) return '1000000000';
    if (amount === 0.0000001) return '1';
    return null;
  }),
}));

import {
  parseEscrowInitializationPayload,
  initializeEscrow,
  persistEscrow,
  isEscrowParty,
  linkReservationToEscrow,
  EscrowValidationError,
  ReservationNotFoundError,
  EscrowInitPayload,
} from '../../services/escrow.service';
import { hasuraRequest } from '../../services/hasura';
import { query } from '../../services/db';
import { TenantMismatchError } from '../../services/tenant-scoped-hasura';
import {
  logAndCheckWebhookEvent,
  markWebhookEventProcessed,
} from '../../repositories/webhook-event.repository';

const mockedHasuraRequest = hasuraRequest as jest.MockedFunction<typeof hasuraRequest>;
const mockedLogAndCheckWebhookEvent =
  logAndCheckWebhookEvent as jest.MockedFunction<typeof logAndCheckWebhookEvent>;
const mockedMarkWebhookEventProcessed =
  markWebhookEventProcessed as jest.MockedFunction<typeof markWebhookEventProcessed>;
const mockedQuery = query as jest.MockedFunction<typeof query>;

// ── Helpers ────────────────────────────────────────────────────────────────────

function validBody(overrides: Record<string, unknown> = {}) {
  return {
    contract_id: 'contract-1',
    marker: 'GMARKER',
    approver: 'GAPPROVER',
    releaser: 'GRELEASER',
    amount: 100,
    escrow_type: 'single_release',
    ...overrides,
  };
}

function validPayload(overrides: Partial<EscrowInitPayload> = {}): EscrowInitPayload {
  const body = validBody();
  return {
    contract_id: 'contract-1',
    marker: 'GMARKER',
    approver: 'GAPPROVER',
    releaser: 'GRELEASER',
    resolver: null,
    amount: 100,
    escrow_type: 'single_release',
    asset_code: 'USDC',
    asset_issuer: null,
    reservation_id: null,
    booking_metadata: null,
    raw: body as any,
    ...overrides,
  };
}

// ── parseEscrowInitializationPayload ──────────────────────────────────────────

describe('parseEscrowInitializationPayload', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns a normalized payload for a valid body', () => {
    const result = parseEscrowInitializationPayload(validBody());

    expect(result.contract_id).toBe('contract-1');
    expect(result.escrow_type).toBe('single_release');
    expect(result.asset_code).toBe('USDC'); // default applied
    expect(result.resolver).toBeNull();
  });

  it('throws EscrowValidationError when required fields are missing', () => {
    expect(() => parseEscrowInitializationPayload({ contract_id: 'x' })).toThrow(
      EscrowValidationError
    );
  });

  it('throws EscrowValidationError with 400 status for missing fields', () => {
    expect.assertions(2);
    try {
      parseEscrowInitializationPayload({});
    } catch (err) {
      expect(err).toBeInstanceOf(EscrowValidationError);
      expect((err as EscrowValidationError).statusCode).toBe(400);
    }
  });

  it('rejects a zero escrow amount', () => {
    expect(() =>
      parseEscrowInitializationPayload(validBody({ amount: 0 }))
    ).toThrow(EscrowValidationError);
  });

  it.each([
    ['a non-numeric value', 'invalid'],
    ['a non-finite value', Number.NaN],
    ['an infinite value', Number.POSITIVE_INFINITY],
    ['a zero value', 0],
    ['a negative value', -1],
  ])('rejects %s amounts', (_description, amount) => {
    expect(() =>
      parseEscrowInitializationPayload(validBody({ amount }))
    ).toThrow(EscrowValidationError);
  });

  it('throws EscrowValidationError for an invalid escrow_type', () => {
    expect(() =>
      parseEscrowInitializationPayload(validBody({ escrow_type: 'invalid' }))
    ).toThrow(EscrowValidationError);
  });

  it('accepts string and null reservation IDs, and rejects other types', () => {
    expect(parseEscrowInitializationPayload(validBody({ reservation_id: 'res-1' })).reservation_id)
      .toBe('res-1');
    expect(parseEscrowInitializationPayload(validBody({ reservation_id: null })).reservation_id)
      .toBeNull();
    expect(() => parseEscrowInitializationPayload(validBody({ reservation_id: 123 })))
      .toThrow(EscrowValidationError);
  });

  it('accepts both valid escrow_type values', () => {
    expect(() =>
      parseEscrowInitializationPayload(validBody({ escrow_type: 'multi_release' }))
    ).not.toThrow();
  });

  it('ignores legacy zk_* fields in the payload and initializes successfully', () => {
    const payload = validBody({
      zk_proof: 'proof-hex',
      zk_verification_key: 'vk-hex',
      zk_threshold_stroops: '1000000000',
      zk_balance_commitment: 'ab'.repeat(32),
    });
    const result = parseEscrowInitializationPayload(payload);
    expect(result).toBeDefined();
    expect(result.contract_id).toBe('contract-1');
    expect(result.amount).toBe(100);
    expect(result.escrow_type).toBe('single_release');
  });
});


// ── initializeEscrow ──────────────────────────────────────────────────────────

describe('initializeEscrow', () => {
  const originalNetwork = process.env.STELLAR_NETWORK;
  const originalPlatformWallet = process.env.SAFETRUST_PLATFORM_WALLET;
  const originalReleaseSigner = process.env.SAFETRUST_RELEASE_SIGNER;
  const originalDisputeResolver = process.env.SAFETRUST_DISPUTE_RESOLVER;

  const USDC_TESTNET_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
  const guestContext = { callerUserId: 'guest-1', isServerAgent: false };

  const escrowResponse = {
    id: 'escrow-uuid-1',
    contractId: 'contract-1',
    status: 'created',
    createdAt: '2026-01-01T00:00:00Z',
    tenantId: 'safetrust',
  };

  function verifiedBody(overrides: Record<string, unknown> = {}) {
    return validBody({
      asset_issuer: USDC_TESTNET_ISSUER,
      booking_metadata: { reservation_id: 'res-1' },
      ...overrides,
    });
  }

  function matchingReservation(overrides: Record<string, unknown> = {}) {
    return {
      id: 'res-1',
      status: 'pending',
      total_amount: 100,
      asset_code: 'USDC',
      guest_id: 'guest-1',
      owner_id: 'host-1',
      escrow_id: null,
      guest_wallet: 'GAPPROVER',
      host_wallet: 'GMARKER',
      ...overrides,
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.STELLAR_NETWORK = 'testnet';
    delete process.env.SAFETRUST_PLATFORM_WALLET;
    delete process.env.SAFETRUST_RELEASE_SIGNER;
    delete process.env.SAFETRUST_DISPUTE_RESOLVER;
    mockedMarkWebhookEventProcessed.mockResolvedValue(undefined);
    mockedQuery.mockResolvedValue({ rows: [] } as any);
  });

  afterAll(() => {
    if (originalNetwork === undefined) delete process.env.STELLAR_NETWORK;
    else process.env.STELLAR_NETWORK = originalNetwork;
    if (originalPlatformWallet === undefined) delete process.env.SAFETRUST_PLATFORM_WALLET;
    else process.env.SAFETRUST_PLATFORM_WALLET = originalPlatformWallet;
    if (originalReleaseSigner === undefined) delete process.env.SAFETRUST_RELEASE_SIGNER;
    else process.env.SAFETRUST_RELEASE_SIGNER = originalReleaseSigner;
    if (originalDisputeResolver === undefined) delete process.env.SAFETRUST_DISPUTE_RESOLVER;
    else process.env.SAFETRUST_DISPUTE_RESOLVER = originalDisputeResolver;
  });

  it('rejects a malformed reservation ID before logging the webhook event', async () => {
    await expect(
      initializeEscrow(validBody({ reservation_id: 123 }), 'safetrust')
    ).rejects.toBeInstanceOf(EscrowValidationError);

    expect(mockedLogAndCheckWebhookEvent).not.toHaveBeenCalled();
  });

  it('returns duplicate without persisting the escrow', async () => {
    mockedLogAndCheckWebhookEvent.mockResolvedValue({
      isDuplicate: true,
      eventId: 'event-duplicate',
    });

    const result = await initializeEscrow(verifiedBody(), 'safetrust', guestContext);

    expect(result).toEqual({
      isDuplicate: true,
      eventId: 'event-duplicate',
    });
    expect(mockedHasuraRequest).not.toHaveBeenCalled();
    expect(mockedMarkWebhookEventProcessed).toHaveBeenCalledWith(
      'event-duplicate',
      'safetrust'
    );
  });

  it('retries a duplicate whose earlier delivery did not finish', async () => {
    mockedLogAndCheckWebhookEvent.mockResolvedValue({
      isDuplicate: true,
      eventId: 'event-retry',
      processed: false,
    });
    mockedQuery
      .mockResolvedValueOnce({ rows: [{ tenant_id: 'safetrust' }] } as any)
      .mockResolvedValueOnce({ rows: [matchingReservation()] } as any);
    mockedHasuraRequest
      .mockResolvedValueOnce({
        insert_trustless_work_escrows_one: escrowResponse,
      })
      .mockResolvedValueOnce({
        update_reservations: { affected_rows: 1 },
      });

    const result = await initializeEscrow(verifiedBody(), 'safetrust', guestContext);

    expect(result).toEqual({
      isDuplicate: false,
      eventId: 'event-retry',
      escrow: escrowResponse,
    });
    expect(mockedMarkWebhookEventProcessed).toHaveBeenCalledWith('event-retry', 'safetrust');
  });

  it('persists, links reservation, and marks the event processed', async () => {
    mockedLogAndCheckWebhookEvent.mockResolvedValue({
      isDuplicate: false,
      eventId: 'event-1',
    });
    mockedHasuraRequest
      .mockResolvedValueOnce({
        insert_trustless_work_escrows_one: escrowResponse,
      })
      .mockResolvedValueOnce({
        update_reservations: { affected_rows: 1 },
      });

    const body = verifiedBody();

    mockedQuery
      .mockResolvedValueOnce({ rows: [{ tenant_id: 'safetrust' }] } as any)
      .mockResolvedValueOnce({ rows: [matchingReservation()] } as any);

    const result = await initializeEscrow(body, 'safetrust', guestContext);

    expect(result).toEqual({
      isDuplicate: false,
      eventId: 'event-1',
      escrow: escrowResponse,
    });
    expect(mockedHasuraRequest).toHaveBeenCalledTimes(2);
    expect(mockedMarkWebhookEventProcessed).toHaveBeenCalledWith('event-1', 'safetrust');
  });

  it('uses the resolved reservation tenant for the escrow insert and the link', async () => {
    mockedLogAndCheckWebhookEvent.mockResolvedValue({
      isDuplicate: false,
      eventId: 'event-1',
    });
    mockedQuery
      .mockResolvedValueOnce({ rows: [{ tenant_id: 'tenant-b' }] } as any)
      .mockResolvedValueOnce({ rows: [matchingReservation()] } as any);
    mockedHasuraRequest
      .mockResolvedValueOnce({
        insert_trustless_work_escrows_one: { ...escrowResponse, tenantId: 'tenant-b' },
      })
      .mockResolvedValueOnce({ update_reservations: { affected_rows: 1 } });

    await initializeEscrow(verifiedBody(), 'tenant-b', guestContext);

    expect(mockedQuery).toHaveBeenCalledWith(
      expect.stringContaining('tenant_id'),
      ['res-1']
    );
    const insertVars = mockedHasuraRequest.mock.calls[0][1] as any;
    expect(insertVars.object.tenantId).toBe('tenant-b');
    const linkMutation = mockedHasuraRequest.mock.calls[1][0] as string;
    const linkVars = mockedHasuraRequest.mock.calls[1][1] as any;
    expect(linkMutation).toContain('tenantId: { _eq: $tenantId }');
    expect(linkVars).toEqual(
      expect.objectContaining({ reservationId: 'res-1', tenantId: 'tenant-b' })
    );
  });

  it('rejects an unknown reservation before any escrow write', async () => {
    mockedLogAndCheckWebhookEvent.mockResolvedValue({
      isDuplicate: false,
      eventId: 'event-1',
    });
    mockedQuery.mockResolvedValueOnce({ rows: [] } as any);

    await expect(
      initializeEscrow(
        verifiedBody({ booking_metadata: { reservation_id: 'res-missing' } }),
        'safetrust',
        guestContext
      )
    ).rejects.toBeInstanceOf(ReservationNotFoundError);

    expect(mockedHasuraRequest).not.toHaveBeenCalled();
    expect(mockedMarkWebhookEventProcessed).not.toHaveBeenCalled();
  });

  it('rejects a reservation owned by another tenant before any escrow write', async () => {
    mockedLogAndCheckWebhookEvent.mockResolvedValue({
      isDuplicate: false,
      eventId: 'event-1',
    });
    mockedQuery.mockResolvedValueOnce({ rows: [{ tenant_id: 'tenant-other' }] } as any);

    await expect(
      initializeEscrow(verifiedBody(), 'safetrust', guestContext)
    ).rejects.toBeInstanceOf(TenantMismatchError);

    expect(mockedHasuraRequest).not.toHaveBeenCalled();
    expect(mockedMarkWebhookEventProcessed).not.toHaveBeenCalled();
  });

  it('links an existing escrow whose tenant matches on retry', async () => {
    mockedLogAndCheckWebhookEvent.mockResolvedValue({
      isDuplicate: true,
      eventId: 'event-retry',
      processed: false,
    });
    mockedQuery
      .mockResolvedValueOnce({ rows: [{ tenant_id: 'safetrust' }] } as any)
      .mockResolvedValueOnce({ rows: [matchingReservation()] } as any);
    mockedHasuraRequest
      .mockResolvedValueOnce({ insert_trustless_work_escrows_one: escrowResponse })
      .mockResolvedValueOnce({ update_reservations: { affected_rows: 1 } });

    const result = await initializeEscrow(verifiedBody(), 'safetrust', guestContext);

    expect(result.escrow).toEqual(escrowResponse);
    expect(mockedHasuraRequest).toHaveBeenCalledTimes(2);
    expect(mockedMarkWebhookEventProcessed).toHaveBeenCalledWith('event-retry', 'safetrust');
  });

  it('rejects an existing escrow owned by another tenant before linking', async () => {
    mockedLogAndCheckWebhookEvent.mockResolvedValue({
      isDuplicate: true,
      eventId: 'event-retry',
      processed: false,
    });
    mockedQuery.mockResolvedValueOnce({ rows: [{ tenant_id: 'safetrust' }] } as any);
    mockedHasuraRequest.mockResolvedValueOnce({
      insert_trustless_work_escrows_one: { ...escrowResponse, tenantId: 'tenant-other' },
    });

    await expect(
      initializeEscrow(verifiedBody(), 'safetrust', guestContext)
    ).rejects.toBeInstanceOf(TenantMismatchError);

    expect(mockedHasuraRequest).toHaveBeenCalledTimes(1);
    expect(mockedMarkWebhookEventProcessed).not.toHaveBeenCalled();
  });

  it('does not mark the event processed when escrow persistence fails', async () => {
    mockedLogAndCheckWebhookEvent.mockResolvedValue({
      isDuplicate: false,
      eventId: 'event-failure',
    });
    mockedQuery.mockResolvedValueOnce({ rows: [{ tenant_id: 'safetrust' }] } as any);
    mockedHasuraRequest.mockRejectedValue(
      new Error('Hasura request failed')
    );

    await expect(
      initializeEscrow(verifiedBody(), 'safetrust', guestContext)
    ).rejects.toThrow('Hasura request failed');

    expect(mockedMarkWebhookEventProcessed).not.toHaveBeenCalled();
  });

  it('rejects initialization when caller context is missing or server-agent flagged', async () => {
    mockedLogAndCheckWebhookEvent.mockResolvedValue({
      isDuplicate: false,
      eventId: 'event-no-auth',
    });

    await expect(
      initializeEscrow(verifiedBody(), 'safetrust')
    ).rejects.toBeInstanceOf(EscrowValidationError);

    await expect(
      initializeEscrow(verifiedBody(), 'safetrust', {
        callerUserId: 'agent-1',
        isServerAgent: true,
      })
    ).rejects.toBeInstanceOf(EscrowValidationError);

    expect(mockedHasuraRequest).not.toHaveBeenCalled();
    expect(mockedMarkWebhookEventProcessed).not.toHaveBeenCalled();
  });

  it('rejects initialization when reservation_id is missing', async () => {
    mockedLogAndCheckWebhookEvent.mockResolvedValue({
      isDuplicate: false,
      eventId: 'event-no-res',
    });

    await expect(
      initializeEscrow(
        validBody({ asset_issuer: USDC_TESTNET_ISSUER }),
        'safetrust',
        guestContext
      )
    ).rejects.toBeInstanceOf(EscrowValidationError);

    expect(mockedHasuraRequest).not.toHaveBeenCalled();
    expect(mockedMarkWebhookEventProcessed).not.toHaveBeenCalled();
  });

  it('rejects initialization when verification data is not found', async () => {
    mockedLogAndCheckWebhookEvent.mockResolvedValue({
      isDuplicate: false,
      eventId: 'event-missing-verification-data',
    });
    mockedQuery
      .mockResolvedValueOnce({ rows: [{ tenant_id: 'safetrust' }] } as any)
      .mockResolvedValueOnce({ rows: [] } as any);
    mockedHasuraRequest.mockResolvedValueOnce({
      insert_trustless_work_escrows_one: escrowResponse,
    });

    await expect(
      initializeEscrow(verifiedBody(), 'safetrust', guestContext)
    ).rejects.toBeInstanceOf(ReservationNotFoundError);

    expect(mockedHasuraRequest).toHaveBeenCalledTimes(1);
    expect(mockedMarkWebhookEventProcessed).not.toHaveBeenCalled();
  });

  it('marks escrow untrusted and rejects when escrow terms mismatch reservation', async () => {
    mockedLogAndCheckWebhookEvent.mockResolvedValue({
      isDuplicate: false,
      eventId: 'event-mismatch',
    });
    mockedQuery
      .mockResolvedValueOnce({ rows: [{ tenant_id: 'safetrust' }] } as any)
      .mockResolvedValueOnce({
        rows: [matchingReservation({ host_wallet: 'GOTHERHOST' })],
      } as any);
    mockedHasuraRequest.mockResolvedValueOnce({
      insert_trustless_work_escrows_one: escrowResponse,
    });

    await expect(
      initializeEscrow(verifiedBody(), 'safetrust', guestContext)
    ).rejects.toBeInstanceOf(EscrowValidationError);

    expect(mockedQuery).toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'untrusted'"),
      expect.any(Array)
    );
    expect(mockedHasuraRequest).toHaveBeenCalledTimes(1);
    expect(mockedMarkWebhookEventProcessed).not.toHaveBeenCalled();
  });
});

// ── persistEscrow ─────────────────────────────────────────────────────────────

describe('persistEscrow', () => {
  const escrowResponse = {
    id: 'escrow-uuid-1',
    contractId: 'contract-1',
    status: 'created',
    createdAt: '2026-01-01T00:00:00Z',
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('calls hasuraRequest and returns the created escrow', async () => {
    mockedHasuraRequest.mockResolvedValue({
      insert_trustless_work_escrows_one: escrowResponse,
    });

    const result = await persistEscrow(validPayload(), 'safetrust');

    expect(mockedHasuraRequest).toHaveBeenCalledTimes(1);
    expect(mockedHasuraRequest).toHaveBeenCalledWith(
      expect.stringContaining('InitializeEscrow'),
      expect.objectContaining({
        object: expect.objectContaining({
          contractId: 'contract-1',
          status: 'created',
          tenantId: 'safetrust',
        }),
      })
    );

    const mutation = mockedHasuraRequest.mock.calls[0][0] as string;
    expect(mutation).toContain('on_conflict');
    expect(mutation).toContain(
      'constraint: trustless_work_escrows_contract_id_key'
    );
    expect(mutation).toContain('update_columns: [contractId]');

    expect(result).toEqual(escrowResponse);

    const callArgs = mockedHasuraRequest.mock.calls[0][1] as any;
    expect(callArgs.object.escrowMetadata.roles).toMatchObject({
      approver: 'GAPPROVER',
      serviceProvider: 'GMARKER',
      releaseSigner: 'GRELEASER',
    });
    expect(callArgs.object).not.toHaveProperty('bookingMetadata');
  });

  it('does not trust payer-supplied receiver role metadata', async () => {
    mockedHasuraRequest.mockResolvedValue({
      insert_trustless_work_escrows_one: escrowResponse,
    });

    await persistEscrow(validPayload({
      raw: {
        ...validBody(),
        roles: { receiver: 'PAYER_CONTROLLED_WALLET' },
      } as any,
    }), 'safetrust');

    const callArgs = mockedHasuraRequest.mock.calls[0][1] as any;
    expect(callArgs.object.escrowMetadata.roles.receiver).toBeNull();
    expect(callArgs.object.escrowMetadata.roles.receiver).not.toBe('PAYER_CONTROLLED_WALLET');
  });

  it('writes the tenant passed by the caller instead of a literal', async () => {
    mockedHasuraRequest.mockResolvedValue({
      insert_trustless_work_escrows_one: escrowResponse,
    });

    await persistEscrow(validPayload(), 'tenant-b');

    const callArgs = mockedHasuraRequest.mock.calls[0][1] as any;
    expect(callArgs.object.tenantId).toBe('tenant-b');
  });

  it('throws when Hasura returns no escrow record', async () => {
    mockedHasuraRequest.mockResolvedValue({
      insert_trustless_work_escrows_one: undefined,
    });

    await expect(persistEscrow(validPayload(), 'safetrust')).rejects.toThrow(
      'Failed to insert escrow record'
    );
  });

  it('propagates Hasura errors upward', async () => {
    const err = Object.assign(new Error('Hasura request failed'), {
      details: [{ message: 'unique constraint violation' }],
    });
    mockedHasuraRequest.mockRejectedValue(err);

    await expect(persistEscrow(validPayload(), 'safetrust')).rejects.toThrow('Hasura request failed');
  });

  it('uses defaults for optional fields', async () => {
    mockedHasuraRequest.mockResolvedValue({
      insert_trustless_work_escrows_one: escrowResponse,
    });

    await persistEscrow(validPayload(), 'safetrust');

    const callArgs = mockedHasuraRequest.mock.calls[0][1] as any;
    expect(callArgs.object.contractId).toBe('contract-1');
    expect(callArgs.object.assetCode).toBe('USDC');
    expect(callArgs.object.resolver).toBeNull();
    expect(callArgs.object.bookingId).toBeUndefined();
  });
});

describe('isEscrowParty', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('authorizes against only the current Trustless Work V1 role metadata', async () => {
    mockedQuery.mockResolvedValueOnce({ rows: [{ is_party: true }] } as never);

    await expect(isEscrowParty('user-1', 'contract-1', 'tenant-1')).resolves.toBe(true);

    const [sql, params] = mockedQuery.mock.calls[0];
    expect(sql).toContain("escrow.escrow_metadata #>> '{roles,approver}'");
    expect(sql).toContain("escrow.escrow_metadata #>> '{roles,serviceProvider}'");
    expect(sql).toContain("escrow.escrow_metadata #>> '{roles,platformAddress}'");
    expect(sql).toContain("escrow.escrow_metadata #>> '{roles,releaseSigner}'");
    expect(sql).toContain("escrow.escrow_metadata #>> '{roles,disputeResolver}'");
    expect(sql).toContain("escrow.escrow_metadata #>> '{roles,receiver}'");
    expect(sql).not.toContain('escrow.approver,');
    expect(sql).not.toContain('escrow.marker,');
    expect(sql).not.toContain('escrow.releaser');
    expect(params).toEqual(['user-1', 'contract-1', 'tenant-1']);
  });
});

// ── linkReservationToEscrow ───────────────────────────────────────────────────

describe('linkReservationToEscrow', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('calls hasuraRequest with the correct reservationId and escrowId', async () => {
    mockedHasuraRequest.mockResolvedValue({
      update_reservations: { affected_rows: 1 },
    });

    await linkReservationToEscrow('res-1', 'escrow-1', 'safetrust');

    expect(mockedHasuraRequest).toHaveBeenCalledTimes(1);
    expect(mockedHasuraRequest).toHaveBeenCalledWith(
      expect.stringContaining('LinkEscrowToReservation'),
      expect.objectContaining({
        reservationId: 'res-1',
        escrowId: 'escrow-1',
        tenantId: 'safetrust',
      })
    );
  });

  it('throws when no reservation in the tenant matches', async () => {
    mockedHasuraRequest.mockResolvedValue({
      update_reservations: { affected_rows: 0 },
    });

    await expect(linkReservationToEscrow('res-1', 'escrow-1', 'safetrust')).rejects.toThrow(
      'Reservation res-1 was not linked'
    );
  });

  it('propagates Hasura errors upward', async () => {
    const err = Object.assign(new Error('Hasura request failed'), {
      details: [{ message: 'not found' }],
    });
    mockedHasuraRequest.mockRejectedValue(err);

    await expect(linkReservationToEscrow('res-missing', 'escrow-1', 'safetrust')).rejects.toThrow(
      'Hasura request failed'
    );
  });
});
