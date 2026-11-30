import { Controller, Get, Req } from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { TestingModule } from '@nestjs/testing';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AuthenticatedRequest } from '../../src/infrastructure/authorization/authorization.types.js';
import { Authorize } from '../../src/infrastructure/authorization/authorize.decorator.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import {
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
    it('serves the route anonymously without authorization context', async () => {
      const response = await request(app.getHttpServer())
        .get('/api/v1/test-public')
        .expect(200);

      expect(response.body).toEqual({ authorization: null });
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
});
