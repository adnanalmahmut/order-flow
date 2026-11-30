import type { BetterAuthOptions } from 'better-auth';
import { getCookies } from 'better-auth/cookies';
import type { RedisClientType } from 'redis';
import { describe, expect, it, vi } from 'vitest';
import type { Database } from '../../database/database.types.js';
import { canCreateOrganization, createAuth } from '../auth.factory.js';

it('routes Better Auth diagnostics through a logger without arbitrary messages or error arguments', () => {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const auth = createAuth(
    {
      secret: 'test-only-secret-at-least-32-characters',
      baseURL: 'http://localhost:4000',
      trustedOrigins: ['http://localhost:3000'],
      rateLimitEnabled: true,
      cookies: {
        sessionTokenName: '__Host-custom_session_token',
        secure: true,
        domain: undefined,
        crossSubDomainEnabled: false,
      },
    },
    {} as Database,
    {} as RedisClientType,
    logger,
    { sendVerificationEmail: vi.fn(), sendPasswordResetEmail: vi.fn() },
  );
  const log: NonNullable<BetterAuthOptions['logger']>['log'] =
    auth.options.logger?.log;
  expect(log).toBeTypeOf('function');
  log?.(
    'error',
    'LOG_PRIVATE_MARKER',
    new Error('Query parameters: LOG_PRIVATE_MARKER'),
  );
  log?.('warn', 'LOG_PRIVATE_MARKER', { token: 'LOG_PRIVATE_MARKER' });
  expect(logger.error).toHaveBeenCalled();
  expect(logger.warn).toHaveBeenCalled();
  expect(
    JSON.stringify([logger.error.mock.calls, logger.warn.mock.calls]).includes(
      'LOG_PRIVATE_MARKER',
    ),
  ).toBe(false);
});

it.each([
  {
    baseURL: 'http://localhost:4000',
    name: '__Host-web_session_token',
    domain: undefined,
    expectedName: '__Host-web_session_token',
  },
  {
    baseURL: 'https://api.example.test',
    name: '__Host-web_session_token',
    domain: undefined,
    expectedName: '__Host-web_session_token',
  },
  {
    baseURL: 'http://localhost:4000',
    name: '__Host-session',
    domain: undefined,
    expectedName: '__Host-session',
  },
])(
  'keeps $name secure with $baseURL and domain=$domain',
  ({ baseURL, name, domain, expectedName }) => {
    const auth = createAuth(
      {
        secret: 'test-only-secret-at-least-32-characters',
        baseURL,
        trustedOrigins: ['http://localhost:3000'],
        rateLimitEnabled: false,
        cookies: {
          sessionTokenName: name,
          secure: true,
          domain,
          crossSubDomainEnabled: domain !== undefined,
        },
      },
      {} as Database,
      {} as RedisClientType,
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      { sendVerificationEmail: vi.fn(), sendPasswordResetEmail: vi.fn() },
    );
    const cookies = getCookies(auth.options);
    expect(cookies.sessionToken.name).toBe(expectedName);
    for (const cookie of Object.values(cookies)) {
      expect(cookie.attributes).toMatchObject({
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: '/',
      });
      expect(cookie.attributes.domain).toBe(domain);
    }
  },
);

describe('canCreateOrganization', () => {
  it.each([
    ['user', false],
    ['admin', true],
    ['super_admin', true],
    ['user,admin', true],
    ['ghost', false],
    ['admin,ghost', false],
    ['__proto__', false],
    ['', false],
    [undefined, false],
  ])('evaluates role %s as %s', (role, expected) => {
    expect(canCreateOrganization({ role })).toBe(expected);
  });
});
