'use strict';

// The escrow insert and the reservation link are SQL repository calls; mock
// them at the repository boundary so the remaining queries (tenant and
// verification lookups) still run, in order, on the db/pool query mock.
jest.mock('../../repositories/escrow.repository', () => ({
  upsertInitializedEscrow: jest.fn(),
}));

jest.mock('../../repositories/reservation.repository', () => ({
  ...jest.requireActual('../../repositories/reservation.repository'),
  linkEscrowToReservation: jest.fn(),
}));

jest.mock('../../db/pool', () => {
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
import { upsertInitializedEscrow } from '../../repositories/escrow.repository';
import { linkEscrowToReservation } from '../../repositories/reservation.repository';
import { query } from '../../db/pool';
import { TenantMismatchError } from '../../db/tenant';
import {
  logAndCheckWebhookEvent,
  markWebhookEventProcessed,
} from '../../repositories/webhook-event.repository';

const mockedUpsertEscrow = upsertInitializedEscrow as jest.MockedFunction<typeof upsertInitializedEscrow>;
const mockedLinkReservation = linkEscrowToReservation as jest.MockedFunction<typeof linkEscrowToReservation>;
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
    expect(mockedUpsertEscrow).not.toHaveBeenCalled();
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
    mockedUpsertEscrow.mockResolvedValueOnce(escrowResponse as any);
    mockedLinkReservation.mockResolvedValueOnce(undefined);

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
    mockedUpsertEscrow.mockResolvedValueOnce(escrowResponse as any);
    mockedLinkReservation.mockResolvedValueOnce(undefined);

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
    expect(mockedUpsertEscrow).toHaveBeenCalledTimes(1);
    expect(mockedLinkReservation).toHaveBeenCalledTimes(1);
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
    mockedUpsertEscrow.mockResolvedValueOnce({ ...escrowResponse, tenantId: 'tenant-b' } as any);
    mockedLinkReservation.mockResolvedValueOnce(undefined);

    await initializeEscrow(verifiedBody(), 'tenant-b', guestContext);

    expect(mockedQuery).toHaveBeenCalledWith(
      expect.stringContaining('tenant_id'),
      ['res-1']
    );
    expect(mockedUpsertEscrow.mock.calls[0][1]).toBe('tenant-b');
    const [linkedReservationId, , linkTenantId] = mockedLinkReservation.mock.calls[0];
    expect(linkedReservationId).toBe('res-1');
    expect(linkTenantId).toBe('tenant-b');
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

    expect(mockedUpsertEscrow).not.toHaveBeenCalled();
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

    expect(mockedUpsertEscrow).not.toHaveBeenCalled();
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
    mockedUpsertEscrow.mockResolvedValueOnce(escrowResponse as any);
    mockedLinkReservation.mockResolvedValueOnce(undefined);

    const result = await initializeEscrow(verifiedBody(), 'safetrust', guestContext);

    expect(result.escrow).toEqual(escrowResponse);
    expect(mockedUpsertEscrow).toHaveBeenCalledTimes(1);
    expect(mockedLinkReservation).toHaveBeenCalledTimes(1);
    expect(mockedMarkWebhookEventProcessed).toHaveBeenCalledWith('event-retry', 'safetrust');
  });

  it('rejects an existing escrow owned by another tenant before linking', async () => {
    mockedLogAndCheckWebhookEvent.mockResolvedValue({
      isDuplicate: true,
      eventId: 'event-retry',
      processed: false,
    });
    mockedQuery.mockResolvedValueOnce({ rows: [{ tenant_id: 'safetrust' }] } as any);
    mockedUpsertEscrow.mockResolvedValueOnce({ ...escrowResponse, tenantId: 'tenant-other' } as any);

    await expect(
      initializeEscrow(verifiedBody(), 'safetrust', guestContext)
    ).rejects.toBeInstanceOf(TenantMismatchError);

    expect(mockedUpsertEscrow).toHaveBeenCalledTimes(1);
    expect(mockedLinkReservation).not.toHaveBeenCalled();
    expect(mockedMarkWebhookEventProcessed).not.toHaveBeenCalled();
  });

  it('does not mark the event processed when escrow persistence fails', async () => {
    mockedLogAndCheckWebhookEvent.mockResolvedValue({
      isDuplicate: false,
      eventId: 'event-failure',
    });
    mockedQuery.mockResolvedValueOnce({ rows: [{ tenant_id: 'safetrust' }] } as any);
    mockedUpsertEscrow.mockRejectedValue(new Error('escrow insert failed'));

    await expect(
      initializeEscrow(verifiedBody(), 'safetrust', guestContext)
    ).rejects.toThrow('escrow insert failed');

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

    expect(mockedUpsertEscrow).not.toHaveBeenCalled();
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

    expect(mockedUpsertEscrow).not.toHaveBeenCalled();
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
    mockedUpsertEscrow.mockResolvedValueOnce(escrowResponse as any);

    await expect(
      initializeEscrow(verifiedBody(), 'safetrust', guestContext)
    ).rejects.toBeInstanceOf(ReservationNotFoundError);

    expect(mockedUpsertEscrow).toHaveBeenCalledTimes(1);
    expect(mockedLinkReservation).not.toHaveBeenCalled();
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
    mockedUpsertEscrow.mockResolvedValueOnce(escrowResponse as any);

    await expect(
      initializeEscrow(verifiedBody(), 'safetrust', guestContext)
    ).rejects.toBeInstanceOf(EscrowValidationError);

    expect(mockedQuery).toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'untrusted'"),
      expect.any(Array)
    );
    expect(mockedUpsertEscrow).toHaveBeenCalledTimes(1);
    expect(mockedLinkReservation).not.toHaveBeenCalled();
    expect(mockedMarkWebhookEventProcessed).not.toHaveBeenCalled();
  });
});

