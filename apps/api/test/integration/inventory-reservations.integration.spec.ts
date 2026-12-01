import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { and, asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import { InventoryFacade } from '../../src/modules/inventory/inventory.facade.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import {
  inventoryItems,
  inventoryReservationEvents,
  inventoryReservations,
} from '../../src/modules/inventory/inventory.tables.js';
import { OrdersFacade } from '../../src/modules/orders/orders.facade.js';
import { seedProduct } from '../support/product-fixture.js';
import { seedStore } from '../support/store-fixture.js';

let mod: TestingModule;
let db: Database;
let inventoryFacade: InventoryFacade;
let inventoryService: InventoryService;
let ordersFacade: OrdersFacade;

beforeAll(async () => {
  mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  db = mod.get(getDrizzleToken());
  inventoryFacade = mod.get(InventoryFacade);
  inventoryService = mod.get(InventoryService);
  ordersFacade = mod.get(OrdersFacade);
});

afterAll(async () => {
  await mod?.close();
});

async function seedUser(prefix: string) {
  const id = randomUUID();
  await db
    .insert(user)
    .values({ id, name: prefix, email: `${prefix}-${id}@res.test` });
  return id;
}

async function seedCatalogProduct(
  ownerId: string,
  stockQty: number,
  priceMinor = 200,
) {
  const store = await seedStore(db, ownerId, 'active');
  const product = await seedProduct(db, store, priceMinor);
  if (stockQty > 0) {
    await inventoryService.adjust(store.organizationId, product.id, ownerId, {
      type: 'increase',
      quantity: stockQty,
      operationId: randomUUID(),
    });
  }
  return { store, product };
}

async function seedPendingCheckout(
  customerId: string,
  lines: Array<{
    store: { id: string; organizationId: string; name: string; slug: string };
    product: { id: string; name: string; sku: string; priceMinor: number };
    quantity: number;
  }>,
) {
  const byStore = new Map<
    string,
    {
      store: { id: string; organizationId: string; name: string; slug: string };
      items: Array<{
        productId: string;
        productNameSnapshot: string;
        skuSnapshot: string;
        unitPriceMinor: number;
        quantity: number;
        lineTotalMinor: number;
      }>;
      subtotalMinor: number;
    }
  >();

  let totalAmountMinor = 0;
  for (const line of lines) {
    const lineTotalMinor = line.product.priceMinor * line.quantity;
    totalAmountMinor += lineTotalMinor;
    const entry = byStore.get(line.store.id) ?? {
      store: line.store,
      items: [],
      subtotalMinor: 0,
    };
    entry.items.push({
      productId: line.product.id,
      productNameSnapshot: line.product.name,
      skuSnapshot: line.product.sku,
      unitPriceMinor: line.product.priceMinor,
      quantity: line.quantity,
      lineTotalMinor,
    });
    entry.subtotalMinor += lineTotalMinor;
    byStore.set(line.store.id, entry);
  }

  return db.transaction(async (tx) => {
    const dbNow = await ordersFacade.readDatabaseTime(tx);
    return ordersFacade.createPendingCheckout(tx, {
      customerUserId: customerId,
      sourceCartId: randomUUID(),
      sourceCartRevision: 1,
      idempotencyKey: randomUUID(),
      requestFingerprint: `fp-${randomUUID()}`,
      totalAmountMinor,
      currency: 'USD',
      reservationExpiresAt: new Date(dbNow.getTime() + 15 * 60_000),
      createdAt: dbNow,
      storeOrders: [...byStore.values()].map((group) => ({
        organizationId: group.store.organizationId,
        storeId: group.store.id,
        storeNameSnapshot: group.store.name,
        storeSlugSnapshot: group.store.slug,
        subtotalMinor: group.subtotalMinor,
        items: group.items,
      })),
    });
  });
}

