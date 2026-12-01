import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { OrdersFacade } from '../../src/modules/orders/orders.facade.js';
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

describe('Orders HTTP read endpoints & tenant isolation (E2E)', () => {
  it('enforces customer isolation, merchant privacy/tenant isolation, platform authorization, and no mutation endpoints', async () => {
    const { app } = context;
    const db = app.get<Database>(getDrizzleToken());
    const http = request(app.getHttpServer());
    const ordersFacade = app.get(OrdersFacade);

    const signup = (name: string) =>
      signUp(app, {
        name,
        email: `${name}-${randomUUID()}@orders-e2e.test`,
        password: 'Password123!',
      });

    const merchantA = await signup('merchant-a');
    const merchantB = await signup('merchant-b');
    const customer = await signup('customer-1');
    const otherCustomer = await signup('customer-2');
    const adminCreds = {
      email: `admin-${randomUUID()}@orders-e2e.test`,
      password: 'Password123!',
    };
    const admin = await signUp(app, { name: 'admin', ...adminCreds });
    await setGlobalRole(db, admin.userId, 'admin');
    const adminCookies = await signIn(app, adminCreds);

    const storeA = await seedStore(db, merchantA.userId, 'active');
    const storeB = await seedStore(db, merchantB.userId, 'active');
    const prodA = await seedProduct(db, storeA, 500);
    const prodB = await seedProduct(db, storeB, 800);

    const created = await db.transaction(async (tx) => {
      const dbNow = await ordersFacade.readDatabaseTime(tx);
      return ordersFacade.createPendingCheckout(tx, {
        customerUserId: customer.userId,
        sourceCartId: randomUUID(),
        sourceCartRevision: 1,
        idempotencyKey: randomUUID(),
        requestFingerprint: 'fp-e2e',
        totalAmountMinor: 1300,
        currency: 'USD',
        reservationExpiresAt: new Date(dbNow.getTime() + 900_000),
        createdAt: dbNow,
        storeOrders: [
          {
            organizationId: storeA.organizationId,
            storeId: storeA.id,
            storeNameSnapshot: storeA.name,
            storeSlugSnapshot: storeA.slug,
            subtotalMinor: 500,
            items: [
              {
                productId: prodA.id,
                productNameSnapshot: prodA.name,
                skuSnapshot: prodA.sku,
                unitPriceMinor: 500,
                quantity: 1,
                lineTotalMinor: 500,
              },
            ],
          },
          {
            organizationId: storeB.organizationId,
            storeId: storeB.id,
            storeNameSnapshot: storeB.name,
            storeSlugSnapshot: storeB.slug,
            subtotalMinor: 800,
            items: [
              {
                productId: prodB.id,
                productNameSnapshot: prodB.name,
                skuSnapshot: prodB.sku,
                unitPriceMinor: 800,
                quantity: 1,
                lineTotalMinor: 800,
              },
            ],
          },
        ],
      });
    });

    const storeOrderA = created.storeOrders.find(
      (s) => s.storeId === storeA.id,
    )!;
    const storeOrderB = created.storeOrders.find(
      (s) => s.storeId === storeB.id,
    )!;

    // No public payment confirmation endpoint is exposed.
    await http
      .post(`/api/v1/checkouts/${created.id}/confirm`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({})
      .expect(404);

    // Unauthenticated rejected.
    await http.get('/api/v1/checkouts').expect(401);
    await http
      .get(`/api/v1/organizations/${storeA.organizationId}/orders`)
      .expect(401);
    await http.get('/api/v1/admin/checkouts').expect(401);

    // Customer reads own checkout, cannot read another customer's checkout.
    const custList = await http
      .get('/api/v1/checkouts?status=pending_payment')
      .set('Cookie', customer.cookies)
      .expect(200);
    expect(custList.body.items).toHaveLength(1);
    expect(custList.body.items[0]).toMatchObject({
      id: created.id,
      status: 'pending_payment',
      totalAmountMinor: 1300,
    });
    expect(custList.body.items[0]).not.toHaveProperty('idempotencyKey');
    expect(custList.body.items[0]).not.toHaveProperty('requestFingerprint');

    await http
      .get(`/api/v1/checkouts/${created.id}`)
      .set('Cookie', customer.cookies)
      .expect(200);
    await http
      .get(`/api/v1/checkouts/${created.id}`)
      .set('Cookie', otherCustomer.cookies)
      .expect(404);
    expect(
      (
        await http
          .get('/api/v1/checkouts')
          .set('Cookie', otherCustomer.cookies)
          .expect(200)
      ).body.items,
    ).toEqual([]);

    // Merchant reads only own store order (including pending_payment) without sibling/customer/idempotency data.
    const merchantList = await http
      .get(
        `/api/v1/organizations/${storeA.organizationId}/orders?status=pending_payment`,
      )
      .set('Cookie', merchantA.cookies)
      .expect(200);
    expect(merchantList.body.items).toHaveLength(1);
    const merchantOrder = merchantList.body.items[0];
    expect(merchantOrder).toMatchObject({
      id: storeOrderA.id,
      checkoutId: created.id,
      organizationId: storeA.organizationId,
      storeId: storeA.id,
      status: 'pending_payment',
      subtotalMinor: 500,
    });
    expect(merchantOrder).not.toHaveProperty('customerUserId');
    expect(merchantOrder).not.toHaveProperty('totalAmountMinor');
    expect(merchantOrder).not.toHaveProperty('storeOrders');
    expect(merchantOrder).not.toHaveProperty('idempotencyKey');
    expect(merchantOrder).not.toHaveProperty('requestFingerprint');
    expect(merchantOrder).not.toHaveProperty('sourceCartId');

    await http
      .get(
        `/api/v1/organizations/${storeA.organizationId}/orders/${storeOrderA.id}`,
      )
      .set('Cookie', merchantA.cookies)
      .expect(200);
    // Cross-store orderId in org A returns 404.
    await http
      .get(
        `/api/v1/organizations/${storeA.organizationId}/orders/${storeOrderB.id}`,
      )
      .set('Cookie', merchantA.cookies)
      .expect(404);
    // Non-member accessing org A returns 403.
    await http
      .get(`/api/v1/organizations/${storeA.organizationId}/orders`)
      .set('Cookie', merchantB.cookies)
      .expect(403);

    // Platform authorization.
    await http
      .get('/api/v1/admin/checkouts')
      .set('Cookie', customer.cookies)
      .expect(403);
    const adminList = await http
      .get('/api/v1/admin/checkouts')
      .set('Cookie', adminCookies)
      .expect(200);
    expect(adminList.body.items[0]).toMatchObject({
      id: created.id,
      customerUserId: customer.userId,
      totalAmountMinor: 1300,
    });
    await http
      .get(`/api/v1/admin/checkouts/${created.id}`)
      .set('Cookie', adminCookies)
      .expect(200);
  });
});
