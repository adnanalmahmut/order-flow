import { getDrizzleToken } from '@nestjs/drizzle';
import request from 'supertest';
import { afterAll, beforeAll, it, expect } from 'vitest';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { createTestApp } from '../support/create-test-app.js';
import {
  signUp,
  signIn,
  setGlobalRole,
  TRUSTED_ORIGIN,
} from '../support/auth-fixtures.js';
import { seedStore } from '../support/store-fixture.js';

let context: Awaited<ReturnType<typeof createTestApp>>;
beforeAll(async () => {
  context = await createTestApp({ options: { disableLogger: true } });
});
afterAll(async () => {
  await context?.close();
});
it('exposes only published products, separates merchant and category administration, and validates protected fields', async () => {
  const { app } = context;
  const http = request(app.getHttpServer());
  const db = app.get<Database>(getDrizzleToken());
  const credentials = (name: string) => ({
    name,
    email: name + '@catalog-e2e.test',
    password: 'Password123!',
  });
  const owner = await signUp(app, credentials('owner')),
    other = await signUp(app, credentials('other')),
    operator = await signUp(app, credentials('operator'));
  await setGlobalRole(db, operator.userId, 'admin');
  const admin = await signIn(app, credentials('operator'));
  const store = await seedStore(db, owner.userId, 'active');
  const prefix = '/api/v1';
  const categoryAdmin = prefix + '/admin/categories';
  const add = (
    path: string,
    cookies: string[],
    body: Record<string, unknown>,
  ) =>
    http
      .post(path)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookies)
      .send(body);
  await add(categoryAdmin, owner.cookies, { name: 'Fruit' }).expect(403);
  const category = await add(categoryAdmin, admin, { name: 'Fruit' }).expect(
    201,
  );
  const merchant =
    prefix + '/organizations/' + store.organizationId + '/products';
  const input = {
    sku: 'A-1',
    name: 'Apples',
    description: 'Fresh fruit',
    priceMinor: 159,
    categoryId: category.body.id as string,
  };
  await add(merchant, other.cookies, input).expect(403);
  await add(merchant, owner.cookies, { ...input, status: 'active' }).expect(
    400,
  );
  const created = await add(merchant, owner.cookies, input).expect(201);
  const id = created.body.id as string;
  await http.get(prefix + '/products/' + id).expect(404);
  await add(merchant + '/' + id + '/publish', owner.cookies, {}).expect(200);
  const visible = await http.get(prefix + '/products/' + id).expect(200);
  expect(visible.body).toMatchObject({ id, priceMinor: 159, images: [] });
  expect(visible.body).not.toHaveProperty('organizationId');
  expect(visible.body).not.toHaveProperty('status');
  const byStore = await http
    .get(prefix + '/stores/' + store.slug + '/products')
    .query({ search: 'fruit' })
    .expect(200);
  expect(byStore.body.items).toHaveLength(1);
  await add(
    categoryAdmin + '/' + input.categoryId + '/archive',
    admin,
    {},
  ).expect(409);
  await add(merchant + '/' + id + '/archive', owner.cookies, {}).expect(200);
  await http.get(prefix + '/products/' + id).expect(404);
  await add(
    categoryAdmin + '/' + input.categoryId + '/archive',
    admin,
    {},
  ).expect(200);
});
