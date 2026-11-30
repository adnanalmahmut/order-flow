import { afterEach, describe, expect, it, vi } from 'vitest';
import databaseConfig from './database.config.js';

describe('databaseConfig', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('parses a valid DATABASE_URL', () => {
    vi.stubEnv(
      'DATABASE_URL',
      'postgresql://postgres:postgres@localhost:5432/order_flow',
    );
    expect(databaseConfig()).toEqual({
      url: 'postgresql://postgres:postgres@localhost:5432/order_flow',
    });
  });

  it.each([undefined, '', '   '])(
    'rejects missing or blank DATABASE_URL: %s',
    (value) => {
      vi.stubEnv('DATABASE_URL', value);
      expect(() => databaseConfig()).toThrow();
    },
  );
});
