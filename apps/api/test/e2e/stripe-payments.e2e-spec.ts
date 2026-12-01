import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { eq, sql } from 'drizzle-orm';
import Stripe from 'stripe';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import {
  account,
  session,
  user,
} from '../../src/infrastructure/database/schema/auth.schema.js';
import { inventoryItems } from '../../src/modules/inventory/inventory.tables.js';
import { checkouts } from '../../src/modules/orders/orders.tables.js';
import {
  STRIPE_API_VERSION,
  STRIPE_CLIENT,
} from '../../src/modules/payments/gateways/stripe.gateway.js';
import { PaymentReconciliationService } from '../../src/modules/payments/payment-reconciliation.service.js';
import {
  paymentGatewayOperations,
  paymentProviderEvents,
  paymentRefunds,
  payments,
} from '../../src/modules/payments/payments.tables.js';
import {
  setGlobalRole,
  signIn,
  signUp,
  TRUSTED_ORIGIN,
} from '../support/auth-fixtures.js';
import { createTestApp } from '../support/create-test-app.js';

const WEBHOOK_SECRET = 'whsec_e2e_stripe_test_secret_12345';
const ACCOUNT_ID = 'acct_e2e123';

const SAVED_ENV = {
  PAYMENTS_PROVIDER: process.env.PAYMENTS_PROVIDER,
  STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET,
  STRIPE_ACCOUNT_ID: process.env.STRIPE_ACCOUNT_ID,
};

interface FakeStripeIntent {
  id: string;
  object: 'payment_intent';
  amount: number;
  amount_received: number;
  currency: string;
  payment_method_types: string[];
  capture_method: string;
  livemode: boolean;
  metadata: Record<string, string>;
  created: number;
  client_secret: string;
  status: Stripe.PaymentIntent.Status;
  last_payment_error: null | { code?: string };
}

interface FakeStripeRefund {
  id: string;
  object: 'refund';
  charge?: string;
  payment_intent: string;
  amount: number;
  currency: string;
  metadata: Record<string, string>;
  created: number;
  status: string;
  failure_reason?: string;
}

class FakeStripeBackend {
  readonly realStripe = new Stripe('sk_test_e2e_mock', {
    apiVersion: STRIPE_API_VERSION,
  });
  readonly intents = new Map<string, FakeStripeIntent>();
  readonly refunds = new Map<string, FakeStripeRefund>();
  readonly idempotency = new Map<string, unknown>();
  dropNextCreateResponse = false;
  createIntentRequests = 0;
  createRefundRequests = 0;

  reset() {
    this.intents.clear();
    this.refunds.clear();
    this.idempotency.clear();
    this.dropNextCreateResponse = false;
    this.createIntentRequests = 0;
    this.createRefundRequests = 0;
  }

