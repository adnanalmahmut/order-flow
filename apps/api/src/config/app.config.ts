import { registerAs } from '@nestjs/config';
import { z } from 'zod';

export const DEFAULT_APPLICATION_NAME = 'order-flow-api';

const schema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'staging', 'production'])
    .default('development'),

  PORT: z.coerce.number().int().min(1).max(65535).default(4000),

  APP_NAME: z.string().trim().min(1).default(DEFAULT_APPLICATION_NAME),

  APP_URL: z.url().optional(),

  DOCS_ENABLED: z.stringbool().optional(),
});

export default registerAs('app', () => {
  const env = schema.parse(process.env);
  const docsEnabledByDefault =
    env.NODE_ENV !== 'production' && env.NODE_ENV !== 'staging';

  return {
    env: env.NODE_ENV,
    port: env.PORT,
    name: env.APP_NAME,
    url: env.APP_URL,
    docsEnabled: env.DOCS_ENABLED ?? docsEnabledByDefault,
  };
});
