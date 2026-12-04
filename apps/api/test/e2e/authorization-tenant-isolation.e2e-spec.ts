import { Controller, Get, Post, Req } from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { TestingModule } from '@nestjs/testing';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AuthenticatedRequest } from '../../src/infrastructure/authorization/authorization.types.js';
import { Authorize } from '../../src/infrastructure/authorization/authorize.decorator.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import {
  member,
  user,
} from '../../src/infrastructure/database/schema/auth.schema.js';
import {
  TRUSTED_ORIGIN,
  readActiveOrganization,
  seedMembership,
  seedOrganization,
  setActiveOrganization,
  setGlobalRole,
  signIn,
  signUp,
  type SignedInUser,
} from '../support/auth-fixtures.js';
import { createTestApp } from '../support/create-test-app.js';

@Controller('test-tenant/:organizationId')
class TenantController {
  @Get('privileged')
  @Authorize({
    scope: 'organization',
    permissions: { organization: ['update'] },
  })
  privileged(@Req() request: AuthenticatedRequest) {
    return request.authorization;
  }

  @Post('privileged')
  @Authorize({
    scope: 'organization',
    permissions: { organization: ['update'] },
  })
  privilegedPost(@Req() request: AuthenticatedRequest) {
    return request.authorization;
  }

  @Get('read')
  @Authorize({ scope: 'organization', permissions: { member: ['read'] } })
  read(@Req() request: AuthenticatedRequest) {
    return request.authorization;
  }
}

@Controller('test-platform')
class PlatformController {
  @Get('users')
  @Authorize({ scope: 'platform', permissions: { user: ['list'] } })
  listUsers(@Req() request: AuthenticatedRequest) {
    return request.authorization;
  }
}

@Controller('test-misconfigured')
class MisconfiguredController {
  @Get()
  @Authorize({ scope: 'organization', permissions: { member: ['read'] } })
  handler() {
    return { status: 'ok' };
  }
}

@Controller('test-public')
class PublicController {
  @Get()
  @AllowAnonymous()
  @Authorize({ scope: 'platform', permissions: { user: ['delete'] } })
  handler(@Req() request: AuthenticatedRequest) {
    return { authorization: request.authorization ?? null };
  }
}

const ORG_A = 'tenant-org-a';
const ORG_B = 'tenant-org-b';
const ORG_C = 'tenant-org-c';

const userACredentials = {
  name: 'Tenant User A',
  email: 'tenant-user-a@example.com',
  password: 'Password123!',
};

const userBCredentials = {
  name: 'Tenant User B',
  email: 'tenant-user-b@example.com',
  password: 'Password123!',
};

