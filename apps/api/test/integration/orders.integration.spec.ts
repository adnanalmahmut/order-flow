import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import { carts } from '../../src/modules/cart/cart.tables.js';
import { CatalogService } from '../../src/modules/catalog/catalog.service.js';
import { products } from '../../src/modules/catalog/catalog.tables.js';
import { OrdersFacade } from '../../src/modules/orders/orders.facade.js';
import {
  MAX_ITEM_QUANTITY,
  MAX_ORDER_AMOUNT_MINOR,
  MAX_UNIT_PRICE_MINOR,
} from '../../src/modules/orders/orders.schemas.js';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import {
  checkouts,
  orderItems,
  storeOrders,
} from '../../src/modules/orders/orders.tables.js';
import { StoresService } from '../../src/modules/stores/stores.service.js';
import { seedProduct } from '../support/product-fixture.js';
import { seedStore } from '../support/store-fixture.js';

let mod: TestingModule;
let db: Database;
let facade: OrdersFacade;
let service: OrdersService;

beforeAll(async () => {
  mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  db = mod.get(getDrizzleToken());
  facade = mod.get(OrdersFacade);
  service = mod.get(OrdersService);
});

afterAll(async () => {
  await mod?.close();
});

async function seedUser(prefix: string) {
  const id = randomUUID();
  await db
    .insert(user)
    .values({ id, name: prefix, email: `${prefix}-${id}@orders.test` });
  return id;
}

