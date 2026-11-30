import { registerAs } from '@nestjs/config';
import { z } from 'zod';

const origin = z.url().refine((value) => {
  const url = new URL(value);
  return (
    ['http:', 'https:'].includes(url.protocol) &&
    !value.includes('*') &&
    url.origin === value
  );
}, 'Expected an explicit HTTP(S) origin without credentials, path or wildcard');

const schema = z.object({
  TRUSTED_ORIGINS: z
    .string()
    .transform((value) =>
      value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    )
    .pipe(z.array(origin).min(1))
    .transform((origins) => [...new Set(origins)]),
});

export default registerAs('security', () => {
  const env = schema.parse(process.env);
  return { trustedOrigins: env.TRUSTED_ORIGINS };
});
