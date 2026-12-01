import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import { CartService } from '../../src/modules/cart/cart.service.js';
import { cartItems, carts } from '../../src/modules/cart/cart.tables.js';
import { products } from '../../src/modules/catalog/catalog.tables.js';
import {
  inventoryItems,
  inventoryMovements,
} from '../../src/modules/inventory/inventory.tables.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import { CatalogService } from '../../src/modules/catalog/catalog.service.js';
import { StoresService } from '../../src/modules/stores/stores.service.js';
import { seedStore } from '../support/store-fixture.js';
import { seedProduct } from '../support/product-fixture.js';
let mod: TestingModule, db: Database, service: CartService;
beforeAll(async () => {
  mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  db = mod.get(getDrizzleToken());
  service = mod.get(CartService);
});
afterAll(async () => {
  await mod?.close();
});
async function account() {
  const id = randomUUID();
  await db
    .insert(user)
    .values({ id, name: 'Customer', email: id + '@cart.test' });
  return id;
}
async function product(price: number) {
  const owner = await account();
  const store = await seedStore(db, owner, 'active');
  const p = await seedProduct(db, store, price);
  await mod.get(InventoryService).adjust(store.organizationId, p.id, owner, {
    type: 'increase',
    quantity: 10,
    operationId: randomUUID(),
  });
  return { p, store, owner };
}
it('serializes initialization and absolute updates and keeps users isolated', async () => {
  const customer = await account(),
    other = await account();
  const { p } = await product(123);
  const reads = await Promise.all(
    Array.from({ length: 5 }, () => service.read(customer)),
  );
  expect(new Set(reads.map((cart) => cart.id)).size).toBe(1);
  expect(await db.$count(carts, eq(carts.userId, customer))).toBe(1);
  const writes = await Promise.all(
    [1, 2, 3, 4, 5].map((q) => service.put(customer, p.id, q)),
  );
  for (const [index, cart] of writes.entries())
    expect(cart.cartTotalMinor).toBe(123 * (index + 1));
  const cart = await service.read(customer);
  expect(cart.stores[0]!.items).toHaveLength(1);
  expect(await db.$count(cartItems, eq(cartItems.cartId, cart.id))).toBe(1);
  expect((await service.remove(other, p.id)).stores).toEqual([]);
  expect((await service.read(customer)).stores).toHaveLength(1);
  expect((await service.remove(customer, p.id)).stores).toEqual([]);
});
it('groups live prices and keeps unavailable lines visible without changing inventory', async () => {
  const customer = await account(),
    a = await product(150),
    b = await product(249);
  await service.put(customer, a.p.id, 2);
  const cart = await service.put(customer, b.p.id, 3);
  expect(cart.stores).toHaveLength(2);
  expect(cart.cartTotalMinor).toBe(1047);
  const inventory = mod.get(InventoryService);
  expect(await inventory.read(a.store.organizationId, a.p.id)).toMatchObject({
    onHand: 10,
    reserved: 0,
    version: 1,
  });
  expect(
    await db.$count(
      inventoryMovements,
      eq(inventoryMovements.productId, b.p.id),
    ),
  ).toBe(1);
  await expect(service.put(customer, a.p.id, 11)).rejects.toMatchObject({
    status: 409,
  });
  await mod
    .get(CatalogService)
    .change(a.store.organizationId, a.p.id, { priceMinor: 180 });
  expect((await service.read(customer)).cartTotalMinor).toBe(1107);
  await inventory.adjust(a.store.organizationId, a.p.id, a.owner, {
    type: 'decrease',
    quantity: 9,
    operationId: randomUUID(),
  });
  let view = await service.read(customer);
  expect(view.stores[0]!.items[0]).toMatchObject({
    availability: 'insufficient_stock',
    quantity: 2,
    lineTotalMinor: 0,
  });
  expect(view.cartTotalMinor).toBe(747);
  await mod
    .get(CatalogService)
    .change(a.store.organizationId, a.p.id, 'archive');
  await mod.get(StoresService).suspend(b.store.id);
  const newcomer = await account();
  await expect(service.put(newcomer, a.p.id, 1)).rejects.toMatchObject({
    status: 404,
  });
  view = await service.read(customer);
  expect(view.cartTotalMinor).toBe(0);
  expect(
    view.stores.flatMap((group) =>
      group.items.map((line) => line.availability),
    ),
  ).toEqual(['product_unavailable', 'store_unavailable']);
  await expect(service.put(customer, b.p.id, 1)).rejects.toMatchObject({
    status: 409,
  });
  expect((await service.remove(customer)).stores).toEqual([]);
  expect(await inventory.read(b.store.organizationId, b.p.id)).toMatchObject({
    onHand: 10,
    reserved: 0,
    version: 1,
  });
});
it('keeps one remaining slot under concurrent additions and enforces bounds in PostgreSQL', async () => {
  const customer = await account(),
    { p, store } = await product(1);
  const more = Array.from({ length: 100 }, () => {
    const id = randomUUID();
    return { ...p, id, sku: id, slug: id };
  });
  await db.insert(products).values(more);
  await db.insert(inventoryItems).values(
    more.map((item) => ({
      productId: item.id,
      storeId: store.id,
      organizationId: store.organizationId,
      onHand: 2,
    })),
  );
  const cart = await service.read(customer),
    prefilled = [p, ...more.slice(0, 98)];
  await db.insert(cartItems).values(
    prefilled.map((item, i) => ({
      cartId: cart.id,
      productId: item.id,
      id: randomUUID(),
      slot: i + 1,
      quantity: 1,
    })),
  );
  const contenders = more.slice(98);
  const attempts = await Promise.allSettled(
    contenders.map((item) => service.put(customer, item.id, 1)),
  );
  expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(await db.$count(cartItems, eq(cartItems.cartId, cart.id))).toBe(100);
  const absent =
    contenders[attempts.findIndex((r) => r.status === 'rejected')]!;
  await expect(
    db.insert(cartItems).values({
      id: randomUUID(),
      cartId: cart.id,
      productId: absent.id,
      slot: 101,
      quantity: 1,
    }),
  ).rejects.toThrow();
  await expect(
    db
      .update(cartItems)
      .set({ quantity: 100 })
      .where(eq(cartItems.cartId, cart.id)),
  ).rejects.toThrow();
  await service.remove(customer, p.id);
  expect(
    (await service.put(customer, absent.id, 1)).stores[0]!.items,
  ).toHaveLength(100);
});
