import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import mailConfig from './mail.config.js';

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('MAIL_TRANSPORT', undefined);
  vi.stubEnv('MAIL_FROM', undefined);
  vi.stubEnv('MAIL_DIRECTORY', undefined);
  vi.stubEnv('RESEND_API_KEY', undefined);
  vi.stubEnv('AWS_REGION', undefined);
});

afterEach(() => vi.unstubAllEnvs());

it('defaults development delivery to a local mailbox', () => {
  expect(mailConfig()).toMatchObject({
    transport: 'local',
    directory: 'var/mail',
  });
});

it.each(['production', 'staging'])('rejects local delivery in %s', (env) => {
  vi.stubEnv('NODE_ENV', env);

  expect(() => mailConfig()).toThrow(
    `Local mail delivery is not allowed in ${env}`,
  );
});

it.each(['production', 'staging'])(
  'rejects explicitly configured local delivery in %s',
  (env) => {
    vi.stubEnv('NODE_ENV', env);
    vi.stubEnv('MAIL_TRANSPORT', 'local');

    expect(() => mailConfig()).toThrow(
      `Local mail delivery is not allowed in ${env}`,
    );
  },
);

it('requires the Resend key only when that transport is selected', () => {
  vi.stubEnv('MAIL_TRANSPORT', 'resend');

  expect(() => mailConfig()).toThrow(
    'RESEND_API_KEY is required for Resend mail delivery.',
  );

  vi.stubEnv('RESEND_API_KEY', 'test-placeholder-key');

  expect(mailConfig().transport).toBe('resend');
});

it('rejects an empty Resend API key', () => {
  vi.stubEnv('MAIL_TRANSPORT', 'resend');
  vi.stubEnv('RESEND_API_KEY', '   ');

  expect(() => mailConfig()).toThrow(
    'RESEND_API_KEY is required for Resend mail delivery.',
  );
});

it.each(['production', 'staging'])(
  'requires an explicit sender in %s',
  (env) => {
    vi.stubEnv('NODE_ENV', env);
    vi.stubEnv('MAIL_TRANSPORT', 'resend');
    vi.stubEnv('RESEND_API_KEY', 'test-placeholder-key');

    expect(() => mailConfig()).toThrow(`MAIL_FROM is required in ${env}.`);

    vi.stubEnv('MAIL_FROM', 'accounts@example.com');

    expect(mailConfig().from).toBe('accounts@example.com');
  },
);

it('requires AWS_REGION when using SES', () => {
  vi.stubEnv('MAIL_TRANSPORT', 'ses');

  expect(() => mailConfig()).toThrow(
    'AWS_REGION is required for SES mail delivery.',
  );

  vi.stubEnv('AWS_REGION', 'eu-west-1');

  expect(mailConfig()).toMatchObject({
    transport: 'ses',
    region: 'eu-west-1',
  });
});

it('rejects an invalid AWS region', () => {
  vi.stubEnv('MAIL_TRANSPORT', 'ses');
  vi.stubEnv('AWS_REGION', 'invalid-region');

  expect(() => mailConfig()).toThrow('AWS_REGION must be a valid AWS region');
});

it.each([
  [
    'MAIL_TRANSPORT',
    'unknown',
    'MAIL_TRANSPORT must be one of: local, resend, ses.',
  ],
  ['MAIL_FROM', 'not-an-email', 'MAIL_FROM must be a valid email address.'],
  ['MAIL_DIRECTORY', '', 'MAIL_DIRECTORY must not be empty.'],
  [
    'NODE_ENV',
    'invalid',
    'NODE_ENV must be one of: development, test, staging, production.',
  ],
])('rejects invalid %s', (key, value, message) => {
  vi.stubEnv(key, value);

  expect(() => mailConfig()).toThrow(message);
});
