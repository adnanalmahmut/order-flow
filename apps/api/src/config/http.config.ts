import { registerAs } from '@nestjs/config';
import { isIP } from 'node:net';
import { z } from 'zod';

const schema = z
  .object({
    NODE_ENV: z.string().optional(),
    HTTP_JSON_BODY_LIMIT: z.string().default('100kb'),

    HTTP_URLENCODED_BODY_LIMIT: z.string().default('100kb'),

    HTTP_TRUST_PROXY: z.enum(['false', 'loopback', 'true']).default('false'),
    HTTP_TRUSTED_PROXY_ADDRESSES: z
      .string()
      .transform((value) => value.split(',').map((address) => address.trim()))
      .refine(
        (addresses) => addresses.every((address) => isIP(address) !== 0),
        'Use a comma-separated list of literal IP addresses',
      )
      .optional(),
  })
  .refine(
    (env) =>
      env.HTTP_TRUST_PROXY === 'false' ||
      (!env.HTTP_TRUSTED_PROXY_ADDRESSES &&
        env.NODE_ENV !== 'production' &&
        env.NODE_ENV !== 'staging'),
    {
      path: ['HTTP_TRUST_PROXY'],
      message: 'Use exact proxy addresses in HTTP_TRUSTED_PROXY_ADDRESSES',
    },
  );

export default registerAs('http', () => {
  const env = schema.parse(process.env);

  return {
    body: {
      jsonLimit: env.HTTP_JSON_BODY_LIMIT,
      urlencodedLimit: env.HTTP_URLENCODED_BODY_LIMIT,
    },
    trustProxy:
      env.HTTP_TRUSTED_PROXY_ADDRESSES ??
      (env.HTTP_TRUST_PROXY === 'loopback'
        ? 'loopback'
        : env.HTTP_TRUST_PROXY === 'true'),
  };
});
