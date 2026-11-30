import { afterEach, describe, expect, it, vi } from 'vitest';
import throttlingConfig from './throttling.config.js';

describe('throttlingConfig', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('uses defaults when environment variables are unset', () => {
    vi.stubEnv('THROTTLE_TTL_MS', undefined);
    vi.stubEnv('THROTTLE_LIMIT', undefined);

    expect(throttlingConfig()).toEqual({
      ttl: 60_000,
      limit: 100,
    });
  });

  it('parses valid overrides', () => {
    vi.stubEnv('THROTTLE_TTL_MS', '30000');
    vi.stubEnv('THROTTLE_LIMIT', '25');

    expect(throttlingConfig()).toEqual({
      ttl: 30_000,
      limit: 25,
    });
  });

  it.each(['0', '-10', 'abc'])(
    'rejects non-positive or invalid THROTTLE_LIMIT: %s',
    (limit) => {
      vi.stubEnv('THROTTLE_LIMIT', limit);
      expect(() => throttlingConfig()).toThrow();
    },
  );
});
