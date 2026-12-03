import {
  constants,
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
} from 'node:fs';

const MAX_SECRET_BYTES = 8192;
const APP_SECRETS = [
  'BETTER_AUTH_SECRET',
  'DATABASE_URL',
  'RESEND_API_KEY',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
];

export function loadSecretFile(env, key) {
  const fileKey = `${key}_FILE`;
  const path = env[fileKey];
  if (path === undefined) return;
  if (env[key] !== undefined) {
    throw new Error(`Supply only one of ${key} or ${fileKey}`);
  }

  let descriptor;
  try {
    // Reject streams and devices before reading. Compose mounts a regular file.
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size === 0 || info.size > MAX_SECRET_BYTES) {
      throw new Error('Invalid file');
    }
    const value = readFileSync(descriptor, 'utf8').replace(/\r?\n$/, '');
    if (
      !value.trim() ||
      /[\r\n\0]/.test(value) ||
      Buffer.byteLength(value) > MAX_SECRET_BYTES
    ) {
      throw new Error('Invalid value');
    }
    env[key] = value;
    delete env[fileKey];
  } catch {
    throw new Error(`Expected a readable single-line secret in ${fileKey}`);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function loadRuntimeSecrets(env) {
  for (const key of APP_SECRETS) loadSecretFile(env, key);

  for (const [addressKey, passwordKey] of [
    ['REDIS_URL', 'REDIS_PASSWORD'],
    ['QUEUE_REDIS_URL', 'QUEUE_REDIS_PASSWORD'],
  ]) {
    loadSecretFile(env, passwordKey);
    if (env[passwordKey] === undefined) continue;
    const address = URL.parse(env[addressKey] ?? '');
    if (
      !address?.hostname ||
      !['redis:', 'rediss:'].includes(address.protocol) ||
      address.password
    ) {
      throw new Error(
        `Provide an uncredentialed ${addressKey} with ${passwordKey}_FILE`,
      );
    }
    address.username ||= 'default';
    address.password = env[passwordKey];
    env[addressKey] = address.href;
    delete env[passwordKey];
  }
}
