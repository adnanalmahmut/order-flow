import { registerAs } from '@nestjs/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'staging', 'production'])
    .default('development'),

  REDIS_URL: z
    .string()
    .trim()
    .regex(/^rediss?:\/\//, 'REDIS_URL must use redis:// or rediss://'),

  QUEUE_REDIS_URL: z
    .string()
    .trim()
    .transform((value) => (value.length > 0 ? value : undefined))
    .refine(
      (value) => value === undefined || /^rediss?:\/\//.test(value),
      'QUEUE_REDIS_URL must use redis:// or rediss://',
    )
    .optional(),

  QUEUE_PREFIX: z
    .string()
    .trim()
    .regex(
      /^[A-Za-z0-9_-]{1,64}$/,
      'QUEUE_PREFIX must be 1-64 alphanumeric, dash, or underscore characters without colons',
    )
    .default('orderflow-q'),

  QUEUE_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(5),
  QUEUE_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  QUEUE_BACKOFF_DELAY_MS: z.coerce
    .number()
    .int()
    .min(100)
    .max(300_000)
    .default(1_000),
  QUEUE_BACKOFF_JITTER: z.coerce.number().min(0).max(1).default(0.5),
  QUEUE_LOCK_DURATION_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(300_000)
    .default(30_000),
  QUEUE_STALLED_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(500)
    .max(300_000)
    .default(30_000),
  QUEUE_MAX_STALLED_COUNT: z.coerce.number().int().min(1).max(10).default(2),
  QUEUE_REMOVE_ON_COMPLETE_COUNT: z.coerce
    .number()
    .int()
    .min(1)
    .max(100_000)
    .default(500),
  QUEUE_REMOVE_ON_COMPLETE_AGE_SEC: z.coerce
    .number()
    .int()
    .min(60)
    .max(2_592_000)
    .default(86_400),
  QUEUE_REMOVE_ON_FAIL_COUNT: z.coerce
    .number()
    .int()
    .min(1)
    .max(100_000)
    .default(1_000),
  QUEUE_REMOVE_ON_FAIL_AGE_SEC: z.coerce
    .number()
    .int()
    .min(60)
    .max(2_592_000)
    .default(604_800),
  QUEUE_CONNECT_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(200)
    .max(60_000)
    .default(5_000),
  WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(120_000)
    .default(15_000),
  WORKER_CONSUMERS_ENABLED: z.stringbool().optional(),
  OUTBOX_RELAY_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(100)
    .max(60_000)
    .default(1_000),
  OUTBOX_RELAY_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(50),
  OUTBOX_LEASE_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(300_000)
    .default(30_000),
  OUTBOX_DISPATCHED_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(600_000)
    .default(60_000),
  OUTBOX_REPAIR_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(500)
    .max(300_000)
    .default(15_000),
  OUTBOX_MAX_PROCESS_ATTEMPTS: z.coerce
    .number()
    .int()
    .min(1)
    .max(50)
    .default(5),
  OUTBOX_MAX_DISPATCH_ATTEMPTS: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20),
});

export default registerAs('queue', () => {
  const env = schema.parse(process.env);
  return {
    redisUrl: env.QUEUE_REDIS_URL ?? env.REDIS_URL,
    prefix: env.QUEUE_PREFIX,
    concurrency: env.QUEUE_CONCURRENCY,
    attempts: env.QUEUE_ATTEMPTS,
    backoffDelayMs: env.QUEUE_BACKOFF_DELAY_MS,
    backoffJitter: env.QUEUE_BACKOFF_JITTER,
    lockDurationMs: env.QUEUE_LOCK_DURATION_MS,
    stalledIntervalMs: env.QUEUE_STALLED_INTERVAL_MS,
    maxStalledCount: env.QUEUE_MAX_STALLED_COUNT,
    removeOnComplete: {
      count: env.QUEUE_REMOVE_ON_COMPLETE_COUNT,
      age: env.QUEUE_REMOVE_ON_COMPLETE_AGE_SEC,
    },
    removeOnFail: {
      count: env.QUEUE_REMOVE_ON_FAIL_COUNT,
      age: env.QUEUE_REMOVE_ON_FAIL_AGE_SEC,
    },
    connectTimeoutMs: env.QUEUE_CONNECT_TIMEOUT_MS,
    workerShutdownTimeoutMs: env.WORKER_SHUTDOWN_TIMEOUT_MS,
    consumersEnabled: env.WORKER_CONSUMERS_ENABLED ?? env.NODE_ENV !== 'test',
    outbox: {
      relayIntervalMs: env.OUTBOX_RELAY_INTERVAL_MS,
      relayBatchSize: env.OUTBOX_RELAY_BATCH_SIZE,
      leaseMs: env.OUTBOX_LEASE_MS,
      dispatchedTimeoutMs: env.OUTBOX_DISPATCHED_TIMEOUT_MS,
      repairIntervalMs: env.OUTBOX_REPAIR_INTERVAL_MS,
      maxProcessAttempts: env.OUTBOX_MAX_PROCESS_ATTEMPTS,
      maxDispatchAttempts: env.OUTBOX_MAX_DISPATCH_ATTEMPTS,
    },
  };
});
