import { registerAs } from '@nestjs/config';
import { z } from 'zod';

const common = {
  NODE_ENV: z
    .enum(['development', 'test', 'staging', 'production'], {
      error: 'NODE_ENV must be one of: development, test, staging, production.',
    })
    .default('development'),

  MAIL_FROM: z
    .email({
      error: 'MAIL_FROM must be a valid email address.',
    })
    .optional(),
};

const schema = z.discriminatedUnion('MAIL_TRANSPORT', [
  z.object({
    ...common,
    MAIL_TRANSPORT: z.literal('local'),

    MAIL_DIRECTORY: z
      .string({
        error: 'MAIL_DIRECTORY must be a valid directory path.',
      })
      .trim()
      .min(1, {
        error: 'MAIL_DIRECTORY must not be empty.',
      })
      .default('var/mail'),
  }),

  z.object({
    ...common,
    MAIL_TRANSPORT: z.literal('resend'),

    RESEND_API_KEY: z
      .string({
        error: 'RESEND_API_KEY is required for Resend mail delivery.',
      })
      .trim()
      .min(1, {
        error: 'RESEND_API_KEY is required for Resend mail delivery.',
      }),
  }),

  z.object({
    ...common,
    MAIL_TRANSPORT: z.literal('ses'),

    AWS_REGION: z
      .string({
        error: 'AWS_REGION is required for SES mail delivery.',
      })
      .trim()
      .regex(/^[a-z]{2}(-[a-z]+)+-\d$/, {
        error: 'AWS_REGION must be a valid AWS region (e.g. eu-west-1).',
      }),
  }),
]);

export default registerAs('mail', () => {
  const env = schema.parse(
    {
      ...process.env,
      MAIL_TRANSPORT: process.env.MAIL_TRANSPORT ?? 'local',
    },
    {
      error: (issue) => {
        if (
          issue.code === 'invalid_union' &&
          issue.path?.[0] === 'MAIL_TRANSPORT'
        ) {
          return 'MAIL_TRANSPORT must be one of: local, resend, ses.';
        }

        return undefined;
      },
    },
  );

  if (env.NODE_ENV === 'production' || env.NODE_ENV === 'staging') {
    if (env.MAIL_TRANSPORT === 'local') {
      throw new Error(
        `Local mail delivery is not allowed in ${env.NODE_ENV}. ` +
          'Set MAIL_TRANSPORT to resend or ses.',
      );
    }

    if (!env.MAIL_FROM) {
      throw new Error(
        `MAIL_FROM is required in ${env.NODE_ENV}. ` +
          'Set a valid sender email address.',
      );
    }
  }

  const from = env.MAIL_FROM ?? 'no-reply@example.test';

  switch (env.MAIL_TRANSPORT) {
    case 'local':
      return {
        transport: env.MAIL_TRANSPORT,
        from,
        directory: env.MAIL_DIRECTORY,
      };

    case 'resend':
      return {
        transport: env.MAIL_TRANSPORT,
        from,
        resendApiKey: env.RESEND_API_KEY,
      };

    case 'ses':
      return {
        transport: env.MAIL_TRANSPORT,
        from,
        region: env.AWS_REGION,
      };
  }
});
