import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import type { InMemoryMailTransport } from '@nestjs/mail';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Session, type UserSession } from '@thallesp/nestjs-better-auth';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { authConfig } from '../../src/config/index.js';
import { Authorize } from '../../src/infrastructure/authorization/authorize.decorator.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import {
  readCookies,
  setGlobalRole,
  signIn,
  signUp,
  TRUSTED_ORIGIN,
} from '../support/auth-fixtures.js';
import { createTestApp } from '../support/create-test-app.js';

function cookieMetadata(rawCookies: string | string[] | undefined) {
  return readCookies(rawCookies).map((cookie) => {
    const [nameAndValue, ...attributes] = cookie.split(';');
    return {
      name: nameAndValue!.split('=')[0],
      attributes: attributes.map((attribute) => attribute.trim().toLowerCase()),
    };
  });
}

const ProbePayloadSchema = z.strictObject({
  name: z.string(),
});

@Controller('test-protected')
class TestProtectedController {
  @Get()
  getProtected(@Session() session: UserSession) {
    return {
      status: 'ok',
      userId: session.user.id,
      userRole: session.user.role,
    };
  }

  @Post()
  @HttpCode(201)
  postProtected(@Body({ schema: ProbePayloadSchema }) body: { name: string }) {
    return { name: body.name };
  }
}

@Controller('test-platform-users')
class TestPlatformUsersController {
  @Get()
  @Authorize({ scope: 'platform', permissions: { user: ['list'] } })
  getUsers() {
    return [{ id: 1, name: 'Admin' }];
  }
}

