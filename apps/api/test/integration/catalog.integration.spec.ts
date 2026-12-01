import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import { CatalogService } from '../../src/modules/catalog/catalog.service.js';
import { CatalogFacade } from '../../src/modules/catalog/catalog.facade.js';
import { products } from '../../src/modules/catalog/catalog.tables.js';
import { StoresService } from '../../src/modules/stores/stores.service.js';
import { seedStore } from '../support/store-fixture.js';
let mod: TestingModule, db: Database, service: CatalogService;
beforeAll(async () => {
  mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  db = mod.get(getDrizzleToken());
  service = mod.get(CatalogService);
});
afterAll(async () => {
  await mod?.close();
});
async function store() {
  const id = randomUUID();
  await db
    .insert(user)
    .values({ id, name: 'Merchant', email: id + '@catalog.test' });
  return seedStore(db, id, 'active');
}
it('enforces tenant and SKU integrity and preserves category references', async () => {
  const a = await store(),
    b = await store();
  const category = await service.createCategory(randomUUID());
  const input = {
    name: 'Red apple',
    description: 'Fresh orchard fruit',
    sku: 'APPLE',
    categoryId: category.id,
    priceMinor: 199,
    images: [{ url: 'https://example.test/apple.jpg' }],
  };
  const results = await Promise.allSettled([
    service.create(a.organizationId, input),
    service.create(a.organizationId, input),
  ]);
  expect(results.filter((v) => v.status === 'fulfilled')).toHaveLength(1);
  const [p] = await db
    .select()
    .from(products)
    .where(eq(products.storeId, a.id));
  expect(p!.status).toBe('draft');
  await expect(service.read(p!.id, b.organizationId)).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    db.insert(products).values({
      ...p!,
      id: randomUUID(),
      organizationId: b.organizationId,
      sku: 'OTHER',
      slug: 'other',
    }),
  ).rejects.toThrow();
  await expect(service.changeCategory(category.id)).rejects.toMatchObject({
    status: 409,
  });
  await expect(service.read(p!.id)).rejects.toMatchObject({ status: 404 });
  await service.change(a.organizationId, p!.id, 'publish');
  const second = await service.create(b.organizationId, input);
  await service.change(b.organizationId, second.id, 'publish');
  const scoped = await service.list({
    search: 'orchard',
    storeId: a.id,
    categoryId: category.id,
    limit: 20,
  });
  expect(scoped.items.map((row) => row.id)).toEqual([p!.id]);
  expect(scoped.items[0]?.images).toEqual([
    { url: input.images[0]!.url, alt: null },
  ]);
  const page = await service.list({ categoryId: category.id, limit: 1 });
  const next = await service.list({
    categoryId: category.id,
    limit: 1,
    cursor: page.nextCursor!,
  });
  expect(new Set([page.items[0]?.id, next.items[0]?.id])).toEqual(
    new Set([p!.id, second.id]),
  );
  await mod.get(StoresService).suspend(a.id);
  await expect(service.read(p!.id)).rejects.toMatchObject({ status: 404 });
  const sale = await mod.get(CatalogFacade).saleProducts(db, [p!.id]);
  expect(sale[0]).toMatchObject({
    saleStatus: 'store_unavailable',
  });
  await service.change(a.organizationId, p!.id, 'archive');
  await service.change(b.organizationId, second.id, 'archive');
  await service.changeCategory(category.id);
  await expect(
    service.create(a.organizationId, { ...input, sku: 'FRESH' }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    service.change(a.organizationId, p!.id, 'publish'),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    db.delete(products).where(eq(products.id, p!.id)),
  ).rejects.toThrow();
});