describe('Authorization Tenant Isolation (E2E)', () => {
  let app: NestExpressApplication;
  let moduleRef: TestingModule;
  let closeApp: () => Promise<void>;
  let db: Database;

  let userA: SignedInUser;
  let userB: SignedInUser;

  beforeAll(async () => {
    const context = await createTestApp({
      options: { disableLogger: true },
      extraControllers: [
        TenantController,
        PlatformController,
        MisconfiguredController,
        PublicController,
      ],
    });

    app = context.app;
    moduleRef = context.moduleRef;
    closeApp = context.close;
    db = moduleRef.get<Database>(getDrizzleToken());

    userA = await signUp(app, userACredentials);
    userB = await signUp(app, userBCredentials);

    await seedOrganization(db, {
      id: ORG_A,
      name: 'Organization A',
      slug: 'tenant-organization-a',
    });
    await seedOrganization(db, {
      id: ORG_B,
      name: 'Organization B',
      slug: 'tenant-organization-b',
    });
    await seedOrganization(db, {
      id: ORG_C,
      name: 'Organization C',
      slug: 'tenant-organization-c',
    });

    await seedMembership(db, {
      id: 'tenant-member-a-owner',
      userId: userA.userId,
      organizationId: ORG_A,
      role: 'owner',
    });
    await seedMembership(db, {
      id: 'tenant-member-a-member',
      userId: userA.userId,
      organizationId: ORG_B,
      role: 'member',
    });
    await seedMembership(db, {
      id: 'tenant-member-b-owner-b',
      userId: userB.userId,
      organizationId: ORG_B,
      role: 'owner',
    });
    await seedMembership(db, {
      id: 'tenant-member-b-owner-c',
      userId: userB.userId,
      organizationId: ORG_C,
      role: 'owner',
    });
  });

  afterAll(async () => {
    if (closeApp) {
      await closeApp();
    }
  });

  describe('tenant isolation across organizations', () => {
    it('allows privileged operation in owned organization', async () => {
      const response = await request(app.getHttpServer())
        .get(`/api/v1/test-tenant/${ORG_A}/privileged`)
        .set('Cookie', userA.cookies)
        .expect(200);

      expect(response.body).toEqual({
        scope: 'organization',
        userId: userA.userId,
        organizationId: ORG_A,
        membership: { id: 'tenant-member-a-owner', role: 'owner' },
      });
    });

    it('denies privileged operation when user is only a member or non-member identically', async () => {
      const insufficientRole = await request(app.getHttpServer())
        .get(`/api/v1/test-tenant/${ORG_B}/privileged`)
        .set('Cookie', userA.cookies)
        .expect(403);

      const noMembership = await request(app.getHttpServer())
        .get(`/api/v1/test-tenant/${ORG_C}/privileged`)
        .set('Cookie', userA.cookies)
        .expect(403);

      expect(insufficientRole.body).toMatchObject({
        status: 403,
        title: 'Organization Forbidden',
        code: 'ORGANIZATION_FORBIDDEN',
      });
      expect(insufficientRole.body.code).toBe(noMembership.body.code);
      expect(insufficientRole.body.detail).toBe(noMembership.body.detail);
    });

    it('allows member read in their organization and denies non-members', async () => {
      const allowed = await request(app.getHttpServer())
        .get(`/api/v1/test-tenant/${ORG_B}/read`)
        .set('Cookie', userA.cookies)
        .expect(200);

      expect(allowed.body).toEqual({
        scope: 'organization',
        userId: userA.userId,
        organizationId: ORG_B,
        membership: { id: 'tenant-member-a-member', role: 'member' },
      });

      await request(app.getHttpServer())
        .get(`/api/v1/test-tenant/${ORG_C}/read`)
        .set('Cookie', userA.cookies)
        .expect(403);
    });
  });

  describe('other callers and unauthenticated requests', () => {
    it('denies another tenant owner and rejects missing/invalid cookies', async () => {
      await request(app.getHttpServer())
        .get(`/api/v1/test-tenant/${ORG_A}/read`)
        .set('Cookie', userB.cookies)
        .expect(403);

      await request(app.getHttpServer())
        .get(`/api/v1/test-tenant/${ORG_A}/read`)
        .expect(401);

      await request(app.getHttpServer())
        .get(`/api/v1/test-tenant/${ORG_A}/read`)
        .set('Cookie', ['__Host-test_session_token=not-a-real-token'])
        .expect(401);
    });
  });

  describe('organizationId parameter validation', () => {
    it('rejects whitespace or padded organizationId with 400 and missing param with 500', async () => {
      const blank = await request(app.getHttpServer())
        .get('/api/v1/test-tenant/%20/read')
        .set('Cookie', userA.cookies)
        .expect(400);

      expect(blank.body).toMatchObject({
        status: 400,
        code: 'ORGANIZATION_SCOPE_INVALID',
      });

      await request(app.getHttpServer())
        .get(`/api/v1/test-tenant/%20${ORG_A}/read`)
        .set('Cookie', userA.cookies)
        .expect(400);

      const misconfigured = await request(app.getHttpServer())
        .get('/api/v1/test-misconfigured')
        .set('Cookie', userA.cookies)
        .expect(500);

      expect(misconfigured.body).toMatchObject({
        status: 500,
        code: 'INTERNAL_SERVER_ERROR',
      });
    });
  });

  describe('@AllowAnonymous next to @Authorize', () => {
    it('fails closed when both decorators are present on a route', async () => {
      const response = await request(app.getHttpServer())
        .get('/api/v1/test-public')
        .expect(500);

      expect(response.body).toMatchObject({
        status: 500,
        code: 'INTERNAL_SERVER_ERROR',
        detail: 'Internal server error',
      });
      expect(JSON.stringify(response.body)).not.toContain(
        'conflicting_access_policy',
      );
    });
  });

  describe('activeOrganizationId isolation', () => {
    beforeAll(async () => {
      await setActiveOrganization(db, userA.userId, ORG_A);
    });

    afterAll(async () => {
      await setActiveOrganization(db, userA.userId, null);
    });

    it('authorizes against the route organization, not session activeOrganizationId', async () => {
      await expect(readActiveOrganization(db, userA.userId)).resolves.toBe(
        ORG_A,
      );

      const response = await request(app.getHttpServer())
        .get(`/api/v1/test-tenant/${ORG_B}/read`)
        .set('Cookie', userA.cookies)
        .expect(200);

      expect(response.body.organizationId).toBe(ORG_B);
      expect(response.body.membership.role).toBe('member');

      await request(app.getHttpServer())
        .get(`/api/v1/test-tenant/${ORG_B}/privileged`)
        .set('Cookie', userA.cookies)
        .expect(403);
    });
  });

  describe('platform roles and privilege escalation prevention', () => {
    it('denies the default user role on platform routes', async () => {
      const response = await request(app.getHttpServer())
        .get('/api/v1/test-platform/users')
        .set('Cookie', userB.cookies)
        .expect(403);

      expect(response.body).toMatchObject({
        status: 403,
        code: 'GLOBAL_FORBIDDEN',
      });
    });

    describe('when the user is global super_admin', () => {
      let cookies: string[];

      beforeAll(async () => {
        await setGlobalRole(db, userA.userId, 'super_admin');
        cookies = await signIn(app, userACredentials);
      });

      it('allows platform operations and Better Auth admin endpoints without granting tenant access', async () => {
        const listUsers = await request(app.getHttpServer())
          .get('/api/auth/admin/list-users')
          .set('Cookie', cookies)
          .expect(200);
        expect(listUsers.body.users.length).toBeGreaterThan(0);

        const platform = await request(app.getHttpServer())
          .get('/api/v1/test-platform/users')
          .set('Cookie', cookies)
          .expect(200);
        expect(platform.body).toEqual({ scope: 'platform' });

        await request(app.getHttpServer())
          .get(`/api/v1/test-tenant/${ORG_C}/read`)
          .set('Cookie', cookies)
          .expect(403);

        await request(app.getHttpServer())
          .get(`/api/v1/test-tenant/${ORG_B}/privileged`)
          .set('Cookie', cookies)
          .expect(403);
      });
    });

    describe('when the user holds an unknown platform role', () => {
      let cookies: string[];

      beforeAll(async () => {
        await setGlobalRole(db, userA.userId, 'ghost');
        cookies = await signIn(app, userACredentials);
      });

      it('fails closed without disclosing internal reason while keeping tenant membership intact', async () => {
        const response = await request(app.getHttpServer())
          .get('/api/v1/test-platform/users')
          .set('Cookie', cookies)
          .expect(500);

        expect(response.body).toMatchObject({
          status: 500,
          code: 'INTERNAL_SERVER_ERROR',
          detail: 'Internal server error',
        });
        expect(JSON.stringify(response.body)).not.toContain('unknown_role');
        expect(JSON.stringify(response.body)).not.toContain('ghost');

        const tenant = await request(app.getHttpServer())
          .get(`/api/v1/test-tenant/${ORG_A}/privileged`)
          .set('Cookie', cookies)
          .expect(200);
        expect(tenant.body.membership.role).toBe('owner');
      });
    });
  });

  describe('Better Auth native endpoints & body scope isolation', () => {
    const SEC_ORG = 'sec-org-primary';
    const SEC_ORG_OTHER = 'sec-org-other';

    const platformAdminCredentials = {
      name: 'Sec Platform Admin',
      email: 'sec-platform-admin@example.com',
      password: 'Password123!',
    };
    const orgOwnerCredentials = {
      name: 'Sec Org Owner',
      email: 'sec-org-owner@example.com',
      password: 'Password123!',
    };
    const orgAdminCredentials = {
      name: 'Sec Org Admin',
      email: 'sec-org-admin@example.com',
      password: 'Password123!',
    };
    const orgMemberCredentials = {
      name: 'Sec Org Member',
      email: 'sec-org-member@example.com',
      password: 'Password123!',
    };
    const removedMemberCredentials = {
      name: 'Sec Removed Member',
      email: 'sec-removed-member@example.com',
      password: 'Password123!',
    };
    const otherOwnerCredentials = {
      name: 'Sec Other Owner',
      email: 'sec-other-owner@example.com',
      password: 'Password123!',
    };

    let platformAdmin: SignedInUser;
    let orgOwner: SignedInUser;
    let orgAdmin: SignedInUser;
    let orgMember: SignedInUser;
    let removedMember: SignedInUser;
    let otherOwner: SignedInUser;

    beforeAll(async () => {
      platformAdmin = await signUp(app, platformAdminCredentials);
      await setGlobalRole(db, platformAdmin.userId, 'admin');
      platformAdmin = {
        ...platformAdmin,
        cookies: await signIn(app, platformAdminCredentials),
      };

      orgOwner = await signUp(app, orgOwnerCredentials);
      orgAdmin = await signUp(app, orgAdminCredentials);
      orgMember = await signUp(app, orgMemberCredentials);
      removedMember = await signUp(app, removedMemberCredentials);
      otherOwner = await signUp(app, otherOwnerCredentials);

      await seedOrganization(db, {
        id: SEC_ORG,
        name: 'Security Primary Org',
        slug: 'security-primary-org',
      });
      await seedOrganization(db, {
        id: SEC_ORG_OTHER,
        name: 'Security Other Org',
        slug: 'security-other-org',
      });

      await seedMembership(db, {
        id: 'sec-member-owner',
        userId: orgOwner.userId,
        organizationId: SEC_ORG,
        role: 'owner',
      });
      await seedMembership(db, {
        id: 'sec-member-admin',
        userId: orgAdmin.userId,
        organizationId: SEC_ORG,
        role: 'admin',
      });
      await seedMembership(db, {
        id: 'sec-member-member',
        userId: orgMember.userId,
        organizationId: SEC_ORG,
        role: 'member',
      });
      await seedMembership(db, {
        id: 'sec-member-removed',
        userId: removedMember.userId,
        organizationId: SEC_ORG,
        role: 'member',
      });
      await seedMembership(db, {
        id: 'sec-member-other-owner',
        userId: otherOwner.userId,
        organizationId: SEC_ORG_OTHER,
        role: 'owner',
      });
      await seedMembership(db, {
        id: 'sec-member-owner-member-other',
        userId: orgOwner.userId,
        organizationId: SEC_ORG_OTHER,
        role: 'member',
      });
    });

    it('rejects customer attempting to create an organization with 403', async () => {
      await request(app.getHttpServer())
        .post('/api/auth/organization/create')
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', orgMember.cookies)
        .send({ name: 'Unauthorized Org', slug: 'unauthorized-org-check' })
        .expect(403);
    });

    it('rejects platform admin self-promotion to super_admin with 403', async () => {
      await request(app.getHttpServer())
        .post('/api/auth/admin/set-role')
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', platformAdmin.cookies)
        .send({ userId: platformAdmin.userId, role: 'super_admin' })
        .expect(403);

      const [stored] = await db
        .select({ role: user.role })
        .from(user)
        .where(eq(user.id, platformAdmin.userId));

      expect(stored?.role).toBe('admin');
    });

    describe('super administrator protection', () => {
      let superAdmin: SignedInUser;
      let customer: SignedInUser;

      beforeAll(async () => {
        const credentials = {
          name: 'Protected Super Admin',
          email: 'sec-super-admin@example.com',
          password: 'Password123!',
        };
        superAdmin = await signUp(app, credentials);
        await setGlobalRole(db, superAdmin.userId, 'super_admin');
        superAdmin = {
          ...superAdmin,
          cookies: await signIn(app, credentials),
        };
        customer = await signUp(app, {
          name: 'Bannable Customer',
          email: 'sec-bannable-customer@example.com',
          password: 'Password123!',
        });
      });

      const adminCall = (path: string, cookies: string[], body: object) =>
        request(app.getHttpServer())
          .post(`/api/auth/admin/${path}`)
          .set('Origin', TRUSTED_ORIGIN)
          .set('Cookie', cookies)
          .send(body);

      it('rejects a platform admin acting on a super_admin with 403', async () => {
        for (const [path, body] of [
          ['ban-user', { userId: superAdmin.userId }],
          ['unban-user', { userId: superAdmin.userId }],
          ['update-user', { userId: superAdmin.userId, data: { name: 'x' } }],
          ['revoke-user-sessions', { userId: superAdmin.userId }],
        ] as const) {
          const response = await adminCall(path, platformAdmin.cookies, body);
          expect(response.status, path).toBe(403);
          expect(response.body.code, path).toBe('SUPER_ADMIN_PROTECTED');
        }

        const [stored] = await db
          .select({ banned: user.banned, name: user.name })
          .from(user)
          .where(eq(user.id, superAdmin.userId));
        expect(stored).toEqual({
          banned: false,
          name: 'Protected Super Admin',
        });
        // The super_admin's session survived the revoke attempt.
        await request(app.getHttpServer())
          .get('/api/auth/admin/list-users')
          .set('Cookie', superAdmin.cookies)
          .expect(200);
      });

      it('lets a platform admin ban and unban a regular user', async () => {
        await adminCall('ban-user', platformAdmin.cookies, {
          userId: customer.userId,
          banReason: 'Chargeback abuse',
        }).expect(200);
        const [banned] = await db
          .select({ banned: user.banned })
          .from(user)
          .where(eq(user.id, customer.userId));
        expect(banned?.banned).toBe(true);

        await adminCall('unban-user', platformAdmin.cookies, {
          userId: customer.userId,
        }).expect(200);
        const [unbanned] = await db
          .select({ banned: user.banned })
          .from(user)
          .where(eq(user.id, customer.userId));
        expect(unbanned?.banned).toBe(false);
      });

      it('lets a super_admin manage a platform admin but not change their own role', async () => {
        await adminCall('set-role', superAdmin.cookies, {
          userId: customer.userId,
          role: 'admin',
        }).expect(200);
        await adminCall('set-role', superAdmin.cookies, {
          userId: customer.userId,
          role: 'user',
        }).expect(200);

        const self = await adminCall('set-role', superAdmin.cookies, {
          userId: superAdmin.userId,
          role: 'user',
        });
        expect(self.status).toBe(403);
        expect(self.body.code).toBe('YOU_CANNOT_CHANGE_YOUR_OWN_ROLE');
        const [stored] = await db
          .select({ role: user.role })
          .from(user)
          .where(eq(user.id, superAdmin.userId));
        expect(stored?.role).toBe('super_admin');
      });
    });

    it('rejects organization admin self-promotion to owner with 403', async () => {
      await request(app.getHttpServer())
        .post('/api/auth/organization/update-member-role')
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', orgAdmin.cookies)
        .send({
          organizationId: SEC_ORG,
          memberId: 'sec-member-admin',
          role: 'owner',
        })
        .expect(403);

      const [stored] = await db
        .select({ role: member.role })
        .from(member)
        .where(eq(member.id, 'sec-member-admin'));

      expect(stored?.role).toBe('admin');
    });

    it('rejects organization member changing roles with 403', async () => {
      await request(app.getHttpServer())
        .post('/api/auth/organization/update-member-role')
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', orgMember.cookies)
        .send({
          organizationId: SEC_ORG,
          memberId: 'sec-member-member',
          role: 'admin',
        })
        .expect(403);

      const [stored] = await db
        .select({ role: member.role })
        .from(member)
        .where(eq(member.id, 'sec-member-member'));

      expect(stored?.role).toBe('member');
    });

    it('rejects old session cookie after membership removal on both Better Auth and NestJS routes', async () => {
      await request(app.getHttpServer())
        .get(
          `/api/auth/organization/get-full-organization?organizationId=${SEC_ORG}`,
        )
        .set('Cookie', removedMember.cookies)
        .expect(200);

      await request(app.getHttpServer())
        .get(`/api/v1/test-tenant/${SEC_ORG}/read`)
        .set('Cookie', removedMember.cookies)
        .expect(200);

      await db.delete(member).where(eq(member.id, 'sec-member-removed'));

      await request(app.getHttpServer())
        .get(
          `/api/auth/organization/get-full-organization?organizationId=${SEC_ORG}`,
        )
        .set('Cookie', removedMember.cookies)
        .expect(403);

      const nestResponse = await request(app.getHttpServer())
        .get(`/api/v1/test-tenant/${SEC_ORG}/read`)
        .set('Cookie', removedMember.cookies)
        .expect(403);

      expect(nestResponse.body).toMatchObject({
        status: 403,
        code: 'ORGANIZATION_FORBIDDEN',
      });
    });

    it('rejects owner of one organization from managing membership of another organization', async () => {
      const updateResponse = await request(app.getHttpServer())
        .post('/api/auth/organization/update-member-role')
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', orgOwner.cookies)
        .send({
          organizationId: SEC_ORG_OTHER,
          memberId: 'sec-member-other-owner',
          role: 'member',
        });

      expect(updateResponse.status).toBeGreaterThanOrEqual(400);
      expect(updateResponse.status).toBeLessThan(500);

      const removeResponse = await request(app.getHttpServer())
        .post('/api/auth/organization/remove-member')
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', orgOwner.cookies)
        .send({
          organizationId: SEC_ORG_OTHER,
          memberIdOrEmail: 'sec-member-other-owner',
        });

      expect(removeResponse.status).toBeGreaterThanOrEqual(400);
      expect(removeResponse.status).toBeLessThan(500);

      await request(app.getHttpServer())
        .get(
          `/api/auth/organization/get-full-organization?organizationId=${ORG_C}`,
        )
        .set('Cookie', orgOwner.cookies)
        .expect(403);

      const [stillOwner] = await db
        .select({ role: member.role })
        .from(member)
        .where(eq(member.id, 'sec-member-other-owner'));

      expect(stillOwner?.role).toBe('owner');
    });

    it('ignores body organizationId when verifying route organization scope', async () => {
      const memberOrgResponse = await request(app.getHttpServer())
        .post(`/api/v1/test-tenant/${SEC_ORG_OTHER}/privileged`)
        .set('Cookie', orgOwner.cookies)
        .send({ organizationId: SEC_ORG })
        .expect(403);

      expect(memberOrgResponse.body).toMatchObject({
        status: 403,
        code: 'ORGANIZATION_FORBIDDEN',
      });

      const nonMemberOrgResponse = await request(app.getHttpServer())
        .post(`/api/v1/test-tenant/${ORG_C}/privileged`)
        .set('Cookie', orgOwner.cookies)
        .send({ organizationId: SEC_ORG })
        .expect(403);

      expect(nonMemberOrgResponse.body).toMatchObject({
        status: 403,
        code: 'ORGANIZATION_FORBIDDEN',
      });
    });
  });
});
