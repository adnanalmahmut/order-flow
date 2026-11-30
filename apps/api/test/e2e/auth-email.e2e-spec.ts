import { getDrizzleToken } from '@nestjs/drizzle';
import {
  InMemoryMailTransport,
  MailProviderError,
  MailTransport,
} from '@nestjs/mail';
import { createEmailVerificationToken } from 'better-auth/api';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { authConfig } from '../../src/config/index.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { verification } from '../../src/infrastructure/database/schema/auth.schema.js';
import {
  readCookies,
  signIn,
  TRUSTED_ORIGIN,
} from '../support/auth-fixtures.js';
import {
  createTestApp,
  type TestAppContext,
} from '../support/create-test-app.js';

const credentials = {
  name: 'Email flow user',
  email: 'auth-email-flow@example.com',
  password: 'Password123!',
};
const newPassword = 'Updated-password-123!';
const callbackURL = `${TRUSTED_ORIGIN}/`;

describe('Verification and password recovery email (E2E)', () => {
  let context: TestAppContext;
  let mailbox: InMemoryMailTransport;
  let cookies: string[];
  let otherCookies: string[];

  beforeAll(async () => {
    context = await createTestApp({
      options: { disableLogger: true },
    });
    mailbox = context.moduleRef.get(MailTransport) as InMemoryMailTransport;
  });

  afterAll(async () => {
    await context?.close();
  });

  it('emails a verification link on signup without opening a session', async () => {
    const response = await request(context.app.getHttpServer())
      .post('/api/auth/sign-up/email')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ ...credentials, callbackURL });

    expect(response.status).toBe(200);
    expect(response.body.user.emailVerified).toBe(false);
    expect(readCookies(response.headers['set-cookie']).length).toBe(0);
    expect(mailbox.mails.length).toBe(1);

    const link = mailbox.mails[0]!.link('/verify-email');
    expect(link.origin).toBe('http://localhost:4000');
    expect(link.pathname).toBe('/api/auth/verify-email');
  });

  it('rejects login before verification and resends verification email', async () => {
    const count = mailbox.mails.length;
    const response = await request(context.app.getHttpServer())
      .post('/api/auth/sign-in/email')
      .set('Origin', TRUSTED_ORIGIN)
      .send(credentials);

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('EMAIL_NOT_VERIFIED');
    expect(mailbox.mails.length).toBe(count + 1);
  });

  it('rejects malformed and expired verification links', async () => {
    const expired = await createEmailVerificationToken(
      authConfig().secret,
      credentials.email,
      undefined,
      -60,
    );

    for (const token of ['invalid-placeholder', expired]) {
      const response = await request(context.app.getHttpServer())
        .get('/api/auth/verify-email')
        .query({ token });
      expect(response.status).toBe(401);
    }
  });

  it('verifies email through the delivered link and permits sign-in', async () => {
    const link = mailbox.mails[0]!.link('/verify-email');
    const response = await request(context.app.getHttpServer()).get(
      `${link.pathname}${link.search}`,
    );

    expect(response.status).toBe(302);
    expect(response.headers.location).toBe(callbackURL);

    const login = await request(context.app.getHttpServer())
      .post('/api/auth/sign-in/email')
      .set('Origin', TRUSTED_ORIGIN)
      .send(credentials);

    expect(login.status).toBe(200);
    expect(login.body.user.emailVerified).toBe(true);
    cookies = readCookies(login.headers['set-cookie']);
    expect(cookies.length > 0).toBe(true);
    otherCookies = await signIn(context.app, credentials);
  });

  it('returns the same recovery response for known and unknown addresses', async () => {
    const count = mailbox.mails.length;
    const existing = await request(context.app.getHttpServer())
      .post('/api/auth/request-password-reset')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: credentials.email, redirectTo: callbackURL });
    const missing = await request(context.app.getHttpServer())
      .post('/api/auth/request-password-reset')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: 'unknown-recovery@example.com', redirectTo: callbackURL });

    expect(existing.status).toBe(200);
    expect(missing.status).toBe(existing.status);
    expect(missing.body).toEqual(existing.body);
    expect(mailbox.mails.length).toBe(count + 1);
  });

  it('resets once under concurrent requests and revokes all previous sessions', async () => {
    const link = mailbox.mails.at(-1)!.link('/reset-password/');
    const redirect = await request(context.app.getHttpServer()).get(
      `${link.pathname}${link.search}`,
    );
    expect(redirect.status).toBe(302);

    const target = new URL(redirect.headers.location as string);
    expect(target.origin).toBe(TRUSTED_ORIGIN);
    const token = target.searchParams.get('token');
    expect(typeof token).toBe('string');

    const reset = () =>
      request(context.app.getHttpServer())
        .post('/api/auth/reset-password')
        .set('Origin', TRUSTED_ORIGIN)
        .send({ token, newPassword });

    const attempts = await Promise.all([reset(), reset()]);
    expect(
      attempts.map((response) => response.status).sort((a, b) => a - b),
    ).toEqual([200, 400]);

    for (const previousCookies of [cookies, otherCookies]) {
      const session = await request(context.app.getHttpServer())
        .get('/api/auth/get-session')
        .set('Cookie', previousCookies);
      expect(session.body === null).toBe(true);
    }

    const oldLogin = await request(context.app.getHttpServer())
      .post('/api/auth/sign-in/email')
      .set('Origin', TRUSTED_ORIGIN)
      .send(credentials);
    expect(oldLogin.status).toBe(401);

    const newLogin = await request(context.app.getHttpServer())
      .post('/api/auth/sign-in/email')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: credentials.email, password: newPassword });
    expect(newLogin.status).toBe(200);
  });

  it('rejects expired recovery links', async () => {
    await request(context.app.getHttpServer())
      .post('/api/auth/request-password-reset')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: credentials.email, redirectTo: callbackURL })
      .expect(200);

    const link = mailbox.mails.at(-1)!.link('/reset-password/');
    const token = link.pathname.split('/').at(-1)!;
    const db = context.moduleRef.get<Database>(getDrizzleToken());

    await db
      .update(verification)
      .set({ expiresAt: new Date(0) })
      .where(eq(verification.identifier, `reset-password:${token}`));

    const response = await request(context.app.getHttpServer())
      .post('/api/auth/reset-password')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ token, newPassword });

    expect(response.status).toBe(400);
  });

  it('rejects invalid reset tokens and untrusted callback URLs', async () => {
    const reset = await request(context.app.getHttpServer())
      .post('/api/auth/reset-password')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ token: 'invalid-placeholder', newPassword });
    expect(reset.status).toBe(400);

    const count = mailbox.mails.length;
    const recovery = await request(context.app.getHttpServer())
      .post('/api/auth/request-password-reset')
      .set('Origin', TRUSTED_ORIGIN)
      .send({
        email: credentials.email,
        redirectTo: 'https://untrusted.example/reset',
      });
    expect(recovery.status).toBe(403);
    expect(mailbox.mails.length).toBe(count);
  });

  it('keeps recovery responses generic during delivery failure and supports retry', async () => {
    const count = mailbox.mails.length;
    mailbox.failNext(
      new MailProviderError({
        provider: 'resend',
        status: 400,
        detail: 'PRIVATE_PROVIDER_MARKER',
      }),
    );

    const existing = await request(context.app.getHttpServer())
      .post('/api/auth/request-password-reset')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: credentials.email, redirectTo: callbackURL });
    const missing = await request(context.app.getHttpServer())
      .post('/api/auth/request-password-reset')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: 'unknown-recovery@example.com', redirectTo: callbackURL });

    expect(existing.status).toBe(200);
    expect(missing.status).toBe(200);
    expect(existing.body).toEqual(missing.body);
    expect(mailbox.mails.length).toBe(count);

    await request(context.app.getHttpServer())
      .post('/api/auth/request-password-reset')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: credentials.email, redirectTo: callbackURL })
      .expect(200);

    expect(mailbox.mails.length).toBe(count + 1);
  });

  it('keeps failed signup delivery private and allows explicit verification resend retry', async () => {
    const email = 'failed-email-delivery@example.com';
    mailbox.failNext(
      new MailProviderError({
        provider: 'resend',
        status: 400,
        detail: 'PRIVATE_PROVIDER_MARKER',
      }),
    );

    const signup = await request(context.app.getHttpServer())
      .post('/api/auth/sign-up/email')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ ...credentials, email });

    expect(signup.status).toBe(200);
    expect(readCookies(signup.headers['set-cookie']).length).toBe(0);

    const count = mailbox.mails.length;
    mailbox.failNext(
      new MailProviderError({
        provider: 'resend',
        status: 400,
        detail: 'PRIVATE_PROVIDER_MARKER',
      }),
    );

    const failed = await request(context.app.getHttpServer())
      .post('/api/auth/send-verification-email')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email, callbackURL });

    expect(failed.status).toBe(500);
    expect(
      JSON.stringify(failed.body).includes('PRIVATE_PROVIDER_MARKER'),
    ).toBe(false);
    expect(mailbox.mails.length).toBe(count);

    await request(context.app.getHttpServer())
      .post('/api/auth/send-verification-email')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email, callbackURL })
      .expect(200);

    expect(mailbox.mails.length).toBe(count + 1);
  });
});
