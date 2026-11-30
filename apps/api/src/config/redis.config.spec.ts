import { afterEach, describe, expect, it, vi } from 'vitest';
import redisConfig from './redis.config.js';

describe('redisConfig', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    'redis://localhost:6379',
    'rediss://:secret@redis.example.test:6380',
  ])('accepts valid Redis URL: %s', (url) => {
    vi.stubEnv('REDIS_URL', url);
    expect(redisConfig()).toEqual({ url });
  });

  it.each([undefined, '', 'http://localhost:6379', 'postgres://localhost'])(
    'rejects missing or invalid REDIS_URL: %s',
    (url) => {
      vi.stubEnv('REDIS_URL', url);
      expect(() => redisConfig()).toThrow();
    },
  );
});