describe('Inventory reservations (PostgreSQL integration)', () => {
  it('reserves, releases, and consumes across multiple stores with immutable ledger events and version progression', async () => {
    const customerId = await seedUser('cust');
    const ownerA = await seedUser('owner-a');
    const ownerB = await seedUser('owner-b');
    const a = await seedCatalogProduct(ownerA, 5, 100);
    const b = await seedCatalogProduct(ownerB, 4, 250);

    const checkout1 = await seedPendingCheckout(customerId, [
      { store: a.store, product: a.product, quantity: 2 },
      { store: b.store, product: b.product, quantity: 3 },
    ]);

    const items1 = await ordersFacade.readOrderItems(db, checkout1.id);
    const reserved = await db.transaction((tx) =>
      inventoryFacade.reserveForCheckout(tx, {
        checkoutId: checkout1.id,
        actorUserId: customerId,
        items: items1.map((i) => ({
          orderItemId: i.id,
          productId: i.productId,
          organizationId: i.organizationId,
          storeId: i.storeId,
          quantity: i.quantity,
        })),
      }),
    );

    expect(reserved).toHaveLength(2);
    expect(reserved.every((r) => r.status === 'held')).toBe(true);

    expect(
      await inventoryService.read(a.store.organizationId, a.product.id),
    ).toMatchObject({ onHand: 5, reserved: 2, available: 3, version: 2 });
    expect(
      await inventoryService.read(b.store.organizationId, b.product.id),
    ).toMatchObject({ onHand: 4, reserved: 3, available: 1, version: 2 });

    // Duplicate reservation for the same checkout fails.
    await expect(
      db.transaction((tx) =>
        inventoryFacade.reserveForCheckout(tx, {
          checkoutId: checkout1.id,
          actorUserId: customerId,
          items: items1.map((i) => ({
            orderItemId: i.id,
            productId: i.productId,
            organizationId: i.organizationId,
            storeId: i.storeId,
            quantity: i.quantity,
          })),
        }),
      ),
    ).rejects.toMatchObject({ status: 409 });

    // Manual movement afterwards keeps working; movement version skips version 2 (used by reservation).
    const movementAfterReserve = await inventoryService.adjust(
      a.store.organizationId,
      a.product.id,
      ownerA,
      { type: 'increase', quantity: 2, operationId: randomUUID() },
    );
    expect(movementAfterReserve.version).toBe(3);
    const history = await inventoryService.history(
      a.store.organizationId,
      a.product.id,
      { limit: 10 },
    );
    expect(history.items.map((m) => m.version)).toEqual([3, 1]);

    // Separate checkout holds remaining stock; releasing checkout1 must not affect checkout2.
    const checkout2 = await seedPendingCheckout(customerId, [
      { store: a.store, product: a.product, quantity: 1 },
    ]);
    const items2 = await ordersFacade.readOrderItems(db, checkout2.id);
    await db.transaction((tx) =>
      inventoryFacade.reserveForCheckout(tx, {
        checkoutId: checkout2.id,
        actorUserId: customerId,
        items: items2.map((i) => ({
          orderItemId: i.id,
          productId: i.productId,
          organizationId: i.organizationId,
          storeId: i.storeId,
          quantity: i.quantity,
        })),
      }),
    );

    const release1 = await db.transaction((tx) =>
      inventoryFacade.releaseForCheckout(tx, checkout1.id, customerId),
    );
    expect(release1.changed).toBe(true);
    expect(release1.status).toBe('released');

    // Idempotent second release writes no extra events.
    const releaseAgain = await db.transaction((tx) =>
      inventoryFacade.releaseForCheckout(tx, checkout1.id, customerId),
    );
    expect(releaseAgain.changed).toBe(false);

    // Conflicting transition after release fails.
    await expect(
      db.transaction((tx) =>
        inventoryFacade.consumeForCheckout(tx, checkout1.id, customerId),
      ),
    ).rejects.toMatchObject({ status: 409 });

    expect(
      await inventoryService.read(a.store.organizationId, a.product.id),
    ).toMatchObject({ onHand: 7, reserved: 1, available: 6, version: 5 });

    // Consume checkout2 and verify idempotency + conflict.
    const consume2 = await db.transaction((tx) =>
      inventoryFacade.consumeForCheckout(tx, checkout2.id, customerId),
    );
    expect(consume2.changed).toBe(true);
    expect(consume2.status).toBe('consumed');

    const consume2Again = await db.transaction((tx) =>
      inventoryFacade.consumeForCheckout(tx, checkout2.id, customerId),
    );
    expect(consume2Again.changed).toBe(false);

    await expect(
      db.transaction((tx) =>
        inventoryFacade.releaseForCheckout(tx, checkout2.id, customerId),
      ),
    ).rejects.toMatchObject({ status: 409 });

    expect(
      await inventoryService.read(a.store.organizationId, a.product.id),
    ).toMatchObject({ onHand: 6, reserved: 0, available: 6, version: 6 });

    // Verify aggregate invariant: inventory_items.reserved == SUM(held reserved_quantity).
    const [heldRow] = await db
      .select({
        heldSum: sql<number>`coalesce(sum(${inventoryReservations.reservedQuantity}), 0)::int`,
      })
      .from(inventoryReservations)
      .where(
        and(
          eq(inventoryReservations.productId, a.product.id),
          eq(inventoryReservations.status, 'held'),
        ),
      );
    expect(heldRow!.heldSum).toBe(0);

    // Ledger events are immutable.
    const events = await db
      .select()
      .from(inventoryReservationEvents)
      .where(eq(inventoryReservationEvents.productId, a.product.id))
      .orderBy(asc(inventoryReservationEvents.inventoryVersion));
    expect(events.map((e) => e.eventType)).toEqual([
      'reserved',
      'reserved',
      'released',
      'consumed',
    ]);
    await expect(
      db
        .update(inventoryReservationEvents)
        .set({ quantity: 99 })
        .where(eq(inventoryReservationEvents.id, events[0]!.id)),
    ).rejects.toThrow();
    await expect(
      db
        .delete(inventoryReservationEvents)
        .where(eq(inventoryReservationEvents.id, events[0]!.id)),
    ).rejects.toThrow();
    await expect(
      db
        .delete(inventoryReservations)
        .where(eq(inventoryReservations.checkoutId, checkout1.id)),
    ).rejects.toThrow();

    // 6-column ledger FK rejects events referencing another checkout or mismatched quantity.
    const [res2] = await db
      .select()
      .from(inventoryReservations)
      .where(eq(inventoryReservations.checkoutId, checkout2.id));
    await expect(
      db.insert(inventoryReservationEvents).values({
        id: randomUUID(),
        reservationId: res2!.id,
        checkoutId: checkout1.id,
        productId: res2!.productId,
        organizationId: res2!.organizationId,
        storeId: res2!.storeId,
        eventType: 'released',
        quantity: res2!.reservedQuantity,
        beforeOnHand: 7,
        afterOnHand: 7,
        beforeReserved: res2!.reservedQuantity,
        afterReserved: 0,
        inventoryVersion: 99,
      }),
    ).rejects.toMatchObject({ cause: { code: '23503' } });

    await expect(
      db.insert(inventoryReservationEvents).values({
        id: randomUUID(),
        reservationId: res2!.id,
        checkoutId: res2!.checkoutId,
        productId: res2!.productId,
        organizationId: res2!.organizationId,
        storeId: res2!.storeId,
        eventType: 'released',
        quantity: res2!.reservedQuantity + 1,
        beforeOnHand: 7,
        afterOnHand: 7,
        beforeReserved: res2!.reservedQuantity + 1,
        afterReserved: 0,
        inventoryVersion: 99,
      }),
    ).rejects.toMatchObject({ cause: { code: '23503' } });
  });

  it('rolls back entire multi-store batch on missing inventory, insufficient stock, or tenant mismatch', async () => {
    const customerId = await seedUser('rollback-cust');
    const ownerA = await seedUser('rollback-owner-a');
    const ownerB = await seedUser('rollback-owner-b');
    const a = await seedCatalogProduct(ownerA, 5, 100);
    const b = await seedCatalogProduct(ownerB, 0, 200); // zero / missing inventory row

    const checkout = await seedPendingCheckout(customerId, [
      { store: a.store, product: a.product, quantity: 3 },
      { store: b.store, product: b.product, quantity: 1 },
    ]);
    const items = await ordersFacade.readOrderItems(db, checkout.id);

    await expect(
      db.transaction((tx) =>
        inventoryFacade.reserveForCheckout(tx, {
          checkoutId: checkout.id,
          actorUserId: customerId,
          items: items.map((i) => ({
            orderItemId: i.id,
            productId: i.productId,
            organizationId: i.organizationId,
            storeId: i.storeId,
            quantity: i.quantity,
          })),
        }),
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'INVENTORY_INSUFFICIENT_STOCK' },
    });

    expect(
      await inventoryService.read(a.store.organizationId, a.product.id),
    ).toMatchObject({ onHand: 5, reserved: 0, available: 5, version: 1 });
    expect(
      await db.$count(
        inventoryReservations,
        eq(inventoryReservations.checkoutId, checkout.id),
      ),
    ).toBe(0);

    // Tenant mismatch rejected.
    await expect(
      db.transaction((tx) =>
        inventoryFacade.lockAndCheckAvailability(tx, [
          {
            productId: a.product.id,
            organizationId: b.store.organizationId,
            storeId: a.store.id,
            quantity: 1,
          },
        ]),
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'INVENTORY_RESERVATION_CONFLICT' },
    });
  });

  it('prevents overselling under concurrent reservation, opposite product orderings, manual adjustment, and concurrent release vs consume', async () => {
    const owner = await seedUser('conc-owner');
    const store = await seedStore(db, owner, 'active');
    const p1 = await seedProduct(db, store, 100);
    const p2 = await seedProduct(db, store, 150);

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

    // 6 customers race for the last 1 unit of p1 (with opposite input orders against p2).
    const contenderCheckouts = await Promise.all(
      Array.from({ length: 6 }, async (_, idx) => {
        const cust = await seedUser(`racer-${idx}`);
        const co = await seedPendingCheckout(cust, [
          { store, product: p1, quantity: 1 },
          { store, product: p2, quantity: 1 },
        ]);
        const items = await ordersFacade.readOrderItems(db, co.id);
        return {
          cust,
          co,
          items: idx % 2 === 0 ? items : [...items].reverse(),
        };
      }),
    );

    const results = await Promise.allSettled(
      contenderCheckouts.map(({ cust, co, items }) =>
        db.transaction((tx) =>
          inventoryFacade.reserveForCheckout(tx, {
            checkoutId: co.id,
            actorUserId: cust,
            items: items.map((i) => ({
              orderItemId: i.id,
              productId: i.productId,
              organizationId: i.organizationId,
              storeId: i.storeId,
              quantity: i.quantity,
            })),
          }),
        ),
      ),
    );

    const winners = results.filter((r) => r.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    expect(
      await inventoryService.read(store.organizationId, p1.id),
    ).toMatchObject({ onHand: 1, reserved: 1, available: 0 });
    expect(
      await inventoryService.read(store.organizationId, p2.id),
    ).toMatchObject({ onHand: 5, reserved: 1, available: 4 });

    const winningCheckout =
      contenderCheckouts[results.findIndex((r) => r.status === 'fulfilled')]!
        .co;

    // Concurrent release vs consume on winningCheckout: exactly one wins.
    const [releaseRes, consumeRes] = await Promise.allSettled([
      db.transaction((tx) =>
        inventoryFacade.releaseForCheckout(tx, winningCheckout.id, owner),
      ),
      db.transaction((tx) =>
        inventoryFacade.consumeForCheckout(tx, winningCheckout.id, owner),
      ),
    ]);
    const settled = [releaseRes, consumeRes];
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(1);

    // Concurrent manual decrease + reservation on p2 (currently 4 available).
    const adjCo = await seedPendingCheckout(await seedUser('adj-cust'), [
      { store, product: p2, quantity: 3 },
    ]);
    const adjItems = await ordersFacade.readOrderItems(db, adjCo.id);
    const [reserveP2, decreaseP2] = await Promise.allSettled([
      db.transaction((tx) =>
        inventoryFacade.reserveForCheckout(tx, {
          checkoutId: adjCo.id,
          actorUserId: null,
          items: adjItems.map((i) => ({
            orderItemId: i.id,
            productId: i.productId,
            organizationId: i.organizationId,
            storeId: i.storeId,
            quantity: i.quantity,
          })),
        }),
      ),
      inventoryService.adjust(store.organizationId, p2.id, owner, {
        type: 'decrease',
        quantity: 3,
        operationId: randomUUID(),
      }),
    ]);

    const p2State = await inventoryService.read(store.organizationId, p2.id);
    expect(p2State.available).toBeGreaterThanOrEqual(0);
    expect(p2State.reserved).toBeLessThanOrEqual(p2State.onHand);
    // Available was 4 (if release won) or 4 (if consume won, p2 reserved dropped to 0 and onHand dropped to 4)
    // Either way, 3 + 3 = 6 > 4 so at most one of reserve(3) and decrease(3) can succeed!
    expect(
      [reserveP2, decreaseP2].filter((r) => r.status === 'fulfilled'),
    ).toHaveLength(1);

    // Assert DB-level invariant: inventory_items.reserved == sum of held reservations.
    const [dbStock] = await db
      .select()
      .from(inventoryItems)
      .where(eq(inventoryItems.productId, p2.id));
    const [heldRow2] = await db
      .select({
        heldP2: sql<number>`coalesce(sum(${inventoryReservations.reservedQuantity}), 0)::int`,
      })
      .from(inventoryReservations)
      .where(
        and(
          eq(inventoryReservations.productId, p2.id),
          eq(inventoryReservations.status, 'held'),
        ),
      );
    expect(dbStock!.reserved).toBe(heldRow2!.heldP2);
  });
});
