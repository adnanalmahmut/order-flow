import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import { CartService } from '../../src/modules/cart/cart.service.js';
import { CheckoutFacade } from '../../src/modules/checkout/checkout.facade.js';
import { CheckoutService } from '../../src/modules/checkout/checkout.service.js';
import { InventoryFacade } from '../../src/modules/inventory/inventory.facade.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import {
  inventoryItems,
  inventoryReservationEvents,
  inventoryReservations,
} from '../../src/modules/inventory/inventory.tables.js';
import { OrdersFacade } from '../../src/modules/orders/orders.facade.js';
import { checkouts } from '../../src/modules/orders/orders.tables.js';
import { seedProduct } from '../support/product-fixture.js';
import { seedStore } from '../support/store-fixture.js';

let mod: TestingModule;
let db: Database;
let pool: Pool;
let checkoutService: CheckoutService;
let checkoutFacade: CheckoutFacade;
let cartService: CartService;
let inventoryService: InventoryService;
let inventoryFacade: InventoryFacade;
let ordersFacade: OrdersFacade;

beforeAll(async () => {
  mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  db = mod.get(getDrizzleToken());
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  checkoutService = mod.get(CheckoutService);
  checkoutFacade = mod.get(CheckoutFacade);
  cartService = mod.get(CartService);
  inventoryService = mod.get(InventoryService);
  inventoryFacade = mod.get(InventoryFacade);
  ordersFacade = mod.get(OrdersFacade);
});

afterAll(async () => {
  await pool?.end();
  await mod?.close();
});

async function seedVerifiedUser(prefix: string) {
  const id = randomUUID();
  await db.insert(user).values({
    id,
    name: prefix,
    email: `${prefix}-${id}@deadlines.test`,
    emailVerified: true,
  });
  return id;
}

async function seedCatalogItem(stock: number, priceMinor = 500) {
  const ownerId = await seedVerifiedUser('owner');
  const store = await seedStore(db, ownerId, 'active');
  const product = await seedProduct(db, store, priceMinor);
  await inventoryService.adjust(store.organizationId, product.id, ownerId, {
    type: 'increase',
    quantity: stock,
    operationId: randomUUID(),
  });
  return { ownerId, store, product };
}

async function seedPendingWithRelativeTtl(ttlMs: number, qty = 2) {
  const customerId = await seedVerifiedUser('cust');
  const { store, product } = await seedCatalogItem(10, 500);

  const created = await db.transaction(async (tx) => {
    const dbNow = await ordersFacade.readDatabaseTime(tx);
    const expiresAt = new Date(dbNow.getTime() + ttlMs);
    const checkout = await ordersFacade.createPendingCheckout(tx, {
      customerUserId: customerId,
      sourceCartId: randomUUID(),
      sourceCartRevision: 1,
      idempotencyKey: randomUUID(),
      requestFingerprint: `fp-${randomUUID()}`,
      totalAmountMinor: qty * 500,
      currency: 'USD',
      reservationExpiresAt: expiresAt,
      createdAt: dbNow,
      storeOrders: [
        {
          organizationId: store.organizationId,
          storeId: store.id,
          storeNameSnapshot: store.name,
          storeSlugSnapshot: store.slug,
          subtotalMinor: qty * 500,
          items: [
            {
              productId: product.id,
              productNameSnapshot: product.name,
              skuSnapshot: product.sku,
              unitPriceMinor: 500,
              quantity: qty,
              lineTotalMinor: qty * 500,
            },
          ],
        },
      ],
    });
    const orderItem = checkout.storeOrders[0]!.items[0]!;
    await inventoryFacade.reserveForCheckout(tx, {
      checkoutId: checkout.id,
      actorUserId: customerId,
      items: [
        {
          orderItemId: orderItem.id,
          productId: product.id,
          organizationId: store.organizationId,
          storeId: store.id,
          quantity: qty,
        },
      ],
    });
    return checkout;
  });

  return { customerId, store, product, checkout: created };
}

async function assertHeldAndUnconsumed(
  checkoutId: string,
  organizationId: string,
  productId: string,
  expectedReserved: number,
) {
  const [checkoutRow] = await db
    .select({ status: checkouts.status, confirmedAt: checkouts.confirmedAt })
    .from(checkouts)
    .where(eq(checkouts.id, checkoutId));
  expect(checkoutRow).toEqual({ status: 'pending_payment', confirmedAt: null });

  expect(await inventoryService.read(organizationId, productId)).toMatchObject({
    onHand: 10,
    reserved: expectedReserved,
    available: 10 - expectedReserved,
  });

  const resRows = await db
    .select({
      status: inventoryReservations.status,
      consumedAt: inventoryReservations.consumedAt,
    })
    .from(inventoryReservations)
    .where(eq(inventoryReservations.checkoutId, checkoutId));
  expect(resRows).toEqual([{ status: 'held', consumedAt: null }]);

  const eventRows = await db
    .select({ eventType: inventoryReservationEvents.eventType })
    .from(inventoryReservationEvents)
    .where(eq(inventoryReservationEvents.checkoutId, checkoutId));
  expect(eventRows.map((e) => e.eventType)).toEqual(['reserved']);
}

