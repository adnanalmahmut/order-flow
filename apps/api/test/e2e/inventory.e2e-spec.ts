import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import request from 'supertest';
import { afterAll, beforeAll, it, expect } from 'vitest';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { createTestApp } from '../support/create-test-app.js';
import {
  signUp,
  seedMembership,
  TRUSTED_ORIGIN,
} from '../support/auth-fixtures.js';
import { seedStore } from '../support/store-fixture.js';
import { seedProduct } from '../support/product-fixture.js';
let context: Awaited<ReturnType<typeof createTestApp>>;
beforeAll(async () => {
  context = await createTestApp({ options: { disableLogger: true } });
});
afterAll(async () => {
  await context?.close();
});
it('scopes stock to an organization and distinguishes read and adjustment grants', async () => {
  const { app } = context,
    db = app.get<Database>(getDrizzleToken()),
    http = request(app.getHttpServer());
  const signup = (name: string) =>
    signUp(app, {
      name,
      email: name + '@inventory-e2e.test',
      password: 'Password123!',
    });
  const owner = await signup('owner'),
    reader = await signup('reader');
  const store = await seedStore(db, owner.userId),
    product = await seedProduct(db, store);
  const otherStore = await seedStore(db, reader.userId);
  await seedMembership(db, {
    organizationId: store.organizationId,
    id: randomUUID(),
    role: 'member',
    userId: reader.userId,
  });
  const base = '/api/v1/organizations/' + store.organizationId + '/inventory',
    path = base + '/' + product.id;
  await http.get(base).expect(401);
  await http
    .get(
      '/api/v1/organizations/' +
        otherStore.organizationId +
        '/inventory/' +
        product.id,
    )
    .set('Cookie', reader.cookies)
    .expect(404);
  const initial = await http
    .get(path)
    .set('Cookie', reader.cookies)
    .expect(200);
  expect(initial.body.available).toBe(0);
  const body = { operationId: randomUUID(), quantity: 4, type: 'increase' };
  const post = (cookies: string[], values: Record<string, unknown>) =>
    http
      .post(path + '/adjustments')
      .set('Cookie', cookies)
      .set('Origin', TRUSTED_ORIGIN)
      .send(values);
  await post(reader.cookies, body).expect(403);
  await post(owner.cookies, { ...body, actorUserId: reader.userId }).expect(
    400,
  );
  const adjusted = await post(owner.cookies, body).expect(200);
  expect((await post(owner.cookies, body).expect(200)).body).toEqual(
    adjusted.body,
  );
  const conflict = await post(owner.cookies, { ...body, quantity: 1 }).expect(
    409,
  );
  expect(conflict.body.code).toBe('INVENTORY_OPERATION_CONFLICT');
  const history = await http
    .get(path + '/movements')
    .set('Cookie', reader.cookies)
    .expect(200);
  expect(history.body.items).toHaveLength(1);
  expect(history.body.items[0]).toMatchObject({
    actorUserId: owner.userId,
    version: 1,
    afterQuantity: 4,
  });
});
