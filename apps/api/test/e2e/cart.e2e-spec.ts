import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import request from 'supertest';
import { afterAll, beforeAll, it, expect } from 'vitest';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import { createTestApp } from '../support/create-test-app.js';
import { signUp, TRUSTED_ORIGIN } from '../support/auth-fixtures.js';
import { seedStore } from '../support/store-fixture.js';
import { seedProduct } from '../support/product-fixture.js';
let context: Awaited<ReturnType<typeof createTestApp>>;
beforeAll(async () => {
  context = await createTestApp({ options: { disableLogger: true } });
});
afterAll(async () => {
  await context?.close();
});
it('reads and mutates only the authenticated customer cart using server-side prices', async () => {
  const { app } = context,
    db = app.get<Database>(getDrizzleToken()),
    http = request(app.getHttpServer());
  const signup = (name: string) =>
    signUp(app, {
      name,
      email: name + '@cart-e2e.test',
      password: 'Password123!',
    });
  const a = await signup('owner'),
    b = await signup('customer');
  const store = await seedStore(db, a.userId, 'active'),
    product = await seedProduct(db, store, 285);
  await app
    .get(InventoryService)
    .adjust(store.organizationId, product.id, a.userId, {
      type: 'increase',
      quantity: 5,
      operationId: randomUUID(),
    });
  const base = '/api/v1/cart',
    path = base + '/items/' + product.id;
  const put = (body: Record<string, unknown>) =>
    http
      .put(path)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', b.cookies)
      .send(body);
  await http.get(base).expect(401);
  await http
    .put(path)
    .set('Origin', TRUSTED_ORIGIN)
    .send({ quantity: 1 })
    .expect(401);
  await put({ quantity: 1, unitPriceMinor: 1 }).expect(400);
  await put({ quantity: 100 }).expect(400);
  const added = await put({ quantity: 2 }).expect(200);
  expect(added.body.cartTotalMinor).toBe(570);
  expect((await put({ quantity: 2 }).expect(200)).body).toEqual(added.body);
  await put({ quantity: 6 }).expect(409);
  const other = await http
    .delete(path)
    .set('Origin', TRUSTED_ORIGIN)
    .set('Cookie', a.cookies)
    .expect(200);
  expect(other.body.stores).toEqual([]);
  expect(
    (await http.get(base).set('Cookie', b.cookies).expect(200)).body,
  ).toEqual(added.body);
  await http
    .delete(path)
    .set('Origin', TRUSTED_ORIGIN)
    .set('Cookie', b.cookies)
    .expect(200);
  await put({ quantity: 1 }).expect(200);
  const cleared = await http
    .delete(base + '/items')
    .set('Origin', TRUSTED_ORIGIN)
    .set('Cookie', b.cookies)
    .expect(200);
  expect(cleared.body).toMatchObject({
    id: added.body.id,
    stores: [],
    cartTotalMinor: 0,
  });
});
