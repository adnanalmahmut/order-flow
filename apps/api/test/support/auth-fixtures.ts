import { InMemoryMailTransport, MailTransport } from '@nestjs/mail';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

export const TRUSTED_ORIGIN = 'http://localhost:3000';

export interface TestUser {
  name: string;
  email: string;
  password: string;
}

export interface SignedInUser {
  userId: string;
  cookies: string[];
}

export function readCookies(raw: string | string[] | undefined): string[] {
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

export async function signUp(
  app: NestExpressApplication,
  credentials: TestUser,
): Promise<SignedInUser> {
  const response = await request(app.getHttpServer())
    .post('/api/auth/sign-up/email')
    .set('Origin', TRUSTED_ORIGIN)
    .send(credentials)
    .expect(200);

  const mailbox = app.get<InMemoryMailTransport>(MailTransport);
  const verification = mailbox.find({
    to: credentials.email,
    subject: 'Verify your email address',
  });
  if (!verification) {
    throw new Error('Signup did not deliver a verification email');
  }

  const link = verification.link('/verify-email');
  await request(app.getHttpServer())
    .get(`${link.pathname}${link.search}`)
    .expect(302);

  return {
    userId: response.body.user.id as string,
    cookies: await signIn(app, credentials),
  };
}

export async function signIn(
  app: NestExpressApplication,
  credentials: Pick<TestUser, 'email' | 'password'>,
): Promise<string[]> {
  const response = await request(app.getHttpServer())
    .post('/api/auth/sign-in/email')
    .set('Origin', TRUSTED_ORIGIN)
    .send(credentials)
    .expect(200);

  return readCookies(response.headers['set-cookie']);
}
