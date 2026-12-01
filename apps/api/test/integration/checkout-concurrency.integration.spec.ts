import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import { CartService } from '../../src/modules/cart/cart.service.js';
import { CheckoutExpirationService } from '../../src/modules/checkout/checkout-expiration.service.js';
import { CheckoutFacade } from '../../src/modules/checkout/checkout.facade.js';
import { CheckoutService } from '../../src/modules/checkout/checkout.service.js';
import { InventoryFacade } from '../../src/modules/inventory/inventory.facade.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import { OrdersFacade } from '../../src/modules/orders/orders.facade.js';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import { checkouts } from '../../src/modules/orders/orders.tables.js';
import { seedProduct } from '../support/product-fixture.js';
import { seedStore } from '../support/store-fixture.js';

let mod: TestingModule;
let db: Database;
let checkoutService: CheckoutService;
let checkoutFacade: CheckoutFacade;
let expirationService: CheckoutExpirationService;
let cartService: CartService;
let inventoryService: InventoryService;
let ordersFacade: OrdersFacade;
let ordersService: OrdersService;
let inventoryFacade: InventoryFacade;

beforeAll(async () => {
  mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  db = mod.get(getDrizzleToken());
  checkoutService = mod.get(CheckoutService);
  checkoutFacade = mod.get(CheckoutFacade);
  expirationService = mod.get(CheckoutExpirationService);
  cartService = mod.get(CartService);
  inventoryService = mod.get(InventoryService);
  ordersFacade = mod.get(OrdersFacade);
  ordersService = mod.get(OrdersService);
  inventoryFacade = mod.get(InventoryFacade);
});

afterAll(async () => {
  await mod?.close();
});

async function seedVerifiedUser(prefix: string) {
  const id = randomUUID();
  await db.insert(user).values({
    id,
    name: prefix,
    email: `${prefix}-${id}@checkout-conc.test`,
    emailVerified: true,
  });
  return id;
}

