import { Redis, type RedisOptions } from 'ioredis';
import type { PinoLogger } from 'nestjs-pino';
import { Metrics } from '../observability/telemetry.metrics.js';

export function parseRedisUrlToIoRedisOptions(redisUrl: string): RedisOptions {
  const parsed = new URL(redisUrl);
  const dbPath = parsed.pathname.replace(/^\//, '');
  const db = dbPath ? Number.parseInt(dbPath, 10) : 0;

  return {
    host: parsed.hostname,
    port: parsed.port ? Number.parseInt(parsed.port, 10) : 6379,
    username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    db: Number.isNaN(db) ? 0 : db,
    ...(parsed.protocol === 'rediss:' ? { tls: {} } : {}),
  };
}

export function createProducerRedisClient(
  redisUrl: string,
  connectTimeoutMs: number,
  logger: PinoLogger,
  roleLabel = 'producer',
): Redis {
  const client = new Redis({
    ...parseRedisUrlToIoRedisOptions(redisUrl),
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: connectTimeoutMs,
    retryStrategy: (times) => Math.min(200 * times, 5_000),
  });

  client.on('error', (error: Error) => {
    Metrics.redisConnectionError('queue');
    logger.warn(
      { event: 'queue_redis_error', role: roleLabel, reason: error.message },
      'Queue Redis producer connection error',
    );
  });

  return client;
}

export function createWorkerRedisClient(
  redisUrl: string,
  connectTimeoutMs: number,
  logger: PinoLogger,
  roleLabel = 'worker',
): Redis {
  const client = new Redis({
    ...parseRedisUrlToIoRedisOptions(redisUrl),
    lazyConnect: true,
    // BullMQ workers require maxRetriesPerRequest: null so blocking commands survive reconnects.
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    connectTimeout: connectTimeoutMs,
    retryStrategy: (times) =>
      Math.max(Math.min(Math.exp(times), 20_000), 1_000),
  });

  client.on('error', (error: Error) => {
    Metrics.redisConnectionError('queue');
    logger.warn(
      { event: 'queue_redis_error', role: roleLabel, reason: error.message },
      'Queue Redis worker connection error',
    );
  });

  return client;
}

export async function assertRedisQueuePolicy(
  client: Redis,
  logger: PinoLogger,
): Promise<void> {
  try {
    if (client.status === 'wait') {
      await client.connect();
    }
    const result = (await client.config('GET', 'maxmemory-policy')) as
      string[] | Record<string, string>;
    const policy = Array.isArray(result)
      ? result[1]
      : result['maxmemory-policy'];
    if (policy && policy !== 'noeviction') {
      logger.warn(
        { event: 'queue_redis_eviction_policy_warning', policy },
        'Queue Redis maxmemory-policy is not noeviction; queued jobs could be evicted under memory pressure',
      );
    }
  } catch (error) {
    logger.warn(
      {
        event: 'queue_redis_policy_check_skipped',
        reason: error instanceof Error ? error.message : 'unknown_error',
      },
      'Skipped Queue Redis maxmemory-policy check',
    );
  }
}
