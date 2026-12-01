import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { beforeAll, afterAll, it, expect } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import { StoresService } from '../../src/modules/stores/stores.service.js';
import { seedStore } from '../support/store-fixture.js';
let mod: TestingModule;
let service: StoresService;
let db: Database;
beforeAll(async () => {
  mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  db = mod.get(getDrizzleToken());
  service = mod.get(StoresService);
});
afterAll(async () => {
  await mod?.close();
});
async function fixture() {
  const id = randomUUID();
  await db
    .insert(user)
    .values({ id, name: 'Store owner', email: id + '@stores.test' });
  return seedStore(db, id);
}
it('allows one concurrent publication and preserves concurrent profile changes', async () => {
  const store = await fixture();
  const changes = await Promise.allSettled([
    service.publish(store.organizationId, store.ownerUserId),
    service.publish(store.organizationId, store.ownerUserId),
    service.update(store.organizationId, { name: 'Updated Store' }),
  ]);
  expect(changes.filter((c) => c.status === 'fulfilled')).toHaveLength(2);
  expect(await service.publicStore(store.slug)).toMatchObject({
    id: store.id,
    name: 'Updated Store',
  });
  await service.suspend(store.id);
  await expect(service.publicStore(store.slug)).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    service.publish(store.organizationId, store.ownerUserId),
  ).rejects.toMatchObject({ status: 409 });
  await service.reactivate(store.id);
  expect((await service.inspect(store.id)).status).toBe('active');
});
it('paginates active stores and scopes publishing to the actual owner', async () => {
  const first = await fixture(),
    second = await fixture();
  await expect(
    service.publish(first.organizationId, second.ownerUserId),
  ).rejects.toMatchObject({ status: 404 });
  await service.publish(first.organizationId, first.ownerUserId);
  await service.publish(second.organizationId, second.ownerUserId);
  const paged: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await service.publicList({ limit: 1, cursor });
    paged.push(...page.items.map((x) => x.id));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(paged).toContain(first.id);
  expect(paged).toContain(second.id);
  expect(new Set(paged).size).toBe(paged.length);
});
