import { getDrizzleToken } from '@nestjs/drizzle';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { stores } from '../../src/modules/stores/stores.tables.js';
import {
  account,
  user,
  member,
  organization,
  session,
} from '../../src/infrastructure/database/schema/auth.schema.js';
import { seedMembership } from '../support/auth-fixtures.js';
import { randomUUID } from 'node:crypto';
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
    expect(approved.body).toMatchObject({
      approvedStoreId: store!.id,
      organizationId: store!.organizationId,
      status: 'approved',
      store: {
        id: store!.id,
        currency: 'USD',
        status: 'draft',
        slug: store!.slug,
        name: body.proposedStoreName,
        description: body.businessDescription,
      },
    });
    const retry = await http
      .post(review + '/' + id + '/approve')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', reviewer)
      .send({})
      .expect(200);
    expect(retry.body).toEqual(approved.body);
    const ownHistory = await http
      .get(base + '/me/history?limit=1')
      .set('Cookie', owner.cookies)
      .expect(200);
    expect(ownHistory.body.items.map((row: { id: string }) => row.id)).toEqual([
      id,
    ]);
    const otherHistory = await http
      .get(base + '/me/history')
      .set('Cookie', other.cookies)
      .expect(200);
    expect(otherHistory.body).toEqual({ items: [], nextCursor: null });
    await http.get(base + '/me/history').expect(401);
    await http
      .get(review + '?status=invalid')
      .set('Cookie', reviewer)
      .expect(400);
    const queue = await http
      .get(review + '?status=pending')
      .set('Cookie', reviewer)
      .expect(200);
    expect(
      queue.body.items.every(
        (row: { status: string }) => row.status === 'pending',
      ),
    ).toBe(true);
    const membership = await http
      .get('/api/auth/organization/get-full-organization')
      .query({ organizationId: store!.organizationId })
      .set('Cookie', owner.cookies)
      .expect(200);
    const organizationId = store!.organizationId;
    const ownerMember = (membership.body.members as { id: string }[])[0]!;
    const memberId = await seedMembership(db, {
      id: randomUUID(),
      organizationId,
      userId: other.userId,
      role: 'member',
    });
    for (const role of ['user', 'super_admin']) {
      await setGlobalRole(db, owner.userId, role);
      const cookies = await signIn(app, signup('merchant'));
      const native = (path: string, body: Record<string, unknown>) =>
        http
          .post('/api/auth/organization/' + path)
          .set('Origin', TRUSTED_ORIGIN)
          .set('Cookie', cookies)
          .send({ organizationId, ...body });
      for (const requestedRole of [
        'owner',
        'member,owner',
        ['member', 'owner'],
      ]) {
        const promotion = await native('update-member-role', {
          memberId,
          role: requestedRole,
        });
        expect([400, 403]).toContain(promotion.status);
        const invite = await native('invite-member', {
          email: 'invited@onboarding.test',
          role: requestedRole,
        });
        expect([400, 403]).toContain(invite.status);
      }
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
      await native('delete', {}).expect(404);
      const members = await db
        .select({ id: member.id, role: member.role })
        .from(member)
        .where(eq(member.organizationId, organizationId));
      expect(members).toEqual(
        expect.arrayContaining([
          { id: ownerMember.id, role: 'owner' },
          { id: memberId, role: 'member' },
        ]),
      );
      await native('invite-member', {
        email: role + '@invite.test',
        role: 'member',
      }).expect(200);
    }
    await setGlobalRole(db, owner.userId, 'user');
    for (const role of ['admin', 'super_admin']) {
      await setGlobalRole(db, admin.userId, role);
      const cookies = await signIn(app, signup('reviewer'));
      await http
        .post('/api/auth/organization/create')
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', cookies)
        .send({ name: 'Native store', slug: 'native-store' })
        .expect(403);
      const before = await db.$count(session, eq(session.userId, owner.userId));
      await http
        .post('/api/auth/admin/remove-user')
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', cookies)
        .send({ userId: owner.userId })
        .expect(403);
      expect(await db.$count(session, eq(session.userId, owner.userId))).toBe(
        before,
      );
      expect(await db.$count(user, eq(user.id, owner.userId))).toBe(1);
      expect(await db.$count(account, eq(account.userId, owner.userId))).toBe(
        1,
      );
      expect(
        await db.$count(organization, eq(organization.id, organizationId)),
      ).toBe(1);
      expect(
        await db.$count(stores, eq(stores.ownerUserId, owner.userId)),
      ).toBe(1);
      await http
        .get(base + '/me')
        .set('Cookie', owner.cookies)
        .expect(200);
      await http
        .get('/api/auth/organization/get-full-organization')
        .query({ organizationId })
        .set('Cookie', owner.cookies)
        .expect(200);
    }
    expect(membership.body.members).toEqual([
      expect.objectContaining({ role: 'owner', userId: owner.userId }),
    ]);
  });
});
