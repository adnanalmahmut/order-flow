import { registerAs } from '@nestjs/config';
import { z } from 'zod';

const schema = z.object({
  HTTP_JSON_BODY_LIMIT: z.string().default('100kb'),

  HTTP_URLENCODED_BODY_LIMIT: z.string().default('100kb'),

  HTTP_TRUST_PROXY: z.enum(['false', 'loopback', 'true']).default('false'),
});

export default registerAs('http', () => {
  const env = schema.parse(process.env);

  return {
    body: {
      jsonLimit: env.HTTP_JSON_BODY_LIMIT,
      urlencodedLimit: env.HTTP_URLENCODED_BODY_LIMIT,
    },
    trustProxy:
      env.HTTP_TRUST_PROXY === 'false'
        ? false
        : env.HTTP_TRUST_PROXY === 'true'
          ? true
          : env.HTTP_TRUST_PROXY,
  };
});
