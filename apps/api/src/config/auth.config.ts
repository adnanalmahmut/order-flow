import { registerAs } from '@nestjs/config';
import { z } from 'zod';

export const DEFAULT_DEVELOPMENT_AUTH_SECRET =
  'development-only-change-me-at-least-32-characters';

const schema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'test', 'staging', 'production'])
      .default('development'),

    BETTER_AUTH_SECRET: z.string().trim().min(32),
    BETTER_AUTH_RATE_LIMIT_ENABLED: z.stringbool().default(true),

    BETTER_AUTH_URL: z
      .url()
      .refine(
        (value) => /^https?:\/\//i.test(value),
        'BETTER_AUTH_URL must use HTTP or HTTPS',
      ),

    BETTER_AUTH_SESSION_COOKIE_NAME: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(
        /^(?:__Host-)?[A-Za-z0-9][A-Za-z0-9._-]*$/,
        'Use a cookie name containing letters, numbers, dots, underscores or hyphens, optionally starting with __Host-',
      )
      .transform((name) =>
        name.startsWith('__Host-') ? name : `__Host-${name}`,
      )
      .default('__Host-custom_session_token'),

    BETTER_AUTH_CROSS_SUBDOMAIN_COOKIES_ENABLED: z.stringbool().default(false),
    BETTER_AUTH_COOKIE_DOMAIN: z.preprocess(
      (value) =>
        typeof value === 'string' && value.trim() === '' ? undefined : value,
      z.string().trim().min(1).optional(),
    ),
  })
  .superRefine((env, context) => {
    const url = URL.parse(env.BETTER_AUTH_URL);
    if (!url) return;
    if (
      (env.NODE_ENV === 'production' || env.NODE_ENV === 'staging') &&
      url.protocol !== 'https:'
    ) {
      context.addIssue({
        code: 'custom',
        path: ['BETTER_AUTH_URL'],
        message: 'HTTPS is required in production and staging',
      });
    }
    if (
      (env.NODE_ENV === 'production' || env.NODE_ENV === 'staging') &&
      !env.BETTER_AUTH_RATE_LIMIT_ENABLED
    ) {
      context.addIssue({
        code: 'custom',
        path: ['BETTER_AUTH_RATE_LIMIT_ENABLED'],
        message:
          'Auth rate limiting cannot be disabled in production or staging',
      });
    }
    if (
      (env.NODE_ENV === 'production' || env.NODE_ENV === 'staging') &&
      env.BETTER_AUTH_SECRET === DEFAULT_DEVELOPMENT_AUTH_SECRET
    ) {
      context.addIssue({
        code: 'custom',
        path: ['BETTER_AUTH_SECRET'],
        message:
          'Default development auth secret cannot be used in production or staging',
      });
    }

    const domain = env.BETTER_AUTH_COOKIE_DOMAIN;

    if (env.BETTER_AUTH_CROSS_SUBDOMAIN_COOKIES_ENABLED) {
      context.addIssue({
        code: 'custom',
        path: ['BETTER_AUTH_CROSS_SUBDOMAIN_COOKIES_ENABLED'],
        message: '__Host- cookies cannot be shared across subdomains',
      });
    }
    if (domain) {
      context.addIssue({
        code: 'custom',
        path: ['BETTER_AUTH_COOKIE_DOMAIN'],
        message: '__Host- cookies must not specify Domain',
      });
    }
  });

export default registerAs('auth', () => {
  const env = schema.parse(process.env);

  return {
    secret: env.BETTER_AUTH_SECRET,
    rateLimitEnabled: env.BETTER_AUTH_RATE_LIMIT_ENABLED,
    baseURL: env.BETTER_AUTH_URL,
    cookies: {
      sessionTokenName: env.BETTER_AUTH_SESSION_COOKIE_NAME,
      secure: true as const,
      domain: env.BETTER_AUTH_COOKIE_DOMAIN,
      crossSubDomainEnabled: env.BETTER_AUTH_CROSS_SUBDOMAIN_COOKIES_ENABLED,
    },
  };
});
