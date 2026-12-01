import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import request from 'supertest';
import { afterAll, beforeAll, it, expect } from 'vitest';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { createTestApp } from '../support/create-test-app.js';
import {
  signUp,
  signIn,
  setGlobalRole,
  seedMembership,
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
it('separates public visibility, tenant profile editing, owner publishing and platform suspension', async () => {
  const { app } = context;
  const http = request(app.getHttpServer());
  const db = app.get<Database>(getDrizzleToken());
  const credentials = (name: string) => ({
    name,
    email: name + '@store-management.test',
    password: 'Password123!',
  });
  const owner = await signUp(app, credentials('owner'));
  const manager = await signUp(app, credentials('manager'));
  const operator = await signUp(app, credentials('platform'));
  await setGlobalRole(db, operator.userId, 'admin');
  const platform = await signIn(app, credentials('platform'));
  const store = await seedStore(db, owner.userId);
  await seedMembership(db, {
    id: randomUUID(),
    userId: manager.userId,
    organizationId: store.organizationId,
    role: 'admin',
  });
  const tenant = '/api/v1/organizations/' + store.organizationId + '/store',
    admin = '/api/v1/admin/stores/' + store.id,
    publicPath = '/api/v1/stores/' + store.slug;
  const act = (path: string, cookies: string[]) =>
    http
      .post(path)
      .set('Cookie', cookies)
      .set('Origin', TRUSTED_ORIGIN)
      .send({});
  await http.get(publicPath).expect(404);
  await http.get(tenant).expect(401);
  await http.get(tenant).set('Cookie', platform).expect(403);
  await http.get(admin).set('Cookie', platform).expect(200);
  await http
    .patch(tenant)
    .set('Cookie', manager.cookies)
    .set('Origin', TRUSTED_ORIGIN)
    .send({ slug: 'new' })
    .expect(400);
  await http
    .patch(tenant)
    .set('Cookie', manager.cookies)
    .set('Origin', TRUSTED_ORIGIN)
    .send({ name: 'Garden Shop' })
    .expect(200);
  await act(tenant + '/publish', manager.cookies).expect(403);
  await act(tenant + '/publish', owner.cookies).expect(200);
  const visible = await http.get(publicPath).expect(200);
  expect(Object.keys(visible.body).sort()).toEqual([
    'currency',
    'description',
    'id',
    'name',
    'slug',
  ]);
  await act(admin + '/suspend', owner.cookies).expect(403);
  await act(admin + '/suspend', platform).expect(200);
  await http.get(publicPath).expect(404);
  await act(admin + '/reactivate', platform).expect(200);
  await http.get(publicPath).expect(200);
});
