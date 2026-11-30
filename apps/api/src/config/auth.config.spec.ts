import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import authConfig, { DEFAULT_DEVELOPMENT_AUTH_SECRET } from './auth.config.js';

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('BETTER_AUTH_SECRET', 'test-only-secret-at-least-32-characters');
  vi.stubEnv('BETTER_AUTH_URL', 'http://localhost:4000');
  vi.stubEnv('BETTER_AUTH_SESSION_COOKIE_NAME', undefined);
  vi.stubEnv('BETTER_AUTH_COOKIE_DOMAIN', undefined);
  vi.stubEnv('BETTER_AUTH_CROSS_SUBDOMAIN_COOKIES_ENABLED', undefined);
});

afterEach(() => vi.unstubAllEnvs());

it('keeps cookies secure and host-only even during HTTP local development', () => {
  expect(authConfig().cookies).toEqual({
    sessionTokenName: '__Host-custom_session_token',
    secure: true,
    domain: undefined,
    crossSubDomainEnabled: false,
  });
});

it.each(['__Host-web_session_token', '__Host-session'])(
  'accepts a directly configured cookie name: %s',
  (name) => {
    vi.stubEnv('BETTER_AUTH_SESSION_COOKIE_NAME', name);
    expect(authConfig().cookies.sessionTokenName).toBe(name);
  },
);

it('reads and trims the configured session cookie name', () => {
  vi.stubEnv('BETTER_AUTH_SESSION_COOKIE_NAME', ' web.session_token ');
  expect(authConfig().cookies.sessionTokenName).toBe(
    '__Host-web.session_token',
  );
});

it.each([
  '',
  ' ',
  'session token',
  'session;token',
  'session=token',
  '__Host-',
  '__Host-__Host-session',
  '__Unsupported-session',
])('rejects invalid, repeated or unsupported cookie prefixes: %s', (name) => {
  vi.stubEnv('BETTER_AUTH_SESSION_COOKIE_NAME', name);
  expect(() => authConfig()).toThrow();
});

it.each(['development', 'test', 'staging', 'production'])(
  'uses secure cookies with HTTPS in %s',
  (environment) => {
    vi.stubEnv('NODE_ENV', environment);
    vi.stubEnv('BETTER_AUTH_URL', 'https://api.example.test');
    expect(authConfig().cookies.secure).toBe(true);
  },
);

it.each(['staging', 'production'])(
  'rejects HTTP authentication URLs in %s',
  (environment) => {
    vi.stubEnv('NODE_ENV', environment);
    expect(() => authConfig()).toThrow();
  },
);

it('rejects non-HTTP authentication URLs', () => {
  vi.stubEnv('BETTER_AUTH_URL', 'ftp://api.example.test');
  expect(() => authConfig()).toThrow();
});

it('reports malformed URLs as configuration validation errors', () => {
  vi.stubEnv('BETTER_AUTH_URL', 'not-a-url');
  expect(() => authConfig()).toThrow(ZodError);
});

it('rejects sharing even when the configured name omits the host prefix', () => {
  vi.stubEnv('BETTER_AUTH_SESSION_COOKIE_NAME', 'session');
  vi.stubEnv('BETTER_AUTH_CROSS_SUBDOMAIN_COOKIES_ENABLED', 'true');
  vi.stubEnv('BETTER_AUTH_COOKIE_DOMAIN', 'example.test');
  vi.stubEnv('BETTER_AUTH_URL', 'https://api.example.test');
  expect(() => authConfig()).toThrow();
});

it('rejects sharing __Host- cookies even with an otherwise valid domain', () => {
  vi.stubEnv('BETTER_AUTH_SESSION_COOKIE_NAME', '__Host-session');
  vi.stubEnv('BETTER_AUTH_URL', 'https://api.example.test');
  vi.stubEnv('BETTER_AUTH_CROSS_SUBDOMAIN_COOKIES_ENABLED', 'true');
  vi.stubEnv('BETTER_AUTH_COOKIE_DOMAIN', 'example.test');
  expect(() => authConfig()).toThrow();
});

it('rejects a domain while host-only cookies are selected', () => {
  vi.stubEnv('BETTER_AUTH_COOKIE_DOMAIN', 'example.test');
  expect(() => authConfig()).toThrow();
});

it('accepts an empty domain as host-only', () => {
  vi.stubEnv('BETTER_AUTH_COOKIE_DOMAIN', '');
  expect(authConfig().cookies.domain).toBeUndefined();
});

it('rejects a valid parent domain even when sharing is disabled', () => {
  vi.stubEnv('BETTER_AUTH_URL', 'https://api.example.test');
  vi.stubEnv('BETTER_AUTH_COOKIE_DOMAIN', ' .EXAMPLE.TEST ');
  expect(() => authConfig()).toThrow();
});

it.each(['production', 'staging'])(
  'rejects disabling auth rate limiting in %s',
  (environment) => {
    vi.stubEnv('NODE_ENV', environment);
    vi.stubEnv('BETTER_AUTH_URL', 'https://api.example.test');
    vi.stubEnv('BETTER_AUTH_RATE_LIMIT_ENABLED', 'false');
    expect(() => authConfig()).toThrow(ZodError);
  },
);

it.each(['production', 'staging'])(
  'rejects the default development auth secret in %s',
  (environment) => {
    vi.stubEnv('NODE_ENV', environment);
    vi.stubEnv('BETTER_AUTH_URL', 'https://api.example.test');
    vi.stubEnv('BETTER_AUTH_SECRET', DEFAULT_DEVELOPMENT_AUTH_SECRET);
    expect(() => authConfig()).toThrow(ZodError);
  },
);
