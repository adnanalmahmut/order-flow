import { afterEach, describe, expect, it, vi } from 'vitest';
import databaseConfig from './database.config.js';

describe('databaseConfig', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('parses a valid DATABASE_URL with default pool settings', () => {
    vi.stubEnv(
      'DATABASE_URL',
      'postgresql://postgres:postgres@localhost:5432/order_flow',
    );
    expect(databaseConfig()).toEqual({
      url: 'postgresql://postgres:postgres@localhost:5432/order_flow',
      pool: {
        max: 10,
        connectionTimeoutMillis: 2_000,
        idleTimeoutMillis: 30_000,
      },
    });
  });

  it('parses explicit pool configuration overrides', () => {
    vi.stubEnv(
      'DATABASE_URL',
      'postgresql://postgres:postgres@localhost:5432/order_flow',
    );
    vi.stubEnv('DATABASE_POOL_MAX', '25');
    vi.stubEnv('DATABASE_POOL_CONNECTION_TIMEOUT_MS', '5000');
    vi.stubEnv('DATABASE_POOL_IDLE_TIMEOUT_MS', '60000');

    expect(databaseConfig().pool).toEqual({
      max: 25,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 60_000,
    });
  });

  it('rejects out-of-range pool settings', () => {
    vi.stubEnv(
      'DATABASE_URL',
      'postgresql://postgres:postgres@localhost:5432/order_flow',
    );
    vi.stubEnv('DATABASE_POOL_MAX', '0');
    expect(() => databaseConfig()).toThrow();
  });

  it.each([undefined, '', '   '])(
    'rejects missing or blank DATABASE_URL: %s',
    (value) => {
      vi.stubEnv('DATABASE_URL', value);
      expect(() => databaseConfig()).toThrow();
    },
  );
});
