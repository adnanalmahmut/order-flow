import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import { OrdersFacade } from '../../src/modules/orders/orders.facade.js';
import {
  SIMULATED_GATEWAY_STORE,
  SimulatedGatewayStore,
} from '../../src/modules/payments/gateways/simulated.gateway.js';
import { PaymentReconciliationService } from '../../src/modules/payments/payment-reconciliation.service.js';
import { payments } from '../../src/modules/payments/payments.tables.js';
import {
  setGlobalRole,
  signIn,
  signUp,
  TRUSTED_ORIGIN,
} from '../support/auth-fixtures.js';
import { createTestApp } from '../support/create-test-app.js';
import { seedProduct } from '../support/product-fixture.js';
import { seedStore } from '../support/store-fixture.js';

const ORIGINAL_PROVIDER = process.env.PAYMENTS_PROVIDER;

let storeFixture: SimulatedGatewayStore;
let context: Awaited<ReturnType<typeof createTestApp>>;

beforeAll(async () => {
  process.env.PAYMENTS_PROVIDER = 'simulated';
  storeFixture = new SimulatedGatewayStore('sim_default');
  context = await createTestApp({
    options: { disableLogger: true },
    customizeBuilder: (builder) =>
      builder.overrideProvider(SIMULATED_GATEWAY_STORE).useValue(storeFixture),
  });
});

afterAll(async () => {
  await context?.close();
  if (ORIGINAL_PROVIDER === undefined) {
    delete process.env.PAYMENTS_PROVIDER;
  } else {
    process.env.PAYMENTS_PROVIDER = ORIGINAL_PROVIDER;
  }
});

