import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, it, expect, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import { InventoryRepository } from '../../src/modules/inventory/inventory.repository.js';
import {
  inventoryItems,
  inventoryMovements,
} from '../../src/modules/inventory/inventory.tables.js';
import { seedStore } from '../support/store-fixture.js';
import { seedProduct } from '../support/product-fixture.js';
let mod: TestingModule, db: Database, service: InventoryService;
beforeAll(async () => {
  mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  db = mod.get(getDrizzleToken());
  service = mod.get(InventoryService);
});
afterAll(async () => {
  await mod?.close();
});
async function fixture() {
  const actor = randomUUID();
  await db
    .insert(user)
    .values({ id: actor, name: 'Owner', email: actor + '@stock.test' });
  const store = await seedStore(db, actor);
  const product = await seedProduct(db, store);
  const adjust = (
    type: 'increase' | 'decrease',
    quantity: number,
    operationId: string = randomUUID(),
  ) =>
    service.adjust(store.organizationId, product.id, actor, {
      type,
      quantity,
      operationId,
    });
  return { store, product, actor, adjust };
}
it('serializes initialization, relative updates and movement versions', async () => {
  const { store, product, adjust } = await fixture();
  expect(await service.read(store.organizationId, product.id)).toMatchObject({
    onHand: 0,
    available: 0,
    version: 0,
    updatedAt: null,
  });
  expect(
    (await service.list(store.organizationId, { limit: 20 })).items,
  ).toHaveLength(1);
  await Promise.all(Array.from({ length: 6 }, () => adjust('increase', 1)));
  const decreases = await Promise.allSettled(
    Array.from({ length: 9 }, () => adjust('decrease', 1)),
  );
  expect(decreases.filter((r) => r.status === 'fulfilled')).toHaveLength(6);
  expect(await service.read(store.organizationId, product.id)).toMatchObject({
    onHand: 0,
    reserved: 0,
    version: 12,
  });
  const { items } = await service.history(store.organizationId, product.id, {
    limit: 20,
  });
  expect(items.map((m) => m.version)).toEqual(
    Array.from({ length: 12 }, (_, i) => 12 - i),
  );
  expect(items[0]!.afterQuantity).toBe(0);
  const first = items.at(-1)!;
  await expect(
    db
      .update(inventoryMovements)
      .set({ reason: 'changed' })
      .where(eq(inventoryMovements.id, first.id)),
  ).rejects.toThrow();
  await expect(
    db.delete(inventoryMovements).where(eq(inventoryMovements.id, first.id)),
  ).rejects.toThrow();
});
it('returns one original result on concurrent retries and rejects reused operation IDs', async () => {
  const { store, product, actor, adjust } = await fixture();
  const op = randomUUID();
  const results = await Promise.all(
    Array.from({ length: 5 }, () => adjust('increase', 7, op)),
  );
  expect(new Set(results.map((m) => m.id)).size).toBe(1);
  await expect(adjust('increase', 3, op)).rejects.toMatchObject({
    status: 409,
  });
  const other = await seedProduct(db, store);
  await expect(
    service.adjust(store.organizationId, other.id, actor, {
      type: 'increase',
      quantity: 7,
      operationId: op,
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    await db.$count(
      inventoryMovements,
      eq(inventoryMovements.productId, product.id),
    ),
  ).toBe(1);
  expect((await service.read(store.organizationId, product.id)).onHand).toBe(7);
});
it('protects reserved stock, tenant scope and rolls back on movement failure', async () => {
  const { store, product, adjust } = await fixture();
  await adjust('increase', 5);
  await db
    .update(inventoryItems)
    .set({ reserved: 3 })
    .where(eq(inventoryItems.productId, product.id));
  await expect(adjust('decrease', 3)).rejects.toMatchObject({ status: 409 });
  await expect(
    db
      .update(inventoryItems)
      .set({ reserved: 6 })
      .where(eq(inventoryItems.productId, product.id)),
  ).rejects.toThrow();
  await expect(service.read('other-org', product.id)).rejects.toMatchObject({
    status: 404,
  });
  const fault = vi
    .spyOn(mod.get(InventoryRepository), 'insertMovement')
    .mockRejectedValueOnce(new Error('Injected write failure'));
  try {
    await expect(adjust('increase', 4)).rejects.toThrow();
  } finally {
    fault.mockRestore();
  }
  expect(await service.read(store.organizationId, product.id)).toMatchObject({
    onHand: 5,
    available: 2,
    version: 1,
  });
  expect(
    await db.$count(
      inventoryMovements,
      eq(inventoryMovements.productId, product.id),
    ),
  ).toBe(1);
});
