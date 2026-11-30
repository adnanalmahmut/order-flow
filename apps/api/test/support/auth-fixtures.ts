import { InMemoryMailTransport, MailTransport } from '@nestjs/mail';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { eq } from 'drizzle-orm';
import request from 'supertest';

import type { Database } from '../../src/infrastructure/database/database.types.js';
import {
  member,
  organization,
  session,
  user,
} from '../../src/infrastructure/database/schema/auth.schema.js';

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

export async function seedOrganization(
  db: Database,
  input: { id: string; name: string; slug: string },
): Promise<string> {
  await db.insert(organization).values({
    id: input.id,
    name: input.name,
    slug: input.slug,
    createdAt: new Date(),
  });

  return input.id;
}

export async function seedMembership(
  db: Database,
  input: {
    id: string;
    userId: string;
    organizationId: string;
    role: string;
  },
): Promise<string> {
  await db.insert(member).values({
    id: input.id,
    userId: input.userId,
    organizationId: input.organizationId,
    role: input.role,
    createdAt: new Date(),
  });

  return input.id;
}

export async function setGlobalRole(
  db: Database,
  userId: string,
  role: string,
): Promise<void> {
  await db.update(user).set({ role }).where(eq(user.id, userId));
}

export async function setActiveOrganization(
  db: Database,
  userId: string,
  organizationId: string | null,
): Promise<void> {
  await db
    .update(session)
    .set({ activeOrganizationId: organizationId })
    .where(eq(session.userId, userId));
}

export async function readActiveOrganization(
  db: Database,
  userId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ activeOrganizationId: session.activeOrganizationId })
    .from(session)
    .where(eq(session.userId, userId))
    .limit(1);

  return row?.activeOrganizationId ?? null;
}