describe('Payments initiation and admin reconciliation HTTP flows (E2E)', () => {
  it('enforces Cache-Control: no-store, strict request bodies, RBAC, 200/202 outcomes, and no secret leaks on reads', async () => {
    const { app } = context;
    const db = app.get<Database>(getDrizzleToken());
    const ordersFacade = app.get(OrdersFacade);
    const inventoryService = app.get(InventoryService);
    const http = request(app.getHttpServer());

    const signup = (prefix: string) =>
      signUp(app, {
        name: prefix,
        email: `${prefix}-${randomUUID()}@pay-e2e.test`,
        password: 'Password123!',
      });

    const adminCreds = {
      email: `admin-${randomUUID()}@pay-e2e.test`,
      password: 'Password123!',
    };
    const admin = await signUp(app, { name: 'Admin', ...adminCreds });
    await setGlobalRole(db, admin.userId, 'admin');
    const adminCookies = await signIn(app, adminCreds);

    const customer = await signup('cust');
    const otherCustomer = await signup('other');
    const merchant = await signup('merchant');
    const store = await seedStore(db, merchant.userId, 'active');
    const prodNormal = await seedProduct(db, store, 1500);
    const prodTiny = await seedProduct(db, store, 49);
    await inventoryService.adjust(
      store.organizationId,
      prodNormal.id,
      merchant.userId,
      { type: 'increase', quantity: 10, operationId: randomUUID() },
    );

    const createCheckout = (
      product: { id: string; name: string; sku: string },
      price: number,
    ) =>
      db.transaction(async (tx) => {
        const dbNow = await ordersFacade.readDatabaseTime(tx);
        return ordersFacade.createPendingCheckout(tx, {
          customerUserId: customer.userId,
          sourceCartId: randomUUID(),
          sourceCartRevision: 1,
          idempotencyKey: randomUUID(),
          requestFingerprint: `fp-${randomUUID()}`,
          totalAmountMinor: price,
          currency: 'USD',
          reservationExpiresAt: new Date(dbNow.getTime() + 15 * 60_000),
          createdAt: dbNow,
          storeOrders: [
            {
              organizationId: store.organizationId,
              storeId: store.id,
              storeNameSnapshot: store.name,
              storeSlugSnapshot: store.slug,
              subtotalMinor: price,
              items: [
                {
                  productId: product.id,
                  productNameSnapshot: product.name,
                  skuSnapshot: product.sku,
                  unitPriceMinor: price,
                  quantity: 1,
                  lineTotalMinor: price,
                },
              ],
            },
          ],
        });
      });

    const coOk = await createCheckout(prodNormal, 1500);
    const coTiny = await createCheckout(prodTiny, 49);
    const coUncertain = await createCheckout(prodNormal, 1500);

    // Reject client-supplied amount/currency/provider/status fields.
    await http
      .post(`/api/v1/checkouts/${coOk.id}/payment`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({ amountMinor: 1 })
      .expect(400);

    // Unsupported amount (< 50 USD minor units) fails with 422 before hitting gateway.
    await http
      .post(`/api/v1/checkouts/${coTiny.id}/payment`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({})
      .expect(422);
    expect(storeFixture.createIntentCalls).toBe(0);

    // Ownership isolation on initiate.
    await http
      .post(`/api/v1/checkouts/${coOk.id}/payment`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', otherCustomer.cookies)
      .send({})
      .expect(404);

    // Normal initiation returns 200 with Cache-Control: no-store and clientSecret.
    const initRes = await http
      .post(`/api/v1/checkouts/${coOk.id}/payment`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({})
      .expect(200);
    expect(initRes.headers['cache-control']).toBe('no-store');
    expect(initRes.body).toMatchObject({
      outcome: 'ready',
      payment: {
        checkoutId: coOk.id,
        expectedAmountMinor: 1500,
        currency: 'USD',
        collectionStatus: 'awaiting_payment',
      },
      session: {
        clientSecret: expect.any(String),
      },
    });
    const paymentId = initRes.body.payment.id as string;

    // GET endpoints never expose clientSecret or idempotencyKey.
    const readRes = await http
      .get(`/api/v1/checkouts/${coOk.id}/payment`)
      .set('Cookie', customer.cookies)
      .expect(200);
    expect(readRes.body).not.toHaveProperty('clientSecret');
    expect(readRes.body).not.toHaveProperty('idempotencyKey');

    // No public simulated-success bypass endpoint exists.
    await http
      .post(`/api/v1/checkouts/${coOk.id}/payment/simulate-success`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({})
      .expect(404);

    // Uncertain timeout returns 202 pending_reconciliation without a clientSecret.
    storeFixture.nextCreateIntentFailures.push('timeout_after');
    const uncertainRes = await http
      .post(`/api/v1/checkouts/${coUncertain.id}/payment`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({})
      .expect(202);
    expect(uncertainRes.headers['cache-control']).toBe('no-store');
    expect(uncertainRes.body.outcome).toBe('pending_reconciliation');
    expect(uncertainRes.body.session).toBeNull();

    // Admin reconciliation endpoint: RBAC & strict empty body & 202 response.
    await http
      .post(`/api/v1/admin/payments/${paymentId}/reconcile`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({})
      .expect(403);
    await http
      .post(`/api/v1/admin/payments/${paymentId}/reconcile`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', merchant.cookies)
      .send({})
      .expect(403);
    await http
      .post(`/api/v1/admin/payments/${paymentId}/reconcile`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', adminCookies)
      .send({ status: 'captured' })
      .expect(400);

    // A flagged, terminal payment is excluded from ordinary polling.
    const [local] = await db
      .update(payments)
      .set({
        collectionStatus: 'cancelled',
        cancelledAt: new Date(),
        reviewRequired: true,
        reviewReasonCode: 'dispute_requires_review',
        nextReconcileAt: null,
      })
      .where(eq(payments.id, paymentId))
      .returning();
    storeFixture.simulateCancel(local!.providerPaymentId!);
    const readsBefore = storeFixture.retrieveIntentCalls;
    const reconcileRes = await http
      .post(`/api/v1/admin/payments/${paymentId}/reconcile`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', adminCookies)
      .send({})
      .expect(202);
    expect(reconcileRes.body).toMatchObject({
      paymentId,
      status: 'queued',
      requestedAt: expect.any(String),
    });
    await app.get(PaymentReconciliationService).runSweep();
    expect(storeFixture.retrieveIntentCalls).toBeGreaterThan(readsBefore);
    const verified = await http
      .get(`/api/v1/admin/payments/${paymentId}`)
      .set('Cookie', adminCookies)
      .expect(200);
    expect(verified.body).toMatchObject({
      verificationStatus: 'verified',
      verificationCompletedAt: expect.any(String),
      observedCollectionStatus: 'cancelled',
      collectionStatus: 'cancelled',
      reviewRequired: true,
      reviewReasonCode: 'dispute_requires_review',
    });
    expect(storeFixture.cancelIntentCalls).toBe(0);
    expect(storeFixture.createRefundCalls).toBe(0);
  });
});