  asClient(): Stripe {
    return {
      accounts: { retrieve: async () => ({ id: ACCOUNT_ID }) },
      balance: { retrieve: async () => ({ livemode: false }) },
      webhooks: this.realStripe.webhooks,
      paymentIntents: {
        create: async (
          params: Stripe.PaymentIntentCreateParams,
          opts?: Stripe.RequestOptions,
        ) => {
          this.createIntentRequests += 1;
          const key = opts?.idempotencyKey;
          let pi: FakeStripeIntent;
          if (key && this.idempotency.has(key)) {
            pi = this.idempotency.get(key) as FakeStripeIntent;
          } else {
            const id = `pi_e2e_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
            pi = {
              id,
              object: 'payment_intent',
              amount: params.amount,
              amount_received: 0,
              currency: params.currency,
              payment_method_types: params.allowed_payment_method_types ?? [
                'card',
              ],
              capture_method: params.capture_method ?? 'automatic',
              livemode: false,
              metadata: (params.metadata as Record<string, string>) ?? {},
              created: Math.floor(Date.now() / 1000),
              client_secret: `${id}_secret_${randomUUID().slice(0, 8)}`,
              status: 'requires_payment_method',
              last_payment_error: null,
            };
            this.intents.set(id, pi);
            if (key) this.idempotency.set(key, pi);
          }

          if (this.dropNextCreateResponse) {
            this.dropNextCreateResponse = false;
            throw { type: 'StripeConnectionError', statusCode: 503 };
          }
          return pi;
        },
        retrieve: async (id: string) => {
          const pi = this.intents.get(id);
          if (!pi) {
            throw { type: 'StripeInvalidRequestError', statusCode: 404 };
          }
          return pi;
        },
        cancel: async (id: string) => {
          const pi = this.intents.get(id);
          if (!pi) {
            throw { type: 'StripeInvalidRequestError', statusCode: 404 };
          }
          if (pi.status === 'succeeded') {
            throw {
              type: 'StripeInvalidRequestError',
              code: 'payment_intent_unexpected_state',
            };
          }
          pi.status = 'canceled';
          return pi;
        },
      },
      refunds: {
        create: async (
          params: Stripe.RefundCreateParams,
          opts?: Stripe.RequestOptions,
        ) => {
          this.createRefundRequests += 1;
          const key = opts?.idempotencyKey;
          if (key && this.idempotency.has(key)) {
            return this.idempotency.get(key) as FakeStripeRefund;
          }
          const piId = params.payment_intent as string;
          const pi = this.intents.get(piId)!;
          const id = `re_e2e_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
          const refund: FakeStripeRefund = {
            id,
            object: 'refund',
            payment_intent: piId,
            amount: params.amount ?? pi.amount,
            currency: 'usd',
            metadata: (params.metadata as Record<string, string>) ?? {},
            created: Math.floor(Date.now() / 1000),
            status: 'pending',
          };
          this.refunds.set(id, refund);
          if (key) this.idempotency.set(key, refund);
          return refund;
        },
        retrieve: async (id: string) => {
          const r = this.refunds.get(id);
          if (!r) {
            throw { type: 'StripeInvalidRequestError', statusCode: 404 };
          }
          return r;
        },
      },
    } as unknown as Stripe;
  }

  signEvent(event: Record<string, unknown>, timestampOverride?: number) {
    const payload = JSON.stringify({
      object: 'event',
      api_version: STRIPE_API_VERSION,
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      account: ACCOUNT_ID,
      ...event,
    });
    const header = this.realStripe.webhooks.generateTestHeaderString({
      payload,
      secret: WEBHOOK_SECRET,
      timestamp: timestampOverride,
    });
    return { payload, header };
  }
}

const fakeStripe = new FakeStripeBackend();
let context: Awaited<ReturnType<typeof createTestApp>>;

async function bootStripeApp() {
  return createTestApp({
    options: { disableLogger: true },
    customizeBuilder: (builder) =>
      builder.overrideProvider(STRIPE_CLIENT).useValue(fakeStripe.asClient()),
  });
}

beforeAll(async () => {
  process.env.PAYMENTS_PROVIDER = 'stripe_test';
  process.env.STRIPE_SECRET_KEY = 'sk_test_e2e_placeholder_key';
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.STRIPE_ACCOUNT_ID = ACCOUNT_ID;
  context = await bootStripeApp();
});

afterAll(async () => {
  await context?.close();
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

beforeEach(() => {
  fakeStripe.reset();
});

describe('Stripe test mode payments & signed webhooks (E2E)', () => {
  it('enforces webhook security, executes multi-store capture confirmation, late-capture refund, crash recovery, and customer deletion protection', async () => {
    const { app } = context;
    const db = app.get<Database>(getDrizzleToken());
    let http = request(app.getHttpServer());

    const signup = (prefix: string) =>
      signUp(app, {
        name: prefix,
        email: `${prefix}-${randomUUID()}@stripe-e2e.test`,
        password: 'Password123!',
      });

    // Platform admin setup
    const adminCreds = {
      email: `admin-${randomUUID()}@stripe-e2e.test`,
      password: 'Password123!',
    };
    const admin = await signUp(app, { name: 'Platform Admin', ...adminCreds });
    await setGlobalRole(db, admin.userId, 'admin');
    const adminCookies = await signIn(app, adminCreds);

    // 1-3. Provision and publish two merchant stores with products and stock.
    const catRes = await http
      .post('/api/v1/admin/categories')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', adminCookies)
      .send({ name: `StripeCat-${randomUUID()}` })
      .expect(201);
    const categoryId = catRes.body.id as string;

    const setupMerchantProduct = async (
      label: string,
      priceMinor: number,
      stock: number,
    ) => {
      const merchant = await signup(label);
      const appRes = await http
        .post('/api/v1/merchant-applications')
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', merchant.cookies)
        .send({
          proposedStoreName: `${label} Market`,
          businessDescription: `Merchandise from ${label} store.`,
          contactPhone: '+15551234567',
          countryCode: 'US',
        })
        .expect(201);

      const approval = await http
        .post(`/api/v1/admin/merchant-applications/${appRes.body.id}/approve`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', adminCookies)
        .send({})
        .expect(200);

      const orgId = approval.body.organizationId as string;
      await http
        .post(`/api/v1/organizations/${orgId}/store/publish`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', merchant.cookies)
        .send({})
        .expect(200);

      const prodRes = await http
        .post(`/api/v1/organizations/${orgId}/products`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', merchant.cookies)
        .send({
          categoryId,
          sku: `SKU-${randomUUID().slice(0, 8)}`,
          name: `${label} Item`,
          description: 'Stripe tested item',
          priceMinor,
        })
        .expect(201);
      const productId = prodRes.body.id as string;

      await http
        .post(`/api/v1/organizations/${orgId}/products/${productId}/publish`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', merchant.cookies)
        .send({})
        .expect(200);

      await http
        .post(
          `/api/v1/organizations/${orgId}/inventory/${productId}/adjustments`,
        )
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', merchant.cookies)
        .send({
          operationId: randomUUID(),
          type: 'increase',
          quantity: stock,
        })
        .expect(200);

      return { merchant, orgId, productId };
    };

    const mA = await setupMerchantProduct('Store-A', 1200, 6);
    const mB = await setupMerchantProduct('Store-B', 850, 5);

    // 4. Customer cart + quote + multi-store checkout.
    const customer = await signup('Customer');
    await http
      .put(`/api/v1/cart/items/${mA.productId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({ quantity: 2 })
      .expect(200);
    await http
      .put(`/api/v1/cart/items/${mB.productId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({ quantity: 1 })
      .expect(200);

    // CSRF remains enforced on ordinary business routes for untrusted browser origins.
    await http
      .post('/api/v1/checkout/quote')
      .set('Origin', 'https://untrusted.example.test')
      .set('Sec-Fetch-Site', 'cross-site')
      .set('Cookie', customer.cookies)
      .send({})
      .expect(403);

    const quoteRes = await http
      .post('/api/v1/checkout/quote')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({})
      .expect(200);

    const checkoutRes = await http
      .post('/api/v1/checkouts')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .set('Idempotency-Key', randomUUID())
      .send({ quoteToken: quoteRes.body.quoteToken })
      .expect(201);
    const checkoutId = checkoutRes.body.id as string;

    // 5. Initiate Stripe payment + replay initiation -> 1 PI + no-store header.
    const payInit1 = await http
      .post(`/api/v1/checkouts/${checkoutId}/payment`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({})
      .expect(200);
    expect(payInit1.headers['cache-control']).toBe('no-store');
    expect(payInit1.body.session.clientSecret).toBeTruthy();

    const payInit2 = await http
      .post(`/api/v1/checkouts/${checkoutId}/payment`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({})
      .expect(200);
    expect(fakeStripe.createIntentRequests).toBe(1);
    const paymentId = payInit1.body.payment.id as string;
    expect(payInit2.body.payment.id).toBe(paymentId);

    // Webhook security verification BEFORE accepting any valid capture.
    const [paymentRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId));
    const piId = paymentRow!.providerPaymentId!;
    const pi = fakeStripe.intents.get(piId)!;

    // Set PI succeeded on fake Stripe, then send invalid/tampered/expired/live/wrong-account webhooks.
    pi.status = 'succeeded';
    pi.amount_received = pi.amount;

    const validSuccess = fakeStripe.signEvent({
      id: 'evt_e2e_cap_1',
      type: 'payment_intent.succeeded',
      data: { object: pi },
    });

    await http
      .post('/api/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .send(validSuccess.payload)
      .expect(400); // missing signature
    await http
      .post('/api/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', 't=123,v1=deadbeef')
      .send(validSuccess.payload)
      .expect(400); // invalid signature
    await http
      .post('/api/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', validSuccess.header)
      .send(`${validSuccess.payload} `)
      .expect(400); // modified raw body

    const expiredSig = fakeStripe.signEvent(
      {
        id: 'evt_e2e_exp_sig',
        type: 'payment_intent.succeeded',
        data: { object: pi },
      },
      Math.floor(Date.now() / 1000) - 600,
    );
    await http
      .post('/api/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', expiredSig.header)
      .send(expiredSig.payload)
      .expect(400);

    // Oversized body (> 100kb configured limit) rejected cleanly with 413.
    const hugeBody = JSON.stringify({ pad: 'x'.repeat(110_000) });
    await http
      .post('/api/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', validSuccess.header)
      .send(hugeBody)
      .expect(413);

    const liveEvent = fakeStripe.signEvent({
      id: 'evt_e2e_live',
      livemode: true,
      type: 'payment_intent.succeeded',
      data: { object: pi },
    });
    await http
      .post('/api/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', liveEvent.header)
      .send(liveEvent.payload)
      .expect(409);

    const wrongAcct = fakeStripe.signEvent({
      id: 'evt_e2e_wrong_acct',
      account: 'acct_other',
      type: 'payment_intent.succeeded',
      data: { object: pi },
    });
    await http
      .post('/api/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', wrongAcct.header)
      .send(wrongAcct.payload)
      .expect(409);

    // None of those rejected requests persisted event rows or altered checkout status.
    expect(await db.$count(paymentProviderEvents)).toBe(0);
    expect(
      (
        await db.select().from(checkouts).where(eq(checkouts.id, checkoutId))
      )[0]!.status,
    ).toBe('pending_payment');

    // Unsupported event type returns 200 and records 'ignored'.
    const unsupportedEvt = fakeStripe.signEvent({
      id: 'evt_e2e_ignored',
      type: 'customer.created',
      data: { object: { id: 'cus_1' } },
    });
    await http
      .post('/api/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', unsupportedEvt.header)
      .send(unsupportedEvt.payload)
      .expect(200);

    // Valid signed webhook delivery confirms checkout and consumes stock once.
    await http
      .post('/api/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', validSuccess.header)
      .send(validSuccess.payload)
      .expect(200);

    // Replay same event ID and deliver secondary capture event ID: stock consumed once.
    await http
      .post('/api/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', validSuccess.header)
      .send(validSuccess.payload)
      .expect(200);
    const secondCap = fakeStripe.signEvent({
      id: 'evt_e2e_cap_2',
      type: 'payment_intent.succeeded',
      data: { object: pi },
    });
    await http
      .post('/api/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', secondCap.header)
      .send(secondCap.payload)
      .expect(200);

    expect(await db.$count(paymentProviderEvents)).toBe(3);
    expect(
      await db.$count(
        paymentProviderEvents,
        eq(paymentProviderEvents.processingStatus, 'received'),
      ),
    ).toBe(3);
    expect(
      (await db.select().from(checkouts).where(eq(checkouts.id, checkoutId)))[0]
        ?.status,
    ).toBe('pending_payment');
    await app.get(PaymentReconciliationService).runSweep();
    expect(
      await db.$count(
        paymentProviderEvents,
        eq(paymentProviderEvents.processingStatus, 'ignored'),
      ),
    ).toBe(1);
    const checkoutAfter = await http
      .get(`/api/v1/checkouts/${checkoutId}`)
      .set('Cookie', customer.cookies)
      .expect(200);
    expect(checkoutAfter.body.status).toBe('confirmed');

    const [stockA] = await db
      .select()
      .from(inventoryItems)
      .where(eq(inventoryItems.productId, mA.productId));
    const [stockB] = await db
      .select()
      .from(inventoryItems)
      .where(eq(inventoryItems.productId, mB.productId));
    expect(stockA).toMatchObject({ onHand: 4, reserved: 0 });
    expect(stockB).toMatchObject({ onHand: 4, reserved: 0 });

    // Customer account deletion must not partially destroy financial history.
    await setGlobalRole(db, admin.userId, 'super_admin');
    const superAdminCookies = await signIn(app, adminCreds);
    const removeRes = await http
      .post('/api/auth/admin/remove-user')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', superAdminCookies)
      .send({ userId: customer.userId });
    expect(removeRes.status).toBeGreaterThanOrEqual(400);
    expect(await db.$count(user, eq(user.id, customer.userId))).toBe(1);
    expect(await db.$count(account, eq(account.userId, customer.userId))).toBe(
      1,
    );
    expect(
      await db.$count(session, eq(session.userId, customer.userId)),
    ).toBeGreaterThanOrEqual(1);
    expect(await db.$count(payments, eq(payments.id, paymentId))).toBe(1);

    // 6. Late-payment scenario: checkout cancelled -> signed capture webhook -> compensating refund.
    await http
      .put(`/api/v1/cart/items/${mA.productId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({ quantity: 1 })
      .expect(200);
    const qLate = await http
      .post('/api/v1/checkout/quote')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({})
      .expect(200);
    const cLateRes = await http
      .post('/api/v1/checkouts')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .set('Idempotency-Key', randomUUID())
      .send({ quoteToken: qLate.body.quoteToken })
      .expect(201);
    const lateCheckoutId = cLateRes.body.id as string;

    const latePayInit = await http
      .post(`/api/v1/checkouts/${lateCheckoutId}/payment`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({})
      .expect(200);
    const latePaymentId = latePayInit.body.payment.id as string;
    const [latePayRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, latePaymentId));
    const latePi = fakeStripe.intents.get(latePayRow!.providerPaymentId!)!;

    await http
      .post(`/api/v1/checkouts/${lateCheckoutId}/cancel`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({})
      .expect(200);

    latePi.status = 'succeeded';
    latePi.amount_received = latePi.amount;
    const lateCapEvt = fakeStripe.signEvent({
      id: 'evt_e2e_late_cap',
      type: 'payment_intent.succeeded',
      data: { object: latePi },
    });
    await http
      .post('/api/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', lateCapEvt.header)
      .send(lateCapEvt.payload)
      .expect(200);

    // Run reconciliation to create Stripe refund, then deliver duplicate refund.updated webhooks.
    await app.get(PaymentReconciliationService).runSweep();
    expect(fakeStripe.createRefundRequests).toBe(1);
    const [refundRow] = await db
      .select()
      .from(paymentRefunds)
      .where(eq(paymentRefunds.paymentId, latePaymentId));
    const fakeRefund = fakeStripe.refunds.get(refundRow!.providerRefundId!)!;
    fakeRefund.status = 'succeeded';

    const refundEvt1 = fakeStripe.signEvent({
      id: 'evt_e2e_refund_1',
      type: 'refund.updated',
      data: { object: fakeRefund },
    });
    await http
      .post('/api/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', refundEvt1.header)
      .send(refundEvt1.payload)
      .expect(200);
    await http
      .post('/api/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', refundEvt1.header)
      .send(refundEvt1.payload)
      .expect(200);

    await app.get(PaymentReconciliationService).runSweep();
    const latePayRead = await http
      .get(`/api/v1/checkouts/${lateCheckoutId}/payment`)
      .set('Cookie', customer.cookies)
      .expect(200);
    expect(latePayRead.body).toMatchObject({
      collectionStatus: 'captured',
      applicationStatus: 'rejected',
      rejectionReasonCode: 'checkout_cancelled',
      refund: {
        status: 'succeeded',
        compensationReason: 'checkout_cancelled',
        amountMinor: 1200,
      },
    });
    expect(fakeStripe.createRefundRequests).toBe(1);

    // Stock remained at 4 after cancelled checkout refund.
    const [stockAAfterLate] = await db
      .select()
      .from(inventoryItems)
      .where(eq(inventoryItems.productId, mA.productId));
    expect(stockAAfterLate).toMatchObject({ onHand: 4, reserved: 0 });

    // 7. Provider uncertainty + app restart scenario -> recovers single PI via persisted idempotency key.
    await http
      .put(`/api/v1/cart/items/${mA.productId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({ quantity: 1 })
      .expect(200);
    const qUncertain = await http
      .post('/api/v1/checkout/quote')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({})
      .expect(200);
    const cUncertainRes = await http
      .post('/api/v1/checkouts')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .set('Idempotency-Key', randomUUID())
      .send({ quoteToken: qUncertain.body.quoteToken })
      .expect(201);
    const uncertainCheckoutId = cUncertainRes.body.id as string;

    const intentsBeforeUncertainty = fakeStripe.intents.size;
    fakeStripe.dropNextCreateResponse = true;
    const uncertainInit = await http
      .post(`/api/v1/checkouts/${uncertainCheckoutId}/payment`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({})
      .expect(202);
    expect(uncertainInit.body.outcome).toBe('pending_reconciliation');
    expect(fakeStripe.intents.size).toBe(intentsBeforeUncertainty + 1);
    const uncertainPaymentId = uncertainInit.body.payment.id as string;

    const chargeId = 'ch_late';
    fakeRefund.charge = chargeId;
    const charge = {
      id: chargeId,
      object: 'charge',
      payment_intent: latePi.id,
      amount: fakeRefund.amount,
      amount_refunded: fakeRefund.amount,
      refunded: true,
      currency: 'usd',
      refunds: {
        data: [{ ...fakeRefund, charge: chargeId }],
        has_more: false,
      },
    };
    const notices = [
      {
        id: 'evt_unexpanded_charge_refund',
        type: 'charge.refunded',
        data: { object: { ...charge, refunds: undefined } },
      },
      {
        id: 'evt_expected_charge_refund',
        type: 'charge.refunded',
        data: { object: charge },
      },
      {
        id: 'evt_external_charge_refund',
        type: 'charge.refunded',
        data: {
          object: {
            ...charge,
            refunds: {
              data: [{ ...fakeRefund, id: 're_external', charge: chargeId }],
              has_more: false,
            },
          },
        },
      },
      {
        id: 'evt_received_dispute',
        type: 'charge.dispute.created',
        data: {
          object: {
            id: 'dp_e2e',
            object: 'dispute',
            payment_intent: pi.id,
          },
        },
      },
    ];
    for (const notice of notices) {
      const signed = fakeStripe.signEvent(notice);
      await http
        .post('/api/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', signed.header)
        .send(signed.payload)
        .expect(200);
    }

    // Close Nest app and restart new instance sharing FakeStripeBackend & PostgreSQL.
    await context.close();
    context = await bootStripeApp();
    const restartedDb = context.app.get<Database>(getDrizzleToken());
    await restartedDb.execute(
      sql`UPDATE payment_gateway_operations SET next_attempt_at = now() - interval '1 minute' WHERE payment_id = ${uncertainPaymentId}`,
    );
    await context.app.get(PaymentReconciliationService).runSweep();

    expect(fakeStripe.intents.size).toBe(intentsBeforeUncertainty + 1);
    for (const [id, status, reason] of [
      ['evt_unexpanded_charge_refund', 'ignored', null],
      ['evt_expected_charge_refund', 'ignored', null],
      [
        'evt_external_charge_refund',
        'review_required',
        'unexpected_external_refund',
      ],
      ['evt_received_dispute', 'review_required', 'external_dispute_activity'],
    ] as const) {
      const [event] = await restartedDb
        .select()
        .from(paymentProviderEvents)
        .where(eq(paymentProviderEvents.providerEventId, id));
      expect(event).toMatchObject({
        processingStatus: status,
        lastErrorCode: reason,
        attemptCount: 1,
      });
    }
    expect(
      (
        await restartedDb
          .select()
          .from(payments)
          .where(eq(payments.id, latePaymentId))
      )[0]?.reviewReasonCode,
    ).toBe('unexpected_external_refund');
    expect(
      (
        await restartedDb
          .select()
          .from(payments)
          .where(eq(payments.id, paymentId))
      )[0]?.reviewReasonCode,
    ).toBe('external_dispute_activity');
    http = request(context.app.getHttpServer());
    const recoveredPay = await http
      .get(`/api/v1/checkouts/${uncertainCheckoutId}/payment`)
      .set('Cookie', customer.cookies)
      .expect(200);
    expect(recoveredPay.body.collectionStatus).toBe('awaiting_payment');
    expect(
      await restartedDb.$count(
        paymentGatewayOperations,
        eq(paymentGatewayOperations.paymentId, uncertainPaymentId),
      ),
    ).toBe(1);
  });
});