describe('Authentication & Authorization Integration (E2E)', () => {
  let app: NestExpressApplication;
  let closeApp: () => Promise<void>;
  let mailbox: InMemoryMailTransport;
  let db: Database;

  const untrustedOrigin = 'http://untrusted-domain.com';

  const testUser = {
    name: 'E2E Test User',
    email: 'e2e-user@example.com',
    password: 'Password123!',
  };

  let sessionCookies: string[] = [];
  let userId = '';

  beforeAll(async () => {
    const testContext = await createTestApp({
      options: { disableLogger: true },
      extraControllers: [TestProtectedController, TestPlatformUsersController],
      customizeBuilder: (builder) =>
        builder.overrideProvider(authConfig.KEY).useFactory({
          factory: () => ({
            ...authConfig(),
            cookies: {
              ...authConfig().cookies,
              sessionTokenName: '__Host-web_session_token',
            },
          }),
        }),
    });
    app = testContext.app;
    mailbox = testContext.mailbox;
    db = testContext.moduleRef.get<Database>(getDrizzleToken());
    closeApp = testContext.close;
  });

  afterAll(async () => {
    if (closeApp) {
      await closeApp();
    }
  });

  describe('Anonymous Access & Global Guard Behavior', () => {
    it('allows anonymous access to /api/health/live and /api/health/ready', async () => {
      await request(app.getHttpServer()).get('/api/health/live').expect(200);
      await request(app.getHttpServer()).get('/api/health/ready').expect(200);
    });

    it('blocks anonymous access to protected controller with 401 Unauthorized', async () => {
      const response = await request(app.getHttpServer())
        .get('/api/v1/test-protected')
        .expect(401);

      expect(response.body).toMatchObject({
        status: 401,
        title: 'Unauthorized',
      });
    });
  });

  describe('Origin & CORS Security', () => {
    it('rejects mutating auth requests from untrusted origins with 403', async () => {
      await request(app.getHttpServer())
        .post('/api/auth/sign-in/email')
        .set('Origin', untrustedOrigin)
        .send({ email: testUser.email, password: testUser.password })
        .expect(403);
    });

    it('permits credentials and PATCH only for configured trusted origins', async () => {
      const response = await request(app.getHttpServer())
        .options('/api/v1/test-protected')
        .set('Origin', TRUSTED_ORIGIN)
        .set('Access-Control-Request-Method', 'PATCH')
        .expect(204);

      expect(response.headers['access-control-allow-origin']).toBe(
        TRUSTED_ORIGIN,
      );
      expect(response.headers['access-control-allow-credentials']).toBe('true');
      expect(response.headers['access-control-allow-methods']).toContain(
        'PATCH',
      );
    });
  });

  describe('Full Authentication Flow', () => {
    it('rejects assigning a privileged role during public signup', async () => {
      await request(app.getHttpServer())
        .post('/api/auth/sign-up/email')
        .set('Origin', TRUSTED_ORIGIN)
        .send({
          ...testUser,
          email: 'role-escalation@example.com',
          role: 'super_admin',
        })
        .expect(400);
    });

    it('signs up without opening a session until email is verified', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/auth/sign-up/email')
        .set('Origin', TRUSTED_ORIGIN)
        .send(testUser)
        .expect(200);

      userId = response.body.user.id as string;
      expect(response.body).toMatchObject({
        user: {
          email: testUser.email,
          name: testUser.name,
          role: 'user',
          preferredLocale: 'en',
        },
      });
      expect(readCookies(response.headers['set-cookie'])).toHaveLength(0);
    });

    it('verifies the registered address through its delivered email', async () => {
      const message = mailbox.find({
        to: testUser.email,
        subject: 'Verify your email address',
      });
      if (!message) throw new Error('Verification email missing');

      const link = message.link('/verify-email');
      await request(app.getHttpServer())
        .get(`${link.pathname}${link.search}`)
        .expect(302);
    });

    it('signs in with valid credentials and sets secure __Host- session cookie', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/auth/sign-in/email')
        .set('Origin', TRUSTED_ORIGIN)
        .send({ email: testUser.email, password: testUser.password })
        .expect(200);

      expect(response.body).toMatchObject({
        user: {
          email: testUser.email,
          role: 'user',
        },
      });

      const rawCookies = response.headers['set-cookie'];
      expect(rawCookies).toBeDefined();
      sessionCookies = readCookies(rawCookies);

      const sessionCookie = cookieMetadata(rawCookies).find(
        (cookie) => cookie.name === '__Host-web_session_token',
      );
      expect(sessionCookie).toBeDefined();
      expect(sessionCookie?.attributes).toEqual(
        expect.arrayContaining([
          'httponly',
          'secure',
          'samesite=lax',
          'path=/',
        ]),
      );
      expect(
        sessionCookie?.attributes.some((attribute) =>
          attribute.startsWith('domain='),
        ),
      ).toBe(false);
    });

    it('accesses protected endpoint with session cookie', async () => {
      const response = await request(app.getHttpServer())
        .get('/api/v1/test-protected')
        .set('Cookie', sessionCookies)
        .expect(200);

      expect(response.body).toMatchObject({
        status: 'ok',
        userRole: 'user',
      });
      expect(response.body.userId).toBeDefined();
    });

    it('denies platform user management to a normal authenticated user', async () => {
      const response = await request(app.getHttpServer())
        .get('/api/v1/test-platform-users')
        .set('Cookie', sessionCookies)
        .expect(403);

      expect(response.body).toMatchObject({
        status: 403,
        code: 'GLOBAL_FORBIDDEN',
      });
    });

    it('keeps urlencoded bodies and JSON size limits working on Nest routes', async () => {
      const formResponse = await request(app.getHttpServer())
        .post('/api/v1/test-protected')
        .set('Cookie', sessionCookies)
        .type('form')
        .send({ name: 'Form User' })
        .expect(201);
      expect(formResponse.body).toEqual({ name: 'Form User' });

      await request(app.getHttpServer())
        .post('/api/v1/test-protected')
        .set('Cookie', sessionCookies)
        .send({ name: 'x'.repeat(110_000) })
        .expect(413);
    });

    it('denies organization creation for standard users and allows only authorized platform roles', async () => {
      const denied = await request(app.getHttpServer())
        .post('/api/auth/organization/create')
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', sessionCookies)
        .send({ name: 'Unauthorized Org', slug: 'unauthorized-org' })
        .expect(403);

      expect(denied.body.code).toBe(
        'YOU_ARE_NOT_ALLOWED_TO_CREATE_A_NEW_ORGANIZATION',
      );

      await setGlobalRole(db, userId, 'admin');
      const adminCookies = await signIn(app, testUser);

      const created = await request(app.getHttpServer())
        .post('/api/auth/organization/create')
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', adminCookies)
        .send({ name: 'Auth E2E organization', slug: 'auth-e2e-organization' })
        .expect(200);

      const response = await request(app.getHttpServer())
        .get('/api/auth/organization/get-full-organization')
        .query({ organizationId: created.body.id })
        .set('Cookie', adminCookies)
        .expect(200);

      expect(response.body.members).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: 'owner',
            user: expect.objectContaining({ email: testUser.email }),
          }),
        ]),
      );

      await setGlobalRole(db, userId, 'user');
    });

    it('signs out and rejects subsequent requests with old cookie', async () => {
      await request(app.getHttpServer())
        .post('/api/auth/sign-out')
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', sessionCookies)
        .send({})
        .expect(200);

      await request(app.getHttpServer())
        .get('/api/v1/test-protected')
        .set('Cookie', sessionCookies)
        .expect(401);
    });
  });

  describe('Organization creation policy (P0)', () => {
    it('blocks self-service organization creation for regular users regardless of env flags', async () => {
      const signedIn = await signUp(app, {
        name: 'Blocked Org User',
        email: 'blocked-org-user@example.com',
        password: 'Password123!',
      });

      const response = await request(app.getHttpServer())
        .post('/api/auth/organization/create')
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', signedIn.cookies)
        .send({ name: 'Blocked Org', slug: 'blocked-org' })
        .expect(403);

      expect(response.body.code).toBe(
        'YOU_ARE_NOT_ALLOWED_TO_CREATE_A_NEW_ORGANIZATION',
      );
    });
  });
});
