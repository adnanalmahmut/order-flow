import { afterEach, describe, expect, it, vi } from 'vitest';
import appConfig, { DEFAULT_APPLICATION_NAME } from './app.config.js';

describe('appConfig', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('uses defaults when optional variables are unset', () => {
    vi.stubEnv('NODE_ENV', undefined);
    vi.stubEnv('PORT', undefined);
    vi.stubEnv('APP_NAME', undefined);
    vi.stubEnv('APP_URL', undefined);

    expect(appConfig()).toEqual({
      env: 'development',
      port: 4000,
      name: DEFAULT_APPLICATION_NAME,
      url: undefined,
    });
  });

  it('parses valid environment overrides', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PORT', '8080');
    vi.stubEnv('APP_NAME', 'order-flow');
    vi.stubEnv('APP_URL', 'https://api.example.test');

    expect(appConfig()).toEqual({
      env: 'production',
      port: 8080,
      name: 'order-flow',
      url: 'https://api.example.test',
    });
  });

  it.each(['0', '65536', 'abc'])('rejects invalid PORT: %s', (port) => {
    vi.stubEnv('PORT', port);
    expect(() => appConfig()).toThrow();
  });

  it('rejects invalid NODE_ENV', () => {
    vi.stubEnv('NODE_ENV', 'local');
    expect(() => appConfig()).toThrow();
  });

  it('rejects invalid APP_URL', () => {
    vi.stubEnv('APP_URL', 'not-a-url');
    expect(() => appConfig()).toThrow();
  });
});
