import { registerAs } from '@nestjs/config';
import { z } from 'zod';

const schema = z.object({
  THROTTLE_TTL_MS: z.coerce.number().int().positive().default(60_000),

  THROTTLE_LIMIT: z.coerce.number().int().positive().default(100),
});

export default registerAs('throttling', () => {
  const env = schema.parse(process.env);

  return {
    ttl: env.THROTTLE_TTL_MS,
    limit: env.THROTTLE_LIMIT,
  };
});