describe('Checkout clock_timestamp() deadline enforcement (PostgreSQL integration)', () => {
  it('rejects confirmation when transaction begins before deadline and confirms after deadline passes', async () => {
    const { customerId, store, product, checkout } =
      await seedPendingWithRelativeTtl(250, 2);

    await expect(
      db.transaction(async (tx) => {
        // Materialize PostgreSQL transaction start timestamp now() while still before deadline.
        const [clockRow] = await tx
          .select({
            txNow: sql<Date | string>`now()`,
            clockNow: sql<Date | string>`clock_timestamp()`,
          })
          .from(sql`(select 1) as _t`);
        const txNow = new Date(clockRow!.txNow);
        expect(txNow.getTime()).toBeLessThan(
          new Date(checkout.reservationExpiresAt).getTime(),
        );

        // Sleep past the reservation deadline while keeping tx's frozen now() before deadline.
        await tx.execute(sql`SELECT pg_sleep(0.4)`);

        return checkoutFacade.confirmPaidCheckout(tx, {
          checkoutId: checkout.id,
          expectedAmountMinor: checkout.totalAmountMinor,
          expectedCurrency: 'USD',
          actorUserId: customerId,
        });
      }),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'CHECKOUT_EXPIRED' },
    });

    await assertHeldAndUnconsumed(
      checkout.id,
      store.organizationId,
      product.id,
      2,
    );
  });

  it('rejects confirmation and rolls back consumption when deadline crosses while waiting on inventory lock', async () => {
    const { customerId, store, product, checkout } =
      await seedPendingWithRelativeTtl(350, 2);

    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        `SELECT product_id FROM inventory_items WHERE product_id = $1 FOR UPDATE`,
        [product.id],
      );

      // Start confirmation immediately so lockCheckout passes initial check while blocked on inventory_items.
      const confirmPromise = db.transaction((tx) =>
        checkoutFacade.confirmPaidCheckout(tx, {
          checkoutId: checkout.id,
          expectedAmountMinor: checkout.totalAmountMinor,
          expectedCurrency: 'USD',
          actorUserId: customerId,
        }),
      );
      const confirmRejection = expect(confirmPromise).rejects.toMatchObject({
        status: 409,
        response: { code: 'CHECKOUT_EXPIRED' },
      });

      // Hold the inventory lock past reservationExpiresAt before letting confirm proceed.
      await new Promise((resolve) => setTimeout(resolve, 450));
      await blocker.query('ROLLBACK');

      await confirmRejection;
    } finally {
      blocker.release();
    }

    await assertHeldAndUnconsumed(
      checkout.id,
      store.organizationId,
      product.id,
      2,
    );
  });

  it('rolls back inventory consumption via savepoint even when caller catches CHECKOUT_EXPIRED inside outer tx', async () => {
    const { customerId, store, product, checkout } =
      await seedPendingWithRelativeTtl(350, 3);

    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        `SELECT product_id FROM inventory_items WHERE product_id = $1 FOR UPDATE`,
        [product.id],
      );

      let caughtCode: string | undefined;
      const outerPromise = db.transaction(async (outerTx) => {
        try {
          await checkoutFacade.confirmPaidCheckout(outerTx, {
            checkoutId: checkout.id,
            expectedAmountMinor: checkout.totalAmountMinor,
            expectedCurrency: 'USD',
            actorUserId: customerId,
          });
        } catch (error) {
          caughtCode = (error as { response?: { code?: string } })?.response
            ?.code;
        }
        // Keep outer transaction healthy and verify reads inside outerTx already reflect rolled-back state.
        const [itemInsideOuter] = await outerTx
          .select()
          .from(inventoryItems)
          .where(eq(inventoryItems.productId, product.id));
        expect(itemInsideOuter).toMatchObject({ onHand: 10, reserved: 3 });
      });

      await new Promise((resolve) => setTimeout(resolve, 450));
      await blocker.query('ROLLBACK');

      await outerPromise;
      expect(caughtCode).toBe('CHECKOUT_EXPIRED');
    } finally {
      blocker.release();
    }

    await assertHeldAndUnconsumed(
      checkout.id,
      store.organizationId,
      product.id,
      3,
    );
  });

  it('computes reservation deadline from clock_timestamp() after lock acquisition during checkout creation', async () => {
    const customerId = await seedVerifiedUser('create-ttl-cust');
    const { product } = await seedCatalogItem(5, 700);
    await cartService.put(customerId, product.id, 1);
    const quote = await checkoutService.quote(customerId);
    expect(quote.eligible).toBe(true);

    const blocker = await pool.connect();
    try {
      const startClock = await ordersFacade.readDatabaseTime(db);
      await blocker.query('BEGIN');
      await blocker.query(
        `SELECT product_id FROM inventory_items WHERE product_id = $1 FOR UPDATE`,
        [product.id],
      );

      const createPromise = checkoutService.create(
        customerId,
        randomUUID(),
        quote.quoteToken!,
      );

      // Delay lock release so transaction start now() lags behind lock-acquisition clock_timestamp().
      await new Promise((resolve) => setTimeout(resolve, 350));
      await blocker.query('ROLLBACK');

      const created = await createPromise;
      const createdAtMs = new Date(created.createdAt).getTime();
      const expiresAtMs = new Date(created.reservationExpiresAt).getTime();

      expect(createdAtMs - startClock.getTime()).toBeGreaterThanOrEqual(250);
      expect(expiresAtMs - createdAtMs).toBe(15 * 60_000);
    } finally {
      blocker.release();
    }
  });
});
