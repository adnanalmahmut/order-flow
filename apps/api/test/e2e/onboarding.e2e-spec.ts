import { getDrizzleToken } from '@nestjs/drizzle';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { stores } from '../../src/modules/stores/stores.tables.js';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from '../support/create-test-app.js';
import {
  setGlobalRole,
  signIn,
  signUp,
  TRUSTED_ORIGIN,
} from '../support/auth-fixtures.js';

describe('merchant application HTTP contract', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  beforeAll(async () => {
    ctx = await createTestApp({ options: { disableLogger: true } });
  });
  afterAll(async () => {
    await ctx?.close();
  });
  it('isolates applications and provisions a membership usable through Better Auth', async () => {
    const { app } = ctx;
    const http = request(app.getHttpServer());
    const db = app.get<Database>(getDrizzleToken());
    const signup = (name: string) => ({
      name,
      email: name + '@onboarding.test',
      password: 'Password123!',
    });
    const owner = await signUp(app, signup('merchant'));
    const other = await signUp(app, signup('customer'));
    const admin = await signUp(app, signup('reviewer'));
    await setGlobalRole(db, admin.userId, 'admin');
    const reviewer = await signIn(app, signup('reviewer'));
    const base = '/api/v1/merchant-applications';
    const review = '/api/v1/admin/merchant-applications';
    const body = {
      proposedStoreName: 'Local Market',
      businessDescription: 'Local fruit and vegetables',
      contactPhone: '+12025550100',
      countryCode: 'US',
    };
    await http.get(base + '/me').expect(401);
    await http
      .post(base)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookies)
      .send({ ...body, applicantUserId: other.userId })
      .expect(400);
    const submitted = await http
      .post(base)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookies)
      .send(body)
      .expect(201);
    const id = submitted.body.id as string;
    await http
      .get(base + '/me')
      .set('Cookie', other.cookies)
      .expect(404);
    await http
      .get(review + '/' + id)
      .set('Cookie', owner.cookies)
      .expect(403);
    await http
      .get(review + '?limit=101')
      .set('Cookie', reviewer)
      .expect(400);
    await http
      .get(review + '?limit=1')
      .set('Cookie', reviewer)
      .expect(200);
    const approved = await http
      .post(review + '/' + id + '/approve')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', reviewer)
      .send({})
      .expect(200);
    const [store] = await db
      .select()
      .from(stores)
      .where(eq(stores.id, approved.body.approvedStoreId as string));
    const membership = await http
      .get('/api/auth/organization/get-full-organization')
      .query({ organizationId: store!.organizationId })
      .set('Cookie', owner.cookies)
      .expect(200);
    const organizationId = store!.organizationId;
    const ownerMember = (membership.body.members as { id: string }[])[0]!;
    const native = (path: string, body: Record<string, unknown>) =>
      http
        .post('/api/auth/organization/' + path)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', owner.cookies)
        .send({ organizationId, ...body });
    await native('invite-member', {
      email: 'invited@onboarding.test',
      role: 'owner',
    }).expect(403);
    await native('leave', {}).expect(400);
    const demotion = await native('update-member-role', {
      memberId: ownerMember.id,
      role: 'member',
    });
    expect([400, 403]).toContain(demotion.status);
    const removal = await native('remove-member', {
      memberIdOrEmail: ownerMember.id,
    });
    expect([400, 403]).toContain(removal.status);
    const deletion = await native('delete', {});
    expect(deletion.status).toBe(404);
    await native('invite-member', {
      email: 'invited@onboarding.test',
      role: 'member',
    }).expect(200);
    expect(membership.body.members).toEqual([
      expect.objectContaining({ role: 'owner', userId: owner.userId }),
    ]);
  });
});
