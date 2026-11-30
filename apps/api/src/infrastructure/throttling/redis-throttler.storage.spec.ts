import type { RedisClientType } from 'redis';
import { describe, expect, it, vi } from 'vitest';

import { RedisThrottlerStorage } from './redis-throttler.storage.js';

describe('RedisThrottlerStorage', () => {
  it('evaluates the atomic Lua rate-limit script with formatted keys and TTL', async () => {
    const evalMock = vi.fn().mockResolvedValue([2, 45, 0, 0]);
    const storage = new RedisThrottlerStorage({
      eval: evalMock,
    } as unknown as RedisClientType);

    const record = await storage.increment('ip-127', 60_000, 10, 0, 'default');

    expect(evalMock).toHaveBeenCalledWith(expect.any(String), {
      keys: ['throttle:default:ip-127', 'throttle:default:ip-127:blocked'],
      arguments: ['60000', '10', '0'],
    });
    expect(record).toEqual({
      totalHits: 2,
      timeToExpire: 45,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
  });

  it('maps blocked script tuples cleanly', async () => {
    const evalMock = vi.fn().mockResolvedValue([6, 30, 1, 120]);
    const storage = new RedisThrottlerStorage({
      eval: evalMock,
    } as unknown as RedisClientType);

    const record = await storage.increment(
      'ip-127',
      60_000,
      5,
      120_000,
      'strict',
    );

    expect(record).toEqual({
      totalHits: 6,
      timeToExpire: 30,
      isBlocked: true,
      timeToBlockExpire: 120,
    });
  });
});
