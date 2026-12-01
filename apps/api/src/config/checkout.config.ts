import { registerAs } from '@nestjs/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'staging', 'production'])
    .default('development'),

  CHECKOUT_EXPIRATION_SWEEP_ENABLED: z.stringbool().optional(),

  CHECKOUT_EXPIRATION_SWEEP_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(3_600_000)
    .default(30_000),

  CHECKOUT_EXPIRATION_SWEEP_BATCH_SIZE: z.coerce
    .number()
    .int()
    .min(1)
    .max(500)
    .default(50),

  CHECKOUT_RESERVATION_TTL_MINUTES: z.coerce
    .number()
    .int()
    .min(1)
    .max(60)
    .default(15),
});

export default registerAs('checkout', () => {
  const env = schema.parse(process.env);

  return {
    sweepEnabled:
      env.CHECKOUT_EXPIRATION_SWEEP_ENABLED ?? env.NODE_ENV !== 'test',
    sweepIntervalMs: env.CHECKOUT_EXPIRATION_SWEEP_INTERVAL_MS,
    sweepBatchSize: env.CHECKOUT_EXPIRATION_SWEEP_BATCH_SIZE,
    reservationTtlMinutes: env.CHECKOUT_RESERVATION_TTL_MINUTES,
  };
});
