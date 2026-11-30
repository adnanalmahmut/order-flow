import type { ThrottlerStorage } from '@nestjs/throttler';
import type { RedisClientType } from 'redis';

type ThrottlerStorageRecord = Awaited<
  ReturnType<ThrottlerStorage['increment']>
>;

const INCREMENT_SCRIPT = `
local hitsKey = KEYS[1]
local blockKey = KEYS[2]
local ttlMs = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local blockMs = tonumber(ARGV[3])

local blockPttl = redis.call('PTTL', blockKey)
if blockPttl > 0 then
  local hitsPttl = redis.call('PTTL', hitsKey)
  if hitsPttl < 0 then hitsPttl = ttlMs end
  return { limit + 1, math.max(1, math.ceil(hitsPttl / 1000)), 1, math.max(1, math.ceil(blockPttl / 1000)) }
end

local current = redis.call('INCR', hitsKey)
if current == 1 then
  redis.call('PEXPIRE', hitsKey, ttlMs)
end

local pttl = redis.call('PTTL', hitsKey)
if pttl < 0 then
  redis.call('PEXPIRE', hitsKey, ttlMs)
  pttl = ttlMs
end
local timeToExpire = math.max(1, math.ceil(pttl / 1000))

if current > limit and blockMs > 0 then
  redis.call('SET', blockKey, '1', 'PX', blockMs)
  return { current, timeToExpire, 1, math.max(1, math.ceil(blockMs / 1000)) }
end

if current > limit then
  return { current, timeToExpire, 0, timeToExpire }
end

return { current, timeToExpire, 0, 0 }
`;

/** Distributed Redis storage backing `@nestjs/throttler` across API instances. */
export class RedisThrottlerStorage implements ThrottlerStorage {
  constructor(private readonly redis: RedisClientType) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const baseKey = `throttle:${throttlerName}:${key}`;
    const result = (await this.redis.eval(INCREMENT_SCRIPT, {
      keys: [baseKey, `${baseKey}:blocked`],
      arguments: [
        String(Math.max(1, ttl)),
        String(limit),
        String(Math.max(0, blockDuration)),
      ],
    })) as [number, number, number, number];

    return {
      totalHits: result[0],
      timeToExpire: result[1],
      isBlocked: result[2] === 1,
      timeToBlockExpire: result[3],
    };
  }
}
