import { registerAs } from '@nestjs/config';
import { z } from 'zod';

const schema = z.object({
  REDIS_URL: z
    .string()
    .trim()
    .regex(/^rediss?:\/\//, 'REDIS_URL must use redis:// or rediss://'),
});

export default registerAs('redis', () => {
  const env = schema.parse(process.env);

  return {
    url: env.REDIS_URL,
  };
});
