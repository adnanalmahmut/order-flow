import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import { OrdersFacade } from '../../src/modules/orders/orders.facade.js';
import {
  paymentGatewayOperations,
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
import { seedProduct } from '../support/product-fixture.js';
import { seedStore } from '../support/store-fixture.js';

let context: Awaited<ReturnType<typeof createTestApp>>;

beforeAll(async () => {
  context = await createTestApp({ options: { disableLogger: true } });
});

afterAll(async () => {
  await context?.close();
});

describe('Payments read APIs & authorization (E2E)', () => {
  it('enforces customer isolation, blocks merchants, supports admin cursor pagination & filters, redacts internals, and fails closed when disabled', async () => {
    const { app } = context;
    const db = app.get<Database>(getDrizzleToken());
    await db.execute(
      sql`TRUNCATE TABLE payment_provider_events, payment_gateway_operations, payment_refunds, payments`,
    );
    const ordersFacade = app.get(OrdersFacade);
    const inventoryService = app.get(InventoryService);
    const http = request(app.getHttpServer());

    const signupUser = (prefix: string) =>
      signUp(app, {
        name: prefix,
        email: `${prefix}-${randomUUID()}@payments-e2e.test`,
        password: 'Password123!',
      });

    const adminCreds = {
      email: `admin-${randomUUID()}@payments-e2e.test`,
      password: 'Password123!',
    };
    const admin = await signUp(app, { name: 'Admin', ...adminCreds });
    await setGlobalRole(db, admin.userId, 'admin');
    const adminCookies = await signIn(app, adminCreds);

    const superAdminCreds = {
      email: `super-admin-${randomUUID()}@payments-e2e.test`,
      password: 'Password123!',
    };
    const superAdmin = await signUp(app, {
      name: 'SuperAdmin',
      ...superAdminCreds,
    });
    await setGlobalRole(db, superAdmin.userId, 'super_admin');
    const superAdminCookies = await signIn(app, superAdminCreds);

    const customerA = await signupUser('customer-a');
    const customerB = await signupUser('customer-b');
    const merchant = await signupUser('merchant');

    const store = await seedStore(db, merchant.userId, 'active');
    const product = await seedProduct(db, store, 1900);
    await inventoryService.adjust(
      store.organizationId,
      product.id,
      merchant.userId,
      {
        type: 'increase',
        quantity: 10,
        operationId: randomUUID(),
      },
    );

    const createCheckoutForCustomer = async (
      customerId: string,
      createdAt: Date,
    ) =>
      db.transaction((tx) =>
        ordersFacade.createPendingCheckout(tx, {
          customerUserId: customerId,
          sourceCartId: randomUUID(),
          sourceCartRevision: 1,
          idempotencyKey: randomUUID(),
          requestFingerprint: `fp-${randomUUID()}`,
          totalAmountMinor: 1900,
          currency: 'USD',
          reservationExpiresAt: new Date(createdAt.getTime() + 15 * 60_000),
          createdAt,
          storeOrders: [
            {
              organizationId: store.organizationId,
              storeId: store.id,
              storeNameSnapshot: store.name,
              storeSlugSnapshot: store.slug,
              subtotalMinor: 1900,
              items: [
                {
                  productId: product.id,
                  productNameSnapshot: product.name,
                  skuSnapshot: product.sku,
                  unitPriceMinor: 1900,
                  quantity: 1,
                  lineTotalMinor: 1900,
                },
              ],
            },
          ],
        }),
      );

    const t1 = new Date(Date.now() - 10_000);
    const t2 = new Date(Date.now() - 5_000);
    const co1 = await createCheckoutForCustomer(customerA.userId, t1);
    const co2 = await createCheckoutForCustomer(customerB.userId, t2);

    const payment1Id = randomUUID();
    const payment2Id = randomUUID();
    const refund1Id = randomUUID();

    await db.insert(payments).values([
      {
        id: payment1Id,
        checkoutId: co1.id,
        customerUserId: customerA.userId,
        provider: 'stripe_test',
        providerScope: 'acct_test_1',
        providerPaymentId: 'pi_test_read_1',
        expectedAmountMinor: 1900,
        currency: 'USD',
        collectionStatus: 'captured',
        applicationStatus: 'rejected',
        capturedAmountMinor: 1900,
        capturedAt: t1,
        rejectionReasonCode: 'checkout_expired',
        reviewRequired: true,
        reviewReasonCode: 'refund_requires_follow_up',
        createdAt: t1,
        updatedAt: t1,
      },
      {
        id: payment2Id,
        checkoutId: co2.id,
        customerUserId: customerB.userId,
        provider: 'simulated',
        providerScope: 'sim_default',
        providerPaymentId: 'pi_sim_read_2',
        expectedAmountMinor: 1900,
        currency: 'USD',
        collectionStatus: 'awaiting_payment',
        applicationStatus: 'pending',
        reviewRequired: false,
        createdAt: t2,
        updatedAt: t2,
      },
    ]);

    await db.insert(paymentRefunds).values({
      id: refund1Id,
      paymentId: payment1Id,
      provider: 'stripe_test',
      providerScope: 'acct_test_1',
      providerRefundId: 're_test_1',
      amountMinor: 1900,
      currency: 'USD',
      compensationReason: 'checkout_expired',
      status: 'succeeded',
      succeededAt: t1,
      createdAt: t1,
      updatedAt: t1,
    });

    await db.insert(paymentGatewayOperations).values({
      id: randomUUID(),
      paymentId: payment1Id,
      operationType: 'create_compensating_refund',
      refundId: refund1Id,
      idempotencyKey: 'sensitive-idem-key-must-never-leak',
      requestFingerprint: 'sensitive-request-fingerprint',
      status: 'succeeded',
      attemptCount: 1,
      firstAttemptAt: t1,
      createdAt: t1,
      updatedAt: t1,
    });

    // Unauthenticated callers receive 401.
    await http.get(`/api/v1/checkouts/${co1.id}/payment`).expect(401);
    await http.get('/api/v1/admin/payments').expect(401);
    await http.get(`/api/v1/admin/payments/${payment1Id}`).expect(401);

    // Ownership isolation & merchant blocking.
    await http
      .get(`/api/v1/checkouts/${co1.id}/payment`)
      .set('Cookie', customerB.cookies)
      .expect(404);
    await http
      .get(`/api/v1/checkouts/${co1.id}/payment`)
      .set('Cookie', merchant.cookies)
      .expect(404);
    await http
      .get('/api/v1/admin/payments')
      .set('Cookie', merchant.cookies)
      .expect(403);
    await http
      .get(`/api/v1/admin/payments/${payment1Id}`)
      .set('Cookie', customerA.cookies)
      .expect(403);

    // Payment initiation fails closed with 503 when PAYMENTS_PROVIDER=disabled.
    const disabledInit = await http
      .post(`/api/v1/checkouts/${co1.id}/payment`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customerA.cookies)
      .send({})
      .expect(503);
    expect(disabledInit.body.code).toBe('SERVICE_UNAVAILABLE');

    // Customer A reads own payment cleanly without sensitive internals.
    const custRead = await http
      .get(`/api/v1/checkouts/${co1.id}/payment`)
      .set('Cookie', customerA.cookies)
      .expect(200);
    expect(custRead.body).toMatchObject({
      id: payment1Id,
      checkoutId: co1.id,
      provider: 'stripe_test',
      expectedAmountMinor: 1900,
      currency: 'USD',
      collectionStatus: 'captured',
      applicationStatus: 'rejected',
      capturedAmountMinor: 1900,
      rejectionReasonCode: 'checkout_expired',
      refund: {
        id: refund1Id,
        amountMinor: 1900,
        currency: 'USD',
        compensationReason: 'checkout_expired',
        status: 'succeeded',
      },
    });
    expect(custRead.body).not.toHaveProperty('providerScope');
    expect(custRead.body).not.toHaveProperty('providerPaymentId');
    expect(custRead.body).not.toHaveProperty('clientSecret');
    expect(custRead.body).not.toHaveProperty('customerUserId');
    expect(custRead.body.refund).not.toHaveProperty('providerRefundId');

    // Admin cursor pagination & filtering.
    const page1 = await http
      .get('/api/v1/admin/payments')
      .query({ limit: 1 })
      .set('Cookie', adminCookies)
      .expect(200);
    expect(page1.body.items).toHaveLength(1);
    expect(page1.body.items[0].id).toBe(payment2Id);
    expect(page1.body.nextCursor).toBe(payment2Id);

    const page2 = await http
      .get('/api/v1/admin/payments')
      .query({ limit: 1, cursor: page1.body.nextCursor })
      .set('Cookie', adminCookies)
      .expect(200);
    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.items[0].id).toBe(payment1Id);
    expect(page2.body.nextCursor).toBeNull();

    const filtered = await http
      .get('/api/v1/admin/payments')
      .query({
        collectionStatus: 'captured',
        applicationStatus: 'rejected',
        reviewRequired: 'true',
      })
      .set('Cookie', superAdminCookies)
      .expect(200);
    expect(filtered.body.items.map((item: { id: string }) => item.id)).toEqual([
      payment1Id,
    ]);

    const adminDetail = await http
      .get(`/api/v1/admin/payments/${payment1Id}`)
      .set('Cookie', superAdminCookies)
      .expect(200);
    expect(adminDetail.body).toMatchObject({
      id: payment1Id,
      checkoutId: co1.id,
      customerUserId: customerA.userId,
      provider: 'stripe_test',
      providerScope: 'acct_test_1',
      providerPaymentId: 'pi_test_read_1',
      reviewRequired: true,
      reviewReasonCode: 'refund_requires_follow_up',
      refund: {
        id: refund1Id,
        providerRefundId: 're_test_1',
        status: 'succeeded',
      },
      operations: [
        expect.objectContaining({
          operationType: 'create_compensating_refund',
          refundId: refund1Id,
          status: 'succeeded',
          attemptCount: 1,
        }),
      ],
    });
    expect(adminDetail.body).not.toHaveProperty('clientSecret');
    expect(adminDetail.body.operations[0]).not.toHaveProperty('idempotencyKey');
    expect(adminDetail.body.operations[0]).not.toHaveProperty(
      'requestFingerprint',
    );
  });
});