// ── persistEscrow ─────────────────────────────────────────────────────────────

describe('persistEscrow', () => {
  const escrowResponse = {
    id: 'escrow-uuid-1',
    contractId: 'contract-1',
    status: 'created',
    createdAt: '2026-01-01T00:00:00.000Z',
    tenantId: 'safetrust',
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('upserts through the escrow repository and returns the stored escrow', async () => {
    mockedUpsertEscrow.mockResolvedValue(escrowResponse as any);

    const result = await persistEscrow(validPayload(), 'safetrust');

    expect(mockedUpsertEscrow).toHaveBeenCalledTimes(1);
    const [input, tenantId] = mockedUpsertEscrow.mock.calls[0];
    expect(tenantId).toBe('safetrust');
    expect(input).toMatchObject({
      contractId: 'contract-1',
      marker: 'GMARKER',
      approver: 'GAPPROVER',
      releaser: 'GRELEASER',
      escrowType: 'single_release',
      assetCode: 'USDC',
      amount: 100,
    });
    expect(input.escrowMetadata.roles).toMatchObject({
      approver: 'GAPPROVER',
      serviceProvider: 'GMARKER',
      releaseSigner: 'GRELEASER',
    });
    expect(input).not.toHaveProperty('bookingMetadata');
    expect(result).toEqual(escrowResponse);
  });

  it('does not trust payer-supplied receiver role metadata', async () => {
    mockedUpsertEscrow.mockResolvedValue(escrowResponse as any);

    await persistEscrow(validPayload({
      raw: {
        ...validBody(),
        roles: { receiver: 'PAYER_CONTROLLED_WALLET' },
      } as any,
    }), 'safetrust');

    const [input] = mockedUpsertEscrow.mock.calls[0];
    const roles = input.escrowMetadata.roles as Record<string, unknown>;
    expect(roles.receiver).toBeNull();
    expect(roles.receiver).not.toBe('PAYER_CONTROLLED_WALLET');
  });

  it('writes the tenant passed by the caller instead of a literal', async () => {
    mockedUpsertEscrow.mockResolvedValue(escrowResponse as any);

    await persistEscrow(validPayload(), 'tenant-b');

    expect(mockedUpsertEscrow.mock.calls[0][1]).toBe('tenant-b');
  });

  it('propagates repository errors upward', async () => {
    mockedUpsertEscrow.mockRejectedValue(new Error('Failed to insert escrow record'));

    await expect(persistEscrow(validPayload(), 'safetrust')).rejects.toThrow(
      'Failed to insert escrow record'
    );
  });

  it('uses defaults for optional fields', async () => {
    mockedUpsertEscrow.mockResolvedValue(escrowResponse as any);

    await persistEscrow(validPayload(), 'safetrust');

    const [input] = mockedUpsertEscrow.mock.calls[0];
    expect(input.contractId).toBe('contract-1');
    expect(input.assetCode).toBe('USDC');
    expect(input.resolver).toBeNull();
    expect(input).not.toHaveProperty('bookingId');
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

  it('links through the reservation repository with the tenant', async () => {
    mockedLinkReservation.mockResolvedValue(undefined);

    await linkReservationToEscrow('res-1', 'escrow-1', 'safetrust');

    expect(mockedLinkReservation).toHaveBeenCalledTimes(1);
    expect(mockedLinkReservation).toHaveBeenCalledWith('res-1', 'escrow-1', 'safetrust');
  });

  it('propagates repository errors upward', async () => {
    mockedLinkReservation.mockRejectedValue(
      new Error('Reservation res-1 was not linked: no matching pending unlinked reservation for tenant safetrust')
    );

    await expect(linkReservationToEscrow('res-1', 'escrow-1', 'safetrust')).rejects.toThrow(
      'Reservation res-1 was not linked'
    );
  });
});
