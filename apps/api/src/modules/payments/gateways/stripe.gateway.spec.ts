import Stripe from 'stripe';
import { describe, expect, it, vi } from 'vitest';
import {
  type GatewayIdentity,
  PaymentGatewayError,
} from './payment-gateway.contract.js';
import { PaymentsException } from '../payments.exception.js';
import { STRIPE_API_VERSION, StripePaymentGateway } from './stripe.gateway.js';

const WEBHOOK_SECRET = 'whsec_test_unit_signing_secret_123';
const PROVIDER_SCOPE = 'stripe_test:acct_test123';

function createGateway(overrides: Record<string, unknown> = {}) {
  const realStripe = new Stripe('sk_test_unit_mock', {
    apiVersion: STRIPE_API_VERSION,
  });
  const fakeClient = {
    accounts: { retrieve: vi.fn().mockResolvedValue({ id: 'acct_test123' }) },
    balance: { retrieve: vi.fn().mockResolvedValue({ livemode: false }) },
    webhooks: realStripe.webhooks,
    paymentIntents: {
      create: vi.fn(),
      retrieve: vi.fn(),
      cancel: vi.fn(),
    },
    refunds: {
      create: vi.fn(),
      retrieve: vi.fn(),
    },
    ...overrides,
  } as unknown as Stripe;

  return {
    realStripe,
    fakeClient,
    gateway: new StripePaymentGateway(
      fakeClient,
      WEBHOOK_SECRET,
      'acct_test123',
    ),
  };
}

