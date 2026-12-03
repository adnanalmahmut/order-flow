import { afterEach, describe, expect, it, vi } from 'vitest';
import appConfig, { DEFAULT_APPLICATION_NAME } from './app.config.js';

describe('appConfig', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('uses defaults when optional variables are unset', () => {
    vi.stubEnv('NODE_ENV', undefined);
    vi.stubEnv('PORT', undefined);
    vi.stubEnv('APP_NAME', undefined);
    vi.stubEnv('APP_URL', undefined);
    vi.stubEnv('DOCS_ENABLED', undefined);
    vi.stubEnv('API_SHUTDOWN_DRAIN_MS', undefined);

    expect(appConfig()).toEqual({
      env: 'development',
      port: 4000,
      name: DEFAULT_APPLICATION_NAME,
      url: undefined,
      docsEnabled: true,
      shutdownDrainMs: 0,
    });
  });

  it('disables docs by default in production and staging unless explicitly enabled', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DOCS_ENABLED', undefined);
    expect(appConfig().docsEnabled).toBe(false);

    vi.stubEnv('NODE_ENV', 'staging');
    expect(appConfig().docsEnabled).toBe(false);

    vi.stubEnv('DOCS_ENABLED', 'true');
    expect(appConfig().docsEnabled).toBe(true);
  });

  it('parses valid environment overrides', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PORT', '8080');
    vi.stubEnv('APP_NAME', 'order-flow');
    vi.stubEnv('APP_URL', 'https://api.example.test');
    vi.stubEnv('DOCS_ENABLED', 'false');
    vi.stubEnv('API_SHUTDOWN_DRAIN_MS', '6000');

    expect(appConfig()).toEqual({
      env: 'production',
      port: 8080,
      name: 'order-flow',
      url: 'https://api.example.test',
      docsEnabled: false,
      shutdownDrainMs: 6000,
    });
  });

  it.each(['-1', '10001', '1.5', 'soon'])(
    'rejects invalid API_SHUTDOWN_DRAIN_MS: %s',
    (value) => {
      vi.stubEnv('API_SHUTDOWN_DRAIN_MS', value);
      expect(() => appConfig()).toThrow();
    },
  );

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
