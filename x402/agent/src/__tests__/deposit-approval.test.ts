import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { DepositSubmissionError, SafeTrustApiClient } from '../api';
import { SpendingLedger, getDefaultUsdcContract } from '../payments';
import { createBookingAgentServer } from '../server';
import { TEST_SESSION_TOKEN, jsonResponse } from './helpers/backend-contract';

const PLATFORM_WALLET = 'GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57';
const TESTNET_USDC = getDefaultUsdcContract('testnet');
const BASE_URL = 'https://testnet.safetrust.local';
const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 21));

function makeLedger(): SpendingLedger {
  return new SpendingLedger({
    maxFeePerCallUsdc: 0.1,
    feeBudgetUsdc: 0.5,
    maxDepositUsdc: 50,
    network: 'testnet',
    expectedPayTo: PLATFORM_WALLET,
    expectedAssetContract: TESTNET_USDC,
  });
}

function urlOf(input: Parameters<typeof globalThis.fetch>[0]): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
}

function approvalBody(
  overrides: Partial<Record<string, unknown>> = {}
): Record<string, unknown> {
  const future = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  return {
    id: 'approval-7',
    status: 'pending',
    reservation_id: 'res_42',
    apartment: {
      id: 'p1',
      name: 'Villa Arenal Vista',
      location: 'La Fortuna, Alajuela',
      image_url: null,
    },
    check_in: '2027-01-10T15:00:00.000Z',
    check_out: '2027-01-13T11:00:00.000Z',
    deposit: '45.0000000',
    remaining: '105.0000000',
    total: '150.0000000',
    currency: 'USDC',
    expires_at: future,
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

function makeApi(baseFetch: typeof globalThis.fetch) {
  return new SafeTrustApiClient({
    baseUrl: BASE_URL,
    ledger: makeLedger(),
    secretKey: Keypair.random().secret(),
    sessionToken: TEST_SESSION_TOKEN,
    baseFetch,
  });
}

describe('deposit approvals (issue #943)', () => {
  it('asks with the reservation id only: the guest is shown the server amounts', async () => {
    let sent: { url: string; method?: string; body?: unknown } | undefined;
    const api = makeApi(async (input, init) => {
      sent = {
        url: urlOf(input),
        method: init?.method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      };
      return jsonResponse(approvalBody(), 201);
    });

    // Not part of the wire contract: amounts are the server's business.
    const approval = await api.requestDepositApproval({ bookingId: 'res_42' });

    expect(sent?.url).toBe(`${BASE_URL}/api/v1/agent/approvals`);
    expect(sent?.method).toBe('POST');
    expect(sent?.body).toEqual({ reservation_id: 'res_42' });
    expect(approval).toMatchObject({
      approvalId: 'approval-7',
      status: 'pending',
      approved: false,
      bookingId: 'res_42',
      propertyName: 'Villa Arenal Vista',
      depositUsdc: 45,
      remainingUsdc: 105,
      totalUsdc: 150,
      currency: 'USDC',
    });
    expect(approval.next_step).toContain('Approval requested.');
    expect(approval.next_step).toContain('Waiting for the guest');
  });

  it('hands the human the configured approvals page link', async () => {
    const api = makeApi(async () =>
      jsonResponse(approvalBody({ approval_url: 'https://app.safetrust.example/approvals/approval-7' }), 201)
    );

    const approval = await api.requestDepositApproval({ bookingId: 'res_42' });

    expect(approval.approvalUrl).toBe('https://app.safetrust.example/approvals/approval-7');
    expect(approval.next_step).toContain('https://app.safetrust.example/approvals/approval-7');
    expect(approval.approved).toBe(false);
  });

  it('a retry (200, the live request) is not announced as a new request', async () => {
    const api = makeApi(async () => jsonResponse(approvalBody(), 200));

    const approval = await api.requestDepositApproval({ bookingId: 'res_42' });

    expect(approval.next_step).not.toContain('Approval requested.');
    expect(approval.next_step).toContain('Waiting for the guest');
  });

  it('reads the answer and treats approved as the only unlock', async () => {
    const api = makeApi(async () => jsonResponse(approvalBody({ status: 'approved' })));

    const approval = await api.getDepositApproval('approval-7');

    expect(approval.approved).toBe(true);
    expect(approval.status).toBe('approved');
    expect(approval.next_step).toContain('Call fund_deposit');
  });

  it('does not call a lapsed pending request approved even if the server still says pending', async () => {
    const api = makeApi(async () =>
      jsonResponse(approvalBody({ status: 'pending', expires_at: new Date(Date.now() - 1000).toISOString() }))
    );

    const approval = await api.getDepositApproval('approval-7');

    expect(approval.status).toBe('expired');
    expect(approval.approved).toBe(false);
    expect(approval.next_step).toContain('expired without an answer');
  });

  it('a declined request tells the agent to ask instead of submitting', async () => {
    const api = makeApi(async () =>
      jsonResponse(
        approvalBody({ status: 'declined', decided_at: new Date().toISOString() })
      )
    );

    const approval = await api.getDepositApproval('approval-7');

    expect(approval.approved).toBe(false);
    expect(approval.next_step).toContain('declined');
    expect(approval.decidedAt).toEqual(expect.any(String));
  });

  it('a used request says the approval was already spent', async () => {
    const api = makeApi(async () => jsonResponse(approvalBody({ status: 'used' })));

    const approval = await api.getDepositApproval('approval-7');

    expect(approval.approved).toBe(false);
    expect(approval.next_step).toContain('already used');
  });

  it('surfaces the waiting approval id when /submit is refused with 403', async () => {
    const api = makeApi(async () =>
      jsonResponse(
        {
          success: false,
          error: "This deposit needs the guest's approval before the agent can submit it",
          code: 'approval_required',
          approval_id: 'approval-7',
          approval_status: 'pending',
        },
        403
      )
    );

    const error = await api
      .submitSignedDeposit({
        bookingId: 'res_42',
        contractId: CONTRACT_ID,
        signedXdr: 'AAAA',
        txHash: 'hash',
        amountUsdc: 45,
      })
      .catch((e) => e);

    expect(error).toBeInstanceOf(DepositSubmissionError);
    expect(error.message).toContain('403');
    expect(error.message).toContain('approval-7');
    expect(error.message).toContain('get_deposit_approval');
    expect(error.definitive).toBe(true);
  });

  it('tells the agent to ask first when the 403 is an approval refusal with no request yet', async () => {
    const api = makeApi(async () =>
      jsonResponse(
        {
          success: false,
          error: "This deposit needs the guest's approval",
          code: 'approval_required',
          approval_status: 'none',
        },
        403
      )
    );

    const error = await api
      .submitSignedDeposit({
        bookingId: 'res_42',
        contractId: CONTRACT_ID,
        signedXdr: 'AAAA',
        txHash: 'hash',
        amountUsdc: 45,
      })
      .catch((e) => e);

    expect(error.message).toContain('request_deposit_approval');
  });

  it('never throws on a non-JSON 403 body and keeps the original text', async () => {
    const api = makeApi(
      async () => new Response('Forbidden', { status: 403, headers: { 'Content-Type': 'text/plain' } })
    );

    const error = await api
      .submitSignedDeposit({
        bookingId: 'res_42',
        contractId: CONTRACT_ID,
        signedXdr: 'AAAA',
        txHash: 'hash',
        amountUsdc: 45,
      })
      .catch((e) => e);

    expect(error).toBeInstanceOf(DepositSubmissionError);
    expect(error.message).toContain('Forbidden');
    // An unparseable body says nothing about approvals, so no approval advice is
    // bolted onto it.
    expect(error.message).not.toContain('request_deposit_approval');
    expect(error.message).not.toContain("guest's approval");
    expect(error.definitive).toBe(true);
  });

  it('leaves an ownership 403 alone instead of sending the agent after an approval', async () => {
    const api = makeApi(async () =>
      jsonResponse(
        { success: false, error: 'Not your reservation', code: 'forbidden' },
        403
      )
    );

    const error = await api
      .submitSignedDeposit({
        bookingId: 'res_42',
        contractId: CONTRACT_ID,
        signedXdr: 'AAAA',
        txHash: 'hash',
        amountUsdc: 45,
      })
      .catch((e) => e);

    expect(error).toBeInstanceOf(DepositSubmissionError);
    expect(error.message).toContain('Not your reservation');
    expect(error.message).not.toContain('request_deposit_approval');
    expect(error.definitive).toBe(true);
  });

  it('exposes both approval tools to the model as free tools', async () => {
    const context = createBookingAgentServer({
      apiClient: makeApi(async () => jsonResponse(approvalBody(), 201)),
      secretKey: Keypair.random().secret(),
      sessionToken: TEST_SESSION_TOKEN,
      allowFallbackConfirmation: true,
      spendingConfig: {
        maxFeePerCallUsdc: 0.1,
        feeBudgetUsdc: 0.5,
        maxDepositUsdc: 50,
        network: 'testnet',
        expectedPayTo: PLATFORM_WALLET,
        expectedAssetContract: TESTNET_USDC,
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'approval-client', version: '1.0.0' }, { capabilities: {} });
    await Promise.all([context.server.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining(['request_deposit_approval', 'get_deposit_approval'])
    );

    const requested = await client.callTool({
      name: 'request_deposit_approval',
      arguments: { booking_id: 'res_42' },
    });
    const requestedPayload = JSON.parse(
      (requested as { content: Array<{ text: string }> }).content[0].text
    );
    expect(requestedPayload).toMatchObject({
      approval_id: 'approval-7',
      status: 'pending',
      approved: false,
      deposit_usdc: 45,
      asset_code: 'USDC',
    });
    expect(requestedPayload.next_step).toContain('do not sign or submit the deposit yourself')

    await client.close();
  });
});
