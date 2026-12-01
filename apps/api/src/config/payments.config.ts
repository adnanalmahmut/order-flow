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

    PAYMENTS_SIMULATED_URL: z
      .string()
      .trim()
      .transform((value) => (value.length > 0 ? value : undefined))
      .refine(
        (value) => value === undefined || /^https?:\/\//.test(value),
        'PAYMENTS_SIMULATED_URL must use http:// or https://',
      )
      .optional(),

    PAYMENTS_BREAKER_FAILURE_THRESHOLD: z.coerce
      .number()
      .int()
      .min(1)
      .max(100)
      .default(5),

    PAYMENTS_BREAKER_OPEN_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(600_000)
      .default(30_000),

    PAYMENTS_BREAKER_HALF_OPEN_MAX_PROBES: z.coerce
      .number()
      .int()
      .min(1)
      .max(20)
      .default(1),

    PAYMENTS_RECONCILIATION_ENABLED: z.stringbool().optional(),

    PAYMENTS_RECONCILIATION_INTERVAL_MS: z.coerce
      .number()
      .int()
      .min(100)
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

    STRIPE_SECRET_KEY: z
      .string()
      .trim()
      .transform((value) => (value.length > 0 ? value : undefined))
      .optional(),

    STRIPE_WEBHOOK_SECRET: z
      .string()
      .trim()
      .transform((value) => (value.length > 0 ? value : undefined))
      .optional(),

    STRIPE_ACCOUNT_ID: z
      .string()
      .trim()
      .transform((value) => (value.length > 0 ? value : undefined))
      .optional(),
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

    if (
      env.PAYMENTS_SIMULATED_URL &&
      (env.NODE_ENV === 'production' || env.NODE_ENV === 'staging')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYMENTS_SIMULATED_URL'],
        message:
          'Simulated payment gateway URLs are prohibited in staging and production.',
      });
    }

    if (
      env.NODE_ENV === 'development' &&
      env.PAYMENTS_PROVIDER === 'simulated' &&
      !env.PAYMENTS_SIMULATED_URL
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYMENTS_SIMULATED_URL'],
        message:
          'PAYMENTS_SIMULATED_URL is required when PAYMENTS_PROVIDER=simulated in development so API and worker processes share gateway state.',
      });
    }

    if (env.PAYMENTS_SIMULATED_URL && env.PAYMENTS_PROVIDER !== 'simulated') {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYMENTS_SIMULATED_URL'],
        message:
          'PAYMENTS_SIMULATED_URL may only be set when PAYMENTS_PROVIDER=simulated.',
      });
    }

    if (env.STRIPE_SECRET_KEY && /^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY)) {
      ctx.addIssue({
        code: 'custom',
        path: ['STRIPE_SECRET_KEY'],
        message: 'Live Stripe credentials are not supported in this phase.',
      });
    }

    if (
      env.STRIPE_ACCOUNT_ID &&
      !/^acct_[A-Za-z0-9]+$/.test(env.STRIPE_ACCOUNT_ID)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['STRIPE_ACCOUNT_ID'],
        message: 'STRIPE_ACCOUNT_ID must match acct_<id>.',
      });
    }

    if (env.PAYMENTS_PROVIDER === 'stripe_test') {
      if (!env.STRIPE_ACCOUNT_ID) {
        ctx.addIssue({
          code: 'custom',
          path: ['STRIPE_ACCOUNT_ID'],
          message:
            'STRIPE_ACCOUNT_ID is required when PAYMENTS_PROVIDER=stripe_test.',
        });
      }
      if (
        !env.STRIPE_SECRET_KEY ||
        !/^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['STRIPE_SECRET_KEY'],
          message:
            'STRIPE_SECRET_KEY must be a Stripe test key (sk_test_ or rk_test_) when PAYMENTS_PROVIDER=stripe_test.',
        });
      }
      if (
        !env.STRIPE_WEBHOOK_SECRET ||
        !env.STRIPE_WEBHOOK_SECRET.startsWith('whsec_')
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['STRIPE_WEBHOOK_SECRET'],
          message:
            'STRIPE_WEBHOOK_SECRET must start with whsec_ when PAYMENTS_PROVIDER=stripe_test.',
        });
      }
    }
  });

export default registerAs('payments', () => {
  const env = schema.parse(process.env);

  return {
    nodeEnv: env.NODE_ENV,
    provider: env.PAYMENTS_PROVIDER,
    simulatedScope: env.PAYMENTS_SIMULATED_SCOPE,
    simulatedUrl: env.PAYMENTS_SIMULATED_URL,
    breakerFailureThreshold: env.PAYMENTS_BREAKER_FAILURE_THRESHOLD,
    breakerOpenMs: env.PAYMENTS_BREAKER_OPEN_MS,
    breakerHalfOpenMaxProbes: env.PAYMENTS_BREAKER_HALF_OPEN_MAX_PROBES,
    stripeSecretKey: env.STRIPE_SECRET_KEY,
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET,
    stripeAccountId: env.STRIPE_ACCOUNT_ID,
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