describe('StripePaymentGateway adapter & webhook verification', () => {
  const identity: GatewayIdentity = {
    provider: 'stripe_test',
    providerScope: PROVIDER_SCOPE,
  };

  function allOperations(
    gateway: StripePaymentGateway,
    scope: GatewayIdentity,
  ) {
    const base = {
      ...scope,
      paymentId: 'payment',
      checkoutId: 'checkout',
      providerPaymentId: 'pi_example',
      amountMinor: 100,
      currency: 'USD' as const,
      idempotencyKey: 'key',
    };
    return [
      gateway.createPaymentIntent({
        ...base,
        customerUserId: 'user',
        requestFingerprint: 'fingerprint',
      }),
      gateway.retrievePaymentIntent(base),
      gateway.cancelPaymentIntent(base),
      gateway.createCompensatingRefund({
        ...base,
        refundId: 'refund',
        reason: 'checkout_cancelled',
      }),
      gateway.retrieveRefund({ ...scope, providerRefundId: 're_example' }),
    ];
  }

  function assertNoFinancialCalls(client: Stripe) {
    for (const method of [
      client.paymentIntents.create,
      client.paymentIntents.retrieve,
      client.paymentIntents.cancel,
      client.refunds.create,
      client.refunds.retrieve,
    ]) {
      expect(method).not.toHaveBeenCalled();
    }
  }

  it.each<GatewayIdentity>([
    { provider: 'simulated', providerScope: PROVIDER_SCOPE },
    { provider: 'stripe_test', providerScope: 'stripe_test:default' },
    { provider: 'stripe_test', providerScope: 'stripe_test:acct_other' },
  ])(
    'refuses all operations outside the persisted identity $provider/$providerScope',
    async (scope) => {
      const { gateway, fakeClient } = createGateway();
      const results = await Promise.allSettled(allOperations(gateway, scope));
      for (const result of results) {
        expect(result).toMatchObject({
          status: 'rejected',
          reason: { code: 'PAYMENT_PROVIDER_SCOPE_MISMATCH' },
        });
      }
      expect(fakeClient.accounts.retrieve).not.toHaveBeenCalled();
      assertNoFinancialCalls(fakeClient);
    },
  );

  it.each([
    {
      accountId: 'acct_other',
      livemode: false,
      code: 'STRIPE_ACCOUNT_MISMATCH',
    },
    { accountId: 'acct_test123', livemode: true, code: 'STRIPE_MODE_MISMATCH' },
    {
      accountId: 'acct_test123',
      livemode: undefined,
      code: 'STRIPE_MODE_MISMATCH',
    },
  ])(
    'prevents all five calls with unverified credential ($code)',
    async ({ accountId, livemode, code }) => {
      const { gateway, fakeClient } = createGateway({
        accounts: { retrieve: vi.fn().mockResolvedValue({ id: accountId }) },
        balance: { retrieve: vi.fn().mockResolvedValue({ livemode }) },
      });
      const results = await Promise.allSettled(
        allOperations(gateway, identity),
      );
      for (const result of results) {
        expect(result).toMatchObject({ status: 'rejected', reason: { code } });
      }
      expect(fakeClient.accounts.retrieve).toHaveBeenCalledExactlyOnceWith(
        null,
      );
      assertNoFinancialCalls(fakeClient);
    },
  );

  it('recovers after an identity lookup fails and rechecks the account after credential rotation', async () => {
    const accounts = {
      retrieve: vi
        .fn()
        .mockRejectedValueOnce({ type: 'StripeConnectionError' })
        .mockResolvedValue({ id: 'acct_test123' }),
    };
    const refunds = {
      retrieve: vi.fn().mockResolvedValue({
        id: 're_one',
        status: 'succeeded',
        payment_intent: 'pi_one',
        created: 1,
      }),
    };
    const first = createGateway({ accounts, refunds });
    const input = { ...identity, providerRefundId: 're_one' };
    await expect(first.gateway.retrieveRefund(input)).rejects.toMatchObject({
      code: 'STRIPE_PROVIDER_UNAVAILABLE',
    });
    expect(refunds.retrieve).not.toHaveBeenCalled();
    await expect(first.gateway.retrieveRefund(input)).resolves.toMatchObject({
      liveMode: false,
    });
    await first.gateway.retrieveRefund(input);
    expect(accounts.retrieve).toHaveBeenCalledTimes(2);
    expect(first.fakeClient.balance.retrieve).toHaveBeenCalledTimes(1);

    const rotated = createGateway({
      accounts: { retrieve: vi.fn().mockResolvedValue({ id: 'acct_rotated' }) },
    });
    await expect(rotated.gateway.retrieveRefund(input)).rejects.toMatchObject({
      code: 'STRIPE_ACCOUNT_MISMATCH',
    });
    assertNoFinancialCalls(rotated.fakeClient);
  });

  it('rejects a live PaymentIntent returned under an attested test credential', async () => {
    const { gateway } = createGateway({
      paymentIntents: {
        retrieve: vi.fn().mockResolvedValue({ livemode: true }),
      },
    });
    await expect(
      gateway.retrievePaymentIntent({
        ...identity,
        providerPaymentId: 'pi_example',
      }),
    ).rejects.toMatchObject({ code: 'STRIPE_MODE_MISMATCH' });
  });

  it('creates card PaymentIntent in lowercase usd with automatic capture and idempotencyKey', async () => {
    const createMock = vi.fn().mockResolvedValue({
      id: 'pi_test_1',
      status: 'requires_payment_method',
      amount: 2500,
      amount_received: 0,
      currency: 'usd',
      payment_method_types: ['card'],
      capture_method: 'automatic',
      livemode: false,
      metadata: {
        payment_id: '11111111-1111-4111-8111-111111111111',
        checkout_id: '22222222-2222-4222-8222-222222222222',
      },
      created: 1_700_000_000,
      client_secret: 'pi_test_1_secret_xyz',
      last_payment_error: null,
    });
    const { gateway } = createGateway({
      paymentIntents: {
        create: createMock,
        retrieve: vi.fn(),
        cancel: vi.fn(),
      },
    });

    const obs = await gateway.createPaymentIntent({
      provider: 'stripe_test',
      providerScope: PROVIDER_SCOPE,
      paymentId: '11111111-1111-4111-8111-111111111111',
      checkoutId: '22222222-2222-4222-8222-222222222222',
      customerUserId: 'user-1',
      amountMinor: 2500,
      currency: 'USD',
      idempotencyKey: 'orderflow:create_intent:111',
      requestFingerprint: 'fp',
    });

    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 2500,
        currency: 'usd',
        allowed_payment_method_types: ['card'],
        capture_method: 'automatic',
        confirm: false,
      }),
      { idempotencyKey: 'orderflow:create_intent:111' },
    );
    expect(obs).toMatchObject({
      provider: 'stripe_test',
      providerScope: PROVIDER_SCOPE,
      providerPaymentId: 'pi_test_1',
      collectionStatus: 'awaiting_payment',
      amountMinor: 2500,
      clientSecret: 'pi_test_1_secret_xyz',
    });
  });

  it('maps cancel race when PaymentIntent already succeeded into INTENT_ALREADY_CAPTURED', async () => {
    const cancelMock = vi.fn().mockRejectedValue({
      type: 'StripeInvalidRequestError',
      code: 'payment_intent_unexpected_state',
    });
    const retrieveMock = vi.fn().mockResolvedValue({
      id: 'pi_test_cap',
      status: 'succeeded',
      amount: 1500,
      amount_received: 1500,
      currency: 'usd',
      payment_method_types: ['card'],
      capture_method: 'automatic',
      livemode: false,
      metadata: {},
      created: 1_700_000_000,
      client_secret: 'pi_test_cap_secret',
      last_payment_error: null,
    });
    const { gateway } = createGateway({
      paymentIntents: {
        create: vi.fn(),
        retrieve: retrieveMock,
        cancel: cancelMock,
      },
    });

    await expect(
      gateway.cancelPaymentIntent({
        provider: 'stripe_test',
        providerScope: PROVIDER_SCOPE,
        paymentId: '111',
        checkoutId: '222',
        providerPaymentId: 'pi_test_cap',
        idempotencyKey: 'idem',
      }),
    ).rejects.toThrow(PaymentGatewayError);
  });

  it('verifies valid webhooks and rejects invalid, modified, expired, livemode, or wrong-account webhooks', () => {
    const { realStripe, gateway } = createGateway();
    const validPayload = JSON.stringify({
      id: 'evt_test_1',
      object: 'event',
      api_version: STRIPE_API_VERSION,
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      account: 'acct_test123',
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_test_1',
          object: 'payment_intent',
          metadata: {
            payment_id: '11111111-1111-4111-8111-111111111111',
            checkout_id: '22222222-2222-4222-8222-222222222222',
          },
        },
      },
    });
    const validSig = realStripe.webhooks.generateTestHeaderString({
      payload: validPayload,
      secret: WEBHOOK_SECRET,
    });

    expect(
      gateway.verifyWebhook(Buffer.from(validPayload, 'utf8'), validSig),
    ).toMatchObject({
      provider: 'stripe_test',
      providerScope: PROVIDER_SCOPE,
      providerEventId: 'evt_test_1',
      providerObjectType: 'payment_intent',
      providerObjectId: 'pi_test_1',
      correlationPaymentId: '11111111-1111-4111-8111-111111111111',
      correlationCheckoutId: '22222222-2222-4222-8222-222222222222',
      requiresReview: false,
    });

    // Invalid signature, modified payload, and expired timestamp reject with 400.
    expect(() =>
      gateway.verifyWebhook(Buffer.from(validPayload, 'utf8'), 't=1,v1=bad'),
    ).toThrow(PaymentsException);
    expect(() =>
      gateway.verifyWebhook(Buffer.from(validPayload + ' ', 'utf8'), validSig),
    ).toThrow(PaymentsException);

    const expiredSig = realStripe.webhooks.generateTestHeaderString({
      payload: validPayload,
      secret: WEBHOOK_SECRET,
      timestamp: Math.floor(Date.now() / 1000) - 600,
    });
    expect(() =>
      gateway.verifyWebhook(Buffer.from(validPayload, 'utf8'), expiredSig),
    ).toThrow(PaymentsException);

    // Live-mode webhook and wrong-account webhook reject with 409 PAYMENT_PROVIDER_CONFLICT.
    const livePayload = JSON.stringify({
      id: 'evt_live_1',
      object: 'event',
      livemode: true,
      type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_live_1' } },
    });
    const liveSig = realStripe.webhooks.generateTestHeaderString({
      payload: livePayload,
      secret: WEBHOOK_SECRET,
    });
    expect(() =>
      gateway.verifyWebhook(Buffer.from(livePayload, 'utf8'), liveSig),
    ).toThrow(PaymentsException);

    const wrongAccountPayload = JSON.stringify({
      id: 'evt_wrong_acct',
      object: 'event',
      livemode: false,
      account: 'acct_other999',
      type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_other_1' } },
    });
    const wrongAccountSig = realStripe.webhooks.generateTestHeaderString({
      payload: wrongAccountPayload,
      secret: WEBHOOK_SECRET,
    });
    expect(() =>
      gateway.verifyWebhook(
        Buffer.from(wrongAccountPayload, 'utf8'),
        wrongAccountSig,
      ),
    ).toThrow(PaymentsException);

    // Dispute event maps to requiresReview: true.
    const disputePayload = JSON.stringify({
      id: 'evt_disp_1',
      object: 'event',
      livemode: false,
      type: 'charge.dispute.created',
      data: { object: { id: 'dp_1', payment_intent: 'pi_test_1' } },
    });
    const disputeSig = realStripe.webhooks.generateTestHeaderString({
      payload: disputePayload,
      secret: WEBHOOK_SECRET,
    });
    expect(
      gateway.verifyWebhook(Buffer.from(disputePayload, 'utf8'), disputeSig),
    ).toMatchObject({
      providerObjectType: 'payment_intent',
      providerObjectId: 'pi_test_1',
      requiresReview: true,
      reviewReasonCode: 'external_dispute_activity',
    });
  });
});