describe('Orders domain (PostgreSQL integration)', () => {
  it('creates multi-store order aggregates in an explicit transaction and preserves immutable snapshots', async () => {
    const customerId = await seedUser('customer');
    const ownerA = await seedUser('owner-a');
    const ownerB = await seedUser('owner-b');
    const storeA = await seedStore(db, ownerA, 'active');
    const storeB = await seedStore(db, ownerB, 'active');
    const prodA = await seedProduct(db, storeA, 250);
    const prodB = await seedProduct(db, storeB, 415);

    const cartId = randomUUID();
    await db.insert(carts).values({ id: cartId, userId: customerId });

    const checkout = await db.transaction(async (tx) => {
      const dbNow = await facade.readDatabaseTime(tx);
      const expiresAt = new Date(dbNow.getTime() + 15 * 60_000);
      return facade.createPendingCheckout(tx, {
        customerUserId: customerId,
        sourceCartId: cartId,
        sourceCartRevision: 1,
        idempotencyKey: randomUUID(),
        requestFingerprint: 'fp-multistore',
        totalAmountMinor: 250 * 2 + 415 * 3,
        currency: 'USD',
        reservationExpiresAt: expiresAt,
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
                unitPriceMinor: 250,
                quantity: 2,
                lineTotalMinor: 500,
              },
            ],
          },
          {
            organizationId: storeB.organizationId,
            storeId: storeB.id,
            storeNameSnapshot: storeB.name,
            storeSlugSnapshot: storeB.slug,
            subtotalMinor: 1245,
            items: [
              {
                productId: prodB.id,
                productNameSnapshot: prodB.name,
                skuSnapshot: prodB.sku,
                unitPriceMinor: 415,
                quantity: 3,
                lineTotalMinor: 1245,
              },
            ],
          },
        ],
      });
    });

    expect(checkout.status).toBe('pending_payment');
    expect(checkout.totalAmountMinor).toBe(1745);
    expect(checkout.storeOrders).toHaveLength(2);

    // Mutate source store profile, product price/name, and delete source cart.
    await mod
      .get(StoresService)
      .update(storeA.organizationId, { name: 'Renamed Store A' });
    await mod.get(CatalogService).change(storeA.organizationId, prodA.id, {
      name: 'Renamed Apples',
      priceMinor: 9999,
    });
    await db.delete(carts).where(eq(carts.id, cartId));

    const reloaded = await service.readCustomerCheckout(
      customerId,
      checkout.id,
    );
    const reloadedStoreA = reloaded.storeOrders.find(
      (s) => s.storeId === storeA.id,
    )!;
    expect(reloadedStoreA.storeNameSnapshot).toBe(storeA.name);
    expect(reloadedStoreA.subtotalMinor).toBe(500);
    expect(reloadedStoreA.items[0]).toMatchObject({
      productNameSnapshot: prodA.name,
      skuSnapshot: prodA.sku,
      unitPriceMinor: 250,
      lineTotalMinor: 500,
    });

    // Database immutability triggers prevent updates/deletes on historical snapshots.
    const itemId = reloadedStoreA.items[0]!.id;
    await expect(
      db
        .update(orderItems)
        .set({ unitPriceMinor: 1 })
        .where(eq(orderItems.id, itemId)),
    ).rejects.toThrow();
    await expect(
      db.delete(orderItems).where(eq(orderItems.id, itemId)),
    ).rejects.toThrow();
    await expect(
      db
        .update(storeOrders)
        .set({ subtotalMinor: 1 })
        .where(eq(storeOrders.id, reloadedStoreA.id)),
    ).rejects.toThrow();
    await expect(
      db.delete(storeOrders).where(eq(storeOrders.id, reloadedStoreA.id)),
    ).rejects.toThrow();
    await expect(
      db.delete(checkouts).where(eq(checkouts.id, checkout.id)),
    ).rejects.toThrow();
    await expect(
      db
        .update(checkouts)
        .set({ totalAmountMinor: 1 })
        .where(eq(checkouts.id, checkout.id)),
    ).rejects.toThrow();
  });

  it('persists and reads back maximum supported bigint monetary total (21,260,088,105,300 cents)', async () => {
    const customerId = await seedUser('whale-customer');
    const ownerId = await seedUser('whale-owner');
    const store = await seedStore(db, ownerId, 'active');
    const baseProd = await seedProduct(db, store, MAX_UNIT_PRICE_MINOR);

    const extraProducts = Array.from({ length: 99 }, () => {
      const id = randomUUID();
      return {
        ...baseProd,
        id,
        sku: `MAX-${id}`,
        slug: `max-${id}`,
        priceMinor: MAX_UNIT_PRICE_MINOR,
      };
    });
    await db.insert(products).values(extraProducts);
    const allProducts = [baseProd, ...extraProducts];

    const created = await db.transaction(async (tx) => {
      const dbNow = await facade.readDatabaseTime(tx);
      return facade.createPendingCheckout(tx, {
        customerUserId: customerId,
        sourceCartId: randomUUID(),
        sourceCartRevision: 1,
        idempotencyKey: randomUUID(),
        requestFingerprint: 'fp-max',
        totalAmountMinor: MAX_ORDER_AMOUNT_MINOR,
        currency: 'USD',
        reservationExpiresAt: new Date(dbNow.getTime() + 900_000),
        createdAt: dbNow,
        storeOrders: [
          {
            organizationId: store.organizationId,
            storeId: store.id,
            storeNameSnapshot: store.name,
            storeSlugSnapshot: store.slug,
            subtotalMinor: MAX_ORDER_AMOUNT_MINOR,
            items: allProducts.map((p) => ({
              productId: p.id,
              productNameSnapshot: p.name,
              skuSnapshot: p.sku,
              unitPriceMinor: MAX_UNIT_PRICE_MINOR,
              quantity: MAX_ITEM_QUANTITY,
              lineTotalMinor: MAX_UNIT_PRICE_MINOR * MAX_ITEM_QUANTITY,
            })),
          },
        ],
      });
    });

    expect(created.totalAmountMinor).toBe(21260088105300);
    const readBack = await service.readAdminCheckout(created.id);
    expect(readBack.totalAmountMinor).toBe(21260088105300);
    expect(readBack.storeOrders[0]!.subtotalMinor).toBe(21260088105300);
  });

  it('enforces valid lifecycle transitions and rejects invalid transitions at both app and DB levels', async () => {
    const customerId = await seedUser('lifecycle-cust');
    const ownerId = await seedUser('lifecycle-owner');
    const store = await seedStore(db, ownerId, 'active');
    const prod = await seedProduct(db, store, 300);

    const makePending = async () =>
      db.transaction(async (tx) => {
        const dbNow = await facade.readDatabaseTime(tx);
        return facade.createPendingCheckout(tx, {
          customerUserId: customerId,
          sourceCartId: randomUUID(),
          sourceCartRevision: 1,
          idempotencyKey: randomUUID(),
          requestFingerprint: 'fp',
          totalAmountMinor: 300,
          currency: 'USD',
          reservationExpiresAt: new Date(dbNow.getTime() + 900_000),
          createdAt: dbNow,
          storeOrders: [
            {
              organizationId: store.organizationId,
              storeId: store.id,
              storeNameSnapshot: store.name,
              storeSlugSnapshot: store.slug,
              subtotalMinor: 300,
              items: [
                {
                  productId: prod.id,
                  productNameSnapshot: prod.name,
                  skuSnapshot: prod.sku,
                  unitPriceMinor: 300,
                  quantity: 1,
                  lineTotalMinor: 300,
                },
              ],
            },
          ],
        });
      });

    const c1 = await makePending();
    const confirmed = await db.transaction(async (tx) => {
      const locked = await facade.lockCheckout(tx, c1.id);
      expect(locked?.status).toBe('pending_payment');
      return facade.transitionStatus(tx, c1.id, 'confirmed', locked!.dbNow);
    });
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.confirmedAt).not.toBeNull();
    expect(confirmed.cancelledAt).toBeNull();
    expect(confirmed.expiredAt).toBeNull();

    // Terminal -> any other state fails via facade and via raw DB update.
    await expect(
      db.transaction((tx) =>
        facade.transitionStatus(tx, c1.id, 'cancelled', new Date()),
      ),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      db
        .update(checkouts)
        .set({
          status: 'cancelled',
          confirmedAt: null,
          cancelledAt: new Date(),
        })
        .where(eq(checkouts.id, c1.id)),
    ).rejects.toThrow();

    const c2 = await makePending();
    const cancelled = await db.transaction((tx) =>
      facade.transitionStatus(tx, c2.id, 'cancelled', new Date()),
    );
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancelledAt).not.toBeNull();

    const c3 = await makePending();
    const expired = await db.transaction((tx) =>
      facade.transitionStatus(tx, c3.id, 'expired', new Date()),
    );
    expect(expired.status).toBe('expired');
    expect(expired.expiredAt).not.toBeNull();

    await expect(
      db.transaction((tx) =>
        facade.transitionStatus(tx, c3.id, 'confirmed', new Date()),
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('enforces composite foreign keys, uniqueness, and deterministic cursor tie-breakers', async () => {
    const customerId = await seedUser('fk-cust');
    const ownerA = await seedUser('fk-owner-a');
    const ownerB = await seedUser('fk-owner-b');
    const storeA = await seedStore(db, ownerA, 'active');
    const storeB = await seedStore(db, ownerB, 'active');
    const prodA = await seedProduct(db, storeA, 100);
    const prodB = await seedProduct(db, storeB, 100);

    // Cross-tenant product FK on order_items is rejected by Postgres.
    const cId = randomUUID();
    const soId = randomUUID();
    await db.insert(checkouts).values({
      id: cId,
      customerUserId: customerId,
      sourceCartId: randomUUID(),
      sourceCartRevision: 1,
      idempotencyKey: randomUUID(),
      requestFingerprint: 'fp',
      totalAmountMinor: 100,
      reservationExpiresAt: new Date(Date.now() + 900_000),
    });
    await db.insert(storeOrders).values({
      id: soId,
      checkoutId: cId,
      organizationId: storeA.organizationId,
      storeId: storeA.id,
      storeNameSnapshot: storeA.name,
      storeSlugSnapshot: storeA.slug,
      subtotalMinor: 100,
    });
    await expect(
      db.insert(orderItems).values({
        id: randomUUID(),
        storeOrderId: soId,
        checkoutId: cId,
        organizationId: storeA.organizationId,
        storeId: storeA.id,
        productId: prodB.id, // belongs to storeB!
        productNameSnapshot: prodB.name,
        skuSnapshot: prodB.sku,
        unitPriceMinor: 100,
        quantity: 1,
        lineTotalMinor: 100,
      }),
    ).rejects.toMatchObject({ cause: { code: '23503' } });

    // Deterministic pagination tie-breaker when created_at is identical.
    const sameTs = new Date(Date.now() + 60_000);
    const ids = [
      '00000000-0000-4000-8000-000000000101',
      '00000000-0000-4000-8000-000000000102',
      '00000000-0000-4000-8000-000000000103',
    ];
    for (const id of ids) {
      await db.transaction((tx) =>
        facade.createPendingCheckout(tx, {
          id,
          customerUserId: customerId,
          sourceCartId: randomUUID(),
          sourceCartRevision: 1,
          idempotencyKey: randomUUID(),
          requestFingerprint: `fp-${id}`,
          totalAmountMinor: 100,
          currency: 'USD',
          reservationExpiresAt: new Date(sameTs.getTime() + 900_000),
          createdAt: sameTs,
          storeOrders: [
            {
              organizationId: storeA.organizationId,
              storeId: storeA.id,
              storeNameSnapshot: storeA.name,
              storeSlugSnapshot: storeA.slug,
              subtotalMinor: 100,
              items: [
                {
                  productId: prodA.id,
                  productNameSnapshot: prodA.name,
                  skuSnapshot: prodA.sku,
                  unitPriceMinor: 100,
                  quantity: 1,
                  lineTotalMinor: 100,
                },
              ],
            },
          ],
        }),
      );
    }

    const page1 = await service.listCustomerCheckouts(customerId, { limit: 2 });
    const page2 = await service.listCustomerCheckouts(customerId, {
      limit: 2,
      cursor: page1.nextCursor!,
    });
    expect(page1.items.map((x) => x.id)).toEqual([ids[2], ids[1]]);
    expect(page2.items.map((x) => x.id)).toEqual([ids[0], cId]);
    expect(page2.nextCursor).toBeNull();
  });
});