describe('Checkout concurrency invariants (PostgreSQL integration)', () => {
  it('handles concurrent identical idempotent requests, same-key conflicts, and different-key same-revision races', async () => {
    const cust = await seedVerifiedUser('idem-cust');
    const owner = await seedVerifiedUser('idem-owner');
    const store = await seedStore(db, owner, 'active');
    const product = await seedProduct(db, store, 300);
    await inventoryService.adjust(store.organizationId, product.id, owner, {
      type: 'increase',
      quantity: 10,
      operationId: randomUUID(),
    });

    await cartService.put(cust, product.id, 2);
    const quote = await checkoutService.quote(cust);
    const sameKey = randomUUID();

    // 5 concurrent identical requests create exactly 1 checkout and return identical results.
    const identicalResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        checkoutService.create(cust, sameKey, quote.quoteToken!),
      ),
    );
    expect(new Set(identicalResults.map((c) => c.id)).size).toBe(1);
    expect(await db.$count(checkouts, eq(checkouts.customerUserId, cust))).toBe(
      1,
    );
    expect(
      await inventoryService.read(store.organizationId, product.id),
    ).toMatchObject({ onHand: 10, reserved: 2, available: 8 });

    // Reusing same key with a different quoteToken fails with 409 CHECKOUT_IDEMPOTENCY_CONFLICT.
    const otherToken = `qt_v1_${'f'.repeat(64)}`;
    await expect(
      checkoutService.create(cust, sameKey, otherToken),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'CHECKOUT_IDEMPOTENCY_CONFLICT' },
    });

    // Different keys targeting the same cart revision: at most one succeeds.
    await cartService.put(cust, product.id, 3);
    const quote2 = await checkoutService.quote(cust);
    const diffKeyAttempts = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        checkoutService.create(cust, randomUUID(), quote2.quoteToken!),
      ),
    );
    expect(
      diffKeyAttempts.filter((r) => r.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(await db.$count(checkouts, eq(checkouts.customerUserId, cust))).toBe(
      2,
    );
    expect(
      await inventoryService.read(store.organizationId, product.id),
    ).toMatchObject({ onHand: 10, reserved: 5, available: 5 });
  });

  it('prevents overselling across racing customers, opposite product ordering, stock adjustments, and cart updates', async () => {
    const owner = await seedVerifiedUser('race-owner');
    const store = await seedStore(db, owner, 'active');
    const p1 = await seedProduct(db, store, 100);
    const p2 = await seedProduct(db, store, 200);

    await inventoryService.adjust(store.organizationId, p1.id, owner, {
      type: 'increase',
      quantity: 1,
      operationId: randomUUID(),
    });
    await inventoryService.adjust(store.organizationId, p2.id, owner, {
      type: 'increase',
      quantity: 5,
      operationId: randomUUID(),
    });

    // 5 customers populate carts in opposite insertion orders and quote the last unit of p1.
    const racers = await Promise.all(
      Array.from({ length: 5 }, async (_, idx) => {
        const cust = await seedVerifiedUser(`racer-${idx}`);
        if (idx % 2 === 0) {
          await cartService.put(cust, p1.id, 1);
          await cartService.put(cust, p2.id, 1);
        } else {
          await cartService.put(cust, p2.id, 1);
          await cartService.put(cust, p1.id, 1);
        }
        const quote = await checkoutService.quote(cust);
        return { cust, quote };
      }),
    );

    const raceResults = await Promise.allSettled(
      racers.map((r) =>
        checkoutService.create(r.cust, randomUUID(), r.quote.quoteToken!),
      ),
    );
    expect(raceResults.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      await inventoryService.read(store.organizationId, p1.id),
    ).toMatchObject({ onHand: 1, reserved: 1, available: 0 });
    expect(
      await inventoryService.read(store.organizationId, p2.id),
    ).toMatchObject({ onHand: 5, reserved: 1, available: 4 });

    // Concurrent stock decrease + checkout on p2 (4 available; each requests 3).
    const adjCust = await seedVerifiedUser('adj-cust');
    await cartService.put(adjCust, p2.id, 3);
    const adjQuote = await checkoutService.quote(adjCust);
    const [coAttempt, decAttempt] = await Promise.allSettled([
      checkoutService.create(adjCust, randomUUID(), adjQuote.quoteToken!),
      inventoryService.adjust(store.organizationId, p2.id, owner, {
        type: 'decrease',
        quantity: 3,
        operationId: randomUUID(),
      }),
    ]);
    expect(
      [coAttempt, decAttempt].filter((r) => r.status === 'fulfilled'),
    ).toHaveLength(1);
    const p2After = await inventoryService.read(store.organizationId, p2.id);
    expect(p2After.available).toBeGreaterThanOrEqual(0);
    expect(p2After.reserved).toBeLessThanOrEqual(p2After.onHand);

    // Concurrent cart update + checkout using pre-update quote on a stocked product.
    const p3 = await seedProduct(db, store, 200);
    await inventoryService.adjust(store.organizationId, p3.id, owner, {
      type: 'increase',
      quantity: 10,
      operationId: randomUUID(),
    });
    const cartCust = await seedVerifiedUser('cart-race-cust');
    await cartService.put(cartCust, p3.id, 1);
    const preUpdateQuote = await checkoutService.quote(cartCust);
    const [cartPutRes, cartCoRes] = await Promise.allSettled([
      cartService.put(cartCust, p3.id, 2),
      checkoutService.create(
        cartCust,
        randomUUID(),
        preUpdateQuote.quoteToken!,
      ),
    ]);
    // Either cart update won first (checkout rejected with stale quote) OR checkout won first (cart now has 2 of p2, checkout has 1).
    expect(cartPutRes.status).toBe('fulfilled');
    if (cartCoRes.status === 'fulfilled') {
      expect(cartCoRes.value.totalAmountMinor).toBe(200);
    } else {
      expect(cartCoRes.reason).toMatchObject({
        status: 409,
        response: { code: 'CHECKOUT_QUOTE_CHANGED' },
      });
    }
  });

  it('serializes concurrent cancellation, expiration sweeps, and internal payment confirmation without double release or consumption', async () => {
    const owner = await seedVerifiedUser('term-owner');
    const store = await seedStore(db, owner, 'active');
    const product = await seedProduct(db, store, 500);
    await inventoryService.adjust(store.organizationId, product.id, owner, {
      type: 'increase',
      quantity: 20,
      operationId: randomUUID(),
    });

    const cust = await seedVerifiedUser('term-cust');

    const seedOverdue = async () =>
      db.transaction(async (tx) => {
        const pastCreated = new Date(Date.now() - 20 * 60_000);
        const pastExpires = new Date(Date.now() - 5 * 60_000);
        const co = await ordersFacade.createPendingCheckout(tx, {
          customerUserId: cust,
          sourceCartId: randomUUID(),
          sourceCartRevision: 1,
          idempotencyKey: randomUUID(),
          requestFingerprint: `fp-${randomUUID()}`,
          totalAmountMinor: 500,
          currency: 'USD',
          reservationExpiresAt: pastExpires,
          createdAt: pastCreated,
          storeOrders: [
            {
              organizationId: store.organizationId,
              storeId: store.id,
              storeNameSnapshot: store.name,
              storeSlugSnapshot: store.slug,
              subtotalMinor: 500,
              items: [
                {
                  productId: product.id,
                  productNameSnapshot: product.name,
                  skuSnapshot: product.sku,
                  unitPriceMinor: 500,
                  quantity: 1,
                  lineTotalMinor: 500,
                },
              ],
            },
          ],
        });
        const oi = co.storeOrders[0]!.items[0]!;
        await inventoryFacade.reserveForCheckout(tx, {
          checkoutId: co.id,
          actorUserId: cust,
          items: [
            {
              orderItemId: oi.id,
              productId: oi.productId,
              organizationId: oi.organizationId,
              storeId: oi.storeId,
              quantity: oi.quantity,
            },
          ],
        });
        return co;
      });

    // Concurrent cancel vs expiration sweep on overdue checkout.
    const overdue = await seedOverdue();
    const [cancelOutcome, sweepOutcome] = await Promise.allSettled([
      checkoutService.cancel(cust, overdue.id),
      expirationService.runSweep(10),
    ]);
    expect(sweepOutcome.status).toBe('fulfilled');
    if (cancelOutcome.status === 'fulfilled') {
      expect(cancelOutcome.value.status).toBe('expired');
    } else {
      expect(cancelOutcome.reason).toMatchObject({
        status: 409,
        response: { code: 'CHECKOUT_EXPIRED' },
      });
    }
    expect(
      (await ordersService.readCustomerCheckout(cust, overdue.id)).status,
    ).toBe('expired');

    // Concurrent expiration sweeps across multiple overdue checkouts using FOR UPDATE SKIP LOCKED.
    const batch = await Promise.all([
      seedOverdue(),
      seedOverdue(),
      seedOverdue(),
      seedOverdue(),
    ]);
    const workerTx = () =>
      db.transaction(async (tx) => {
        let count = 0;
        for (;;) {
          const locked = await ordersFacade.lockNextExpiredPending(tx);
          if (!locked) break;
          await inventoryFacade.releaseForCheckout(tx, locked.id, null);
          await ordersFacade.transitionStatus(
            tx,
            locked.id,
            'expired',
            locked.dbNow,
          );
          count++;
        }
        return count;
      });
    const [w1, w2] = await Promise.all([workerTx(), workerTx()]);
    expect(w1 + w2).toBe(batch.length);

    // Concurrent internal confirmPaidCheckout vs cancel on an active pending checkout.
    await cartService.put(cust, product.id, 2);
    const quote = await checkoutService.quote(cust);
    const active = await checkoutService.create(
      cust,
      randomUUID(),
      quote.quoteToken!,
    );

    const [confirmRace, cancelRace] = await Promise.allSettled([
      db.transaction((tx) =>
        checkoutFacade.confirmPaidCheckout(tx, {
          checkoutId: active.id,
          expectedAmountMinor: active.totalAmountMinor,
          expectedCurrency: 'USD',
        }),
      ),
      checkoutService.cancel(cust, active.id),
    ]);

    expect(
      [confirmRace, cancelRace].filter((r) => r.status === 'fulfilled'),
    ).toHaveLength(1);
    const finalStatus = (
      await ordersService.readCustomerCheckout(cust, active.id)
    ).status;
    expect(['confirmed', 'cancelled']).toContain(finalStatus);
    const finalStock = await inventoryService.read(
      store.organizationId,
      product.id,
    );
    expect(finalStock.reserved).toBe(0);
    expect(finalStock.onHand).toBe(finalStatus === 'confirmed' ? 18 : 20);
  });
});
