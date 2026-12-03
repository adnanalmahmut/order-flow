import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import httpConfig from './http.config.js';

describe('httpConfig proxy trust', () => {
  beforeEach(() => {
    vi.stubEnv('HTTP_TRUST_PROXY', undefined);
    vi.stubEnv('HTTP_TRUSTED_PROXY_ADDRESSES', undefined);
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each(['true', 'loopback'] as const)(
    'accepts the development proxy setting %s',
    (value) => {
      vi.stubEnv('NODE_ENV', 'development');
      vi.stubEnv('HTTP_TRUST_PROXY', value);
      expect(httpConfig().trustProxy).toBe(value === 'true' ? true : value);
    },
  );

  it('trusts only the configured literal IPv4 and IPv6 addresses', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('HTTP_TRUSTED_PROXY_ADDRESSES', '172.30.61.2, 2001:db8::2');
    expect(httpConfig().trustProxy).toEqual(['172.30.61.2', '2001:db8::2']);
  });

  it.each(['172.30.61.0/24', 'private_ranges', 'caddy', '', '172.30.61.2,'])(
    'rejects invalid exact-address trust configuration: %s',
    (value) => {
      vi.stubEnv('HTTP_TRUSTED_PROXY_ADDRESSES', value);
      expect(() => httpConfig()).toThrow(/HTTP_TRUSTED_PROXY_ADDRESSES/);
    },
  );

  it.each(['staging', 'production'] as const)(
    'rejects broad proxy trust in %s',
    (environment) => {
      vi.stubEnv('NODE_ENV', environment);
      vi.stubEnv('HTTP_TRUST_PROXY', 'true');
      expect(() => httpConfig()).toThrow(/HTTP_TRUST_PROXY/);
    },
  );

  it('rejects simultaneous legacy and exact-address trust settings', () => {
    vi.stubEnv('HTTP_TRUST_PROXY', 'loopback');
    vi.stubEnv('HTTP_TRUSTED_PROXY_ADDRESSES', '172.30.61.2');
    expect(() => httpConfig()).toThrow(/HTTP_TRUST_PROXY/);
  });
});
