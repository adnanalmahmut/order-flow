import { registerAs } from '@nestjs/config';
import { z } from 'zod';

const schema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'test', 'staging', 'production'])
      .default('development'),

    PAYMENTS_PROVIDER: z
      .enum(['disabled', 'simulated', 'stripe_test'])
      .default('disabled'),

    PAYMENTS_SIMULATED_SCOPE: z.string().trim().min(1).default('sim_default'),

    PAYMENTS_RECONCILIATION_ENABLED: z.stringbool().optional(),

    PAYMENTS_RECONCILIATION_INTERVAL_MS: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(3_600_000)
      .default(15_000),

    PAYMENTS_RECONCILIATION_BATCH_SIZE: z.coerce
      .number()
      .int()
      .min(1)
      .max(200)
      .default(25),

    PAYMENTS_PROVIDER_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(60_000)
      .default(10_000),

    PAYMENTS_CLAIM_LEASE_MS: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(300_000)
      .default(30_000),

    PAYMENTS_IDEMPOTENCY_REPLAY_WINDOW_MS: z.coerce
      .number()
      .int()
      .min(60_000)
      .max(82_800_000)
      .default(82_800_000),

    PAYMENTS_MAX_RETRY_ATTEMPTS: z.coerce
      .number()
      .int()
      .min(1)
      .max(50)
      .default(10),
  })
  .superRefine((env, ctx) => {
    if (
      env.PAYMENTS_PROVIDER === 'simulated' &&
      (env.NODE_ENV === 'production' || env.NODE_ENV === 'staging')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYMENTS_PROVIDER'],
        message: 'Simulated payments are prohibited in staging and production.',
      });
    }
  });

export default registerAs('payments', () => {
  const env = schema.parse(process.env);

  return {
    nodeEnv: env.NODE_ENV,
    provider: env.PAYMENTS_PROVIDER,
    simulatedScope: env.PAYMENTS_SIMULATED_SCOPE,
    reconciliationEnabled:
      env.PAYMENTS_RECONCILIATION_ENABLED ?? env.NODE_ENV !== 'test',
    reconciliationIntervalMs: env.PAYMENTS_RECONCILIATION_INTERVAL_MS,
    reconciliationBatchSize: env.PAYMENTS_RECONCILIATION_BATCH_SIZE,
    providerTimeoutMs: env.PAYMENTS_PROVIDER_TIMEOUT_MS,
    claimLeaseMs: env.PAYMENTS_CLAIM_LEASE_MS,
    idempotencyReplayWindowMs: env.PAYMENTS_IDEMPOTENCY_REPLAY_WINDOW_MS,
    maxRetryAttempts: env.PAYMENTS_MAX_RETRY_ATTEMPTS,
  };
});
