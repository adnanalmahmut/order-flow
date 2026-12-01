import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import {
  account,
  session,
  user,
} from '../../src/infrastructure/database/schema/auth.schema.js';
import { cartItems, carts } from '../../src/modules/cart/cart.tables.js';
import {
  inventoryItems,
  inventoryReservationEvents,
  inventoryReservations,
} from '../../src/modules/inventory/inventory.tables.js';
import {
  checkouts,
  orderItems,
  storeOrders,
} from '../../src/modules/orders/orders.tables.js';
import {
  setGlobalRole,
  signIn,
  signUp,
  TRUSTED_ORIGIN,
} from '../support/auth-fixtures.js';
import { createTestApp } from '../support/create-test-app.js';

let context: Awaited<ReturnType<typeof createTestApp>>;

beforeAll(async () => {
  context = await createTestApp({ options: { disableLogger: true } });
});

afterAll(async () => {
  await context?.close();
});

describe('Multi-store checkout lifecycle & security (E2E)', () => {
  it('executes full multi-store merchant-to-customer checkout, idempotent replay, cancellation, DB verification, and security checks', async () => {
    const { app } = context;
    const db = app.get<Database>(getDrizzleToken());
    const http = request(app.getHttpServer());

    const signup = (name: string) => {
      const localPart = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      return signUp(app, {
        name,
        email: `${localPart}-${randomUUID()}@checkout-e2e.test`,
        password: 'Password123!',
      });
    };

    // Platform admin setup
    const adminCreds = {
      email: `admin-${randomUUID()}@checkout-e2e.test`,
      password: 'Password123!',
    };
    const admin = await signUp(app, { name: 'Platform Admin', ...adminCreds });
    await setGlobalRole(db, admin.userId, 'admin');
    const adminCookies = await signIn(app, adminCreds);

    // 1-4. Register two merchants, submit applications, approve, and publish both stores.
    const setupMerchantStore = async (label: string) => {
      const merchant = await signup(label);
      const appRes = await http
        .post('/api/v1/merchant-applications')
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', merchant.cookies)
        .send({
          proposedStoreName: `${label} Store`,
          businessDescription: `Quality goods sold by ${label} store.`,
          contactPhone: '+15551234567',
          countryCode: 'US',
        })
        .expect(201);

      const approvalRes = await http
        .post(`/api/v1/admin/merchant-applications/${appRes.body.id}/approve`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', adminCookies)
        .send({})
        .expect(200);

      const organizationId = approvalRes.body.organizationId as string;
      const storeId = approvalRes.body.store.id as string;

      await http
        .post(`/api/v1/organizations/${organizationId}/store/publish`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', merchant.cookies)
        .send({})
        .expect(200);

      return { merchant, organizationId, storeId };
    };

    const mA = await setupMerchantStore('Merchant Alpha');
    const mB = await setupMerchantStore('Merchant Beta');

    // 5-7. Create shared category, create & publish products, and increase inventory.
    const catRes = await http
      .post('/api/v1/admin/categories')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', adminCookies)
      .send({ name: `Cat-${randomUUID()}` })
      .expect(201);
    const categoryId = catRes.body.id as string;

    const createReadyProduct = async (
      orgId: string,
      cookies: string[],
      sku: string,
      name: string,
      priceMinor: number,
      stock: number,
    ) => {
      const prodRes = await http
        .post(`/api/v1/organizations/${orgId}/products`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', cookies)
        .send({
          categoryId,
          sku,
          name,
          description: `${name} fresh inventory`,
          priceMinor,
        })
        .expect(201);
      const productId = prodRes.body.id as string;

      await http
        .post(`/api/v1/organizations/${orgId}/products/${productId}/publish`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', cookies)
        .send({})
        .expect(200);

      await http
        .post(
          `/api/v1/organizations/${orgId}/inventory/${productId}/adjustments`,
        )
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', cookies)
        .send({
          operationId: randomUUID(),
          type: 'increase',
          quantity: stock,
        })
        .expect(200);

      return productId;
    };

    const prodA = await createReadyProduct(
      mA.organizationId,
      mA.merchant.cookies,
      `SKU-A-${randomUUID().slice(0, 6)}`,
      'Alpha Coffee',
      1250,
      5,
    );
    const prodB = await createReadyProduct(
      mB.organizationId,
      mB.merchant.cookies,
      `SKU-B-${randomUUID().slice(0, 6)}`,
      'Beta Tea',
      850,
      4,
    );

    // 8. Register customers.
    const customerCreds = {
      email: `customer-one-${randomUUID()}@checkout-e2e.test`,
      password: 'Password123!',
    };
    const customer = await signUp(app, {
      name: 'Customer One',
      ...customerCreds,
    });
    const otherCustomer = await signup('Customer Two');

    // Security checks before cart population.
    await http
      .post('/api/v1/checkout/quote')
      .set('Origin', TRUSTED_ORIGIN)
      .send({})
      .expect(401);
    await http
      .post('/api/v1/checkouts')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ quoteToken: `qt_v1_${'a'.repeat(64)}` })
      .expect(401);

    // 9. Populate multi-store cart.
    await http
      .put(`/api/v1/cart/items/${prodA}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({ quantity: 2 })
      .expect(200);
    await http
      .put(`/api/v1/cart/items/${prodB}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({ quantity: 3 })
      .expect(200);

    // 10. Generate checkout quote.
    const quoteRes = await http
      .post('/api/v1/checkout/quote')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({})
      .expect(200);
    expect(quoteRes.body).toMatchObject({
      eligible: true,
      reasons: [],
      currency: 'USD',
      totalAmountMinor: 1250 * 2 + 850 * 3,
    });
    expect(quoteRes.body.stores).toHaveLength(2);
    const quoteToken = quoteRes.body.quoteToken as string;
    expect(quoteToken).toMatch(/^qt_v1_[a-f0-9]{64}$/);

    // Security: invalid idempotency key & mass assignment / client price rejection.
    await http
      .post('/api/v1/checkouts')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .set('Idempotency-Key', 'not-a-uuid')
      .send({ quoteToken })
      .expect(400);
    await http
      .post('/api/v1/checkouts')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .set('Idempotency-Key', randomUUID())
      .send({ quoteToken, totalAmountMinor: 1 })
      .expect(400);

    // 11. Create checkout.
    const idempotencyKey = randomUUID();
    const createRes = await http
      .post('/api/v1/checkouts')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .set('Idempotency-Key', idempotencyKey)
      .send({ quoteToken })
      .expect(201);

    const checkoutId = createRes.body.id as string;
    expect(createRes.body).toMatchObject({
      id: checkoutId,
      status: 'pending_payment',
      totalAmountMinor: 5050,
      currency: 'USD',
    });
    expect(createRes.body.storeOrders).toHaveLength(2);

    // 12. Verify orders, reservations, and cleared cart in HTTP & PostgreSQL.
    const [dbCheckout] = await db
      .select()
      .from(checkouts)
      .where(eq(checkouts.id, checkoutId));
    expect(dbCheckout).toMatchObject({
      id: checkoutId,
      customerUserId: customer.userId,
      status: 'pending_payment',
      totalAmountMinor: 5050,
    });
    expect(
      await db.$count(storeOrders, eq(storeOrders.checkoutId, checkoutId)),
    ).toBe(2);
    expect(
      await db.$count(orderItems, eq(orderItems.checkoutId, checkoutId)),
    ).toBe(2);
    expect(
      await db.$count(
        inventoryReservations,
        eq(inventoryReservations.checkoutId, checkoutId),
      ),
    ).toBe(2);
    expect(
      await db.$count(
        inventoryReservationEvents,
        eq(inventoryReservationEvents.checkoutId, checkoutId),
      ),
    ).toBe(2);

    const [stockA] = await db
      .select()
      .from(inventoryItems)
      .where(eq(inventoryItems.productId, prodA));
    const [stockB] = await db
      .select()
      .from(inventoryItems)
      .where(eq(inventoryItems.productId, prodB));
    expect(stockA).toMatchObject({ onHand: 5, reserved: 2 });
    expect(stockB).toMatchObject({ onHand: 4, reserved: 3 });

    const [dbCart] = await db
      .select()
      .from(carts)
      .where(eq(carts.userId, customer.userId));
    expect(await db.$count(cartItems, eq(cartItems.cartId, dbCart!.id))).toBe(
      0,
    );

    // Merchant isolation & privacy.
    const merchantAOrders = await http
      .get(`/api/v1/organizations/${mA.organizationId}/orders`)
      .set('Cookie', mA.merchant.cookies)
      .expect(200);
    expect(merchantAOrders.body.items).toHaveLength(1);
    expect(merchantAOrders.body.items[0]).toMatchObject({
      checkoutId,
      organizationId: mA.organizationId,
      subtotalMinor: 2500,
      status: 'pending_payment',
    });
    expect(merchantAOrders.body.items[0]).not.toHaveProperty('customerUserId');
    expect(merchantAOrders.body.items[0]).not.toHaveProperty(
      'totalAmountMinor',
    );

    await http
      .get(`/api/v1/organizations/${mA.organizationId}/orders`)
      .set('Cookie', mB.merchant.cookies)
      .expect(403);

    // Customer isolation & platform authorization.
    await http
      .get(`/api/v1/checkouts/${checkoutId}`)
      .set('Cookie', otherCustomer.cookies)
      .expect(404);
    await http
      .post(`/api/v1/checkouts/${checkoutId}/cancel`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', otherCustomer.cookies)
      .send({})
      .expect(404);
    await http
      .get('/api/v1/admin/checkouts')
      .set('Cookie', customer.cookies)
      .expect(403);
    await http
      .get(`/api/v1/admin/checkouts/${checkoutId}`)
      .set('Cookie', adminCookies)
      .expect(200);

    // No public payment confirmation path exists.
    await http
      .post(`/api/v1/checkouts/${checkoutId}/confirm`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', adminCookies)
      .send({})
      .expect(404);

    // 13. Replay checkout request (same key + quoteToken) returns original creation result; different quoteToken returns 409.
    const replay1 = await http
      .post('/api/v1/checkouts')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .set('Idempotency-Key', idempotencyKey)
      .send({ quoteToken })
      .expect(201);
    expect(replay1.body).toEqual(createRes.body);

    await http
      .post('/api/v1/checkouts')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .set('Idempotency-Key', idempotencyKey)
      .send({ quoteToken: `qt_v1_${'b'.repeat(64)}` })
      .expect(409);

    // 14. Cancel checkout and verify stock release in DB + HTTP, while creation replay preserves original creation snapshot.
    const cancelRes = await http
      .post(`/api/v1/checkouts/${checkoutId}/cancel`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .send({})
      .expect(200);
    expect(cancelRes.body.status).toBe('cancelled');
    expect(cancelRes.body.cancelledAt).not.toBeNull();

    const [stockAAfterCancel] = await db
      .select()
      .from(inventoryItems)
      .where(eq(inventoryItems.productId, prodA));
    const [stockBAfterCancel] = await db
      .select()
      .from(inventoryItems)
      .where(eq(inventoryItems.productId, prodB));
    expect(stockAAfterCancel).toMatchObject({ onHand: 5, reserved: 0 });
    expect(stockBAfterCancel).toMatchObject({ onHand: 4, reserved: 0 });

    const resRows = await db
      .select({ status: inventoryReservations.status })
      .from(inventoryReservations)
      .where(eq(inventoryReservations.checkoutId, checkoutId));
    expect(resRows.map((r) => r.status)).toEqual(['released', 'released']);

    const replayAfterCancel = await http
      .post('/api/v1/checkouts')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', customer.cookies)
      .set('Idempotency-Key', idempotencyKey)
      .send({ quoteToken })
      .expect(201);
    expect(replayAfterCancel.body).toEqual(createRes.body);

    const getAfterCancel = await http
      .get(`/api/v1/checkouts/${checkoutId}`)
      .set('Cookie', customer.cookies)
      .expect(200);
    expect(getAfterCancel.body.status).toBe('cancelled');

    // 15. Native admin account deletion must preserve regular customers with checkout history.
    const sessionsBeforeDelete = await db.$count(
      session,
      eq(session.userId, customer.userId),
    );
    expect(sessionsBeforeDelete).toBeGreaterThanOrEqual(1);

    await http
      .post('/api/auth/admin/remove-user')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', adminCookies)
      .send({ userId: customer.userId })
      .expect(403);

    await setGlobalRole(db, admin.userId, 'super_admin');
    const superAdminCookies = await signIn(app, adminCreds);
    const superAdminDeleteRes = await http
      .post('/api/auth/admin/remove-user')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', superAdminCookies)
      .send({ userId: customer.userId });
    expect(superAdminDeleteRes.status).toBeGreaterThanOrEqual(400);

    expect(await db.$count(user, eq(user.id, customer.userId))).toBe(1);
    expect(await db.$count(account, eq(account.userId, customer.userId))).toBe(
      1,
    );
    expect(await db.$count(session, eq(session.userId, customer.userId))).toBe(
      sessionsBeforeDelete,
    );
    expect(await db.$count(checkouts, eq(checkouts.id, checkoutId))).toBe(1);
    expect(
      await db.$count(storeOrders, eq(storeOrders.checkoutId, checkoutId)),
    ).toBe(2);
    expect(
      await db.$count(orderItems, eq(orderItems.checkoutId, checkoutId)),
    ).toBe(2);
    expect(
      await db.$count(
        inventoryReservations,
        eq(inventoryReservations.checkoutId, checkoutId),
      ),
    ).toBe(2);

    await http
      .get('/api/v1/checkouts')
      .set('Cookie', customer.cookies)
      .expect(200);
    const freshCustomerCookies = await signIn(app, customerCreds);
    await http
      .get('/api/v1/checkouts')
      .set('Cookie', freshCustomerCookies)
      .expect(200);
  });
});
