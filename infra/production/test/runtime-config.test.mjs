import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { validateRuntimeEnvironment } from '../docker/runtime-config.mjs';

const valid = {
  NODE_ENV: 'production',
  BETTER_AUTH_SECRET: randomBytes(32).toString('base64url'),
  BETTER_AUTH_URL: 'https://api.example.test',
  TRUSTED_ORIGINS: 'https://api.example.test,https://shop.example.test',
  DATABASE_URL: 'postgres://database.example.test/orderflow',
  REDIS_URL: 'redis://application-redis:6379',
  QUEUE_REDIS_URL: 'redis://queue-redis:6379',
  MAIL_TRANSPORT: 'resend',
  PAYMENTS_PROVIDER: 'disabled',
  OTEL_SDK_DISABLED: 'true',
};

test('accepts production and staging with explicit settings', () => {
  assert.doesNotThrow(() => validateRuntimeEnvironment(valid));
  assert.doesNotThrow(() =>
    validateRuntimeEnvironment({ ...valid, NODE_ENV: 'staging' }),
  );
});

for (const [name, value, expected = name] of [
  ['NODE_ENV', 'development'],
  ['TRUSTED_ORIGINS', 'https://api.example.test,http://shop.example.test'],
  ['BETTER_AUTH_URL', 'http://api.example.test'],
  ['BETTER_AUTH_SECRET', 'development-only-change-me-at-least-32-characters'],
  ['BETTER_AUTH_SECRET', 'x'.repeat(64)],
  ['DATABASE_URL', undefined],
  ['DATABASE_URL', 'https://database.example.test/orderflow'],
  ['QUEUE_REDIS_URL', undefined],
  ['QUEUE_REDIS_URL', 'rediss://user:example@application-redis:6379/1'],
  ['MAIL_TRANSPORT', 'local'],
  ['PAYMENTS_PROVIDER', 'simulated'],
  ['PAYMENTS_PROVIDER', undefined],
  ['OTEL_SDK_DISABLED', undefined],
  ['OTEL_SDK_DISABLED', 'false', 'OTEL_EXPORTER_OTLP_ENDPOINT'],
  ['LOG_PRETTY', 'true'],
  ['HTTP_TRUST_PROXY', 'true'],
]) {
  test(`rejects invalid or missing ${name}`, () => {
    assert.throws(
      () => validateRuntimeEnvironment({ ...valid, [name]: value }),
      {
        message: new RegExp(expected),
      },
    );
  });
}

test('reports configuration keys without the supplied values', () => {
  const marker = randomBytes(16).toString('hex');
  assert.throws(
    () => validateRuntimeEnvironment({ ...valid, QUEUE_REDIS_URL: marker }),
    (error) =>
      error.message.includes('QUEUE_REDIS_URL') &&
      !error.message.includes(marker),
  );
});

for (const deployment of ['production', 'staging']) {
  test(`requires a generated authentication secret in the ${deployment} example`, () => {
    const example = new URL(`../.env.${deployment}.example`, import.meta.url);
    const env = parseEnv(readFileSync(example, 'utf8'));
    assert.throws(() => validateRuntimeEnvironment(env), /BETTER_AUTH_SECRET/);
  });
}
