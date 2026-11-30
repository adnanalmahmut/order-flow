import type { BetterAuthOptions } from 'better-auth';
import type { RedisClientType } from 'redis';

type RateLimitStorage = NonNullable<
  NonNullable<BetterAuthOptions['rateLimit']>['customStorage']
>;

// Check and increment atomically; rejected requests do not extend the window.
const CONSUME = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count >= tonumber(ARGV[1]) then
  return {0, math.max(1, redis.call('TTL', KEYS[1]))}
end
local current = redis.call('INCR', KEYS[1])
if current == 1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
return {1, 0}
`;

export function createAuthRateLimitStorage(
  redis: RedisClientType,
): RateLimitStorage {
  return {
    async consume(key, rule) {
      const result = (await redis.eval(CONSUME, {
        keys: [`auth:rate-limit:${key}`],
        arguments: [String(rule.max), String(rule.window)],
      })) as [number, number];
      return result[0] === 1
        ? { allowed: true, retryAfter: null }
        : { allowed: false, retryAfter: result[1] };
    },
  };
}
