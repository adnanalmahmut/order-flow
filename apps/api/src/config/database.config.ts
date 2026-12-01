import { registerAs } from '@nestjs/config';
import { z } from 'zod';

const schema = z.object({
  DATABASE_URL: z.string().trim().min(1),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DATABASE_POOL_CONNECTION_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(100)
    .max(60_000)
    .default(2_000),
  DATABASE_POOL_IDLE_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(300_000)
    .default(30_000),
  WORKER_DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(5),
  WORKER_DATABASE_POOL_CONNECTION_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(100)
    .max(60_000)
    .optional(),
  WORKER_DATABASE_POOL_IDLE_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(300_000)
    .optional(),
});

export default registerAs('database', () => {
  const env = schema.parse(process.env);
  return {
    url: env.DATABASE_URL,
    pool: {
      max: env.DATABASE_POOL_MAX,
      connectionTimeoutMillis: env.DATABASE_POOL_CONNECTION_TIMEOUT_MS,
      idleTimeoutMillis: env.DATABASE_POOL_IDLE_TIMEOUT_MS,
    },
    workerPool: {
      max: env.WORKER_DATABASE_POOL_MAX,
      connectionTimeoutMillis:
        env.WORKER_DATABASE_POOL_CONNECTION_TIMEOUT_MS ??
        env.DATABASE_POOL_CONNECTION_TIMEOUT_MS,
      idleTimeoutMillis:
        env.WORKER_DATABASE_POOL_IDLE_TIMEOUT_MS ??
        env.DATABASE_POOL_IDLE_TIMEOUT_MS,
    },
  };
});
