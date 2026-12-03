import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadRuntimeSecrets, loadSecretFile } from '../docker/secret-files.mjs';

function fixture(t, value) {
  const directory = mkdtempSync(join(tmpdir(), 'orderflow-secret-test-'));
  const file = join(directory, 'input');
  writeFileSync(file, value, { mode: 0o600 });
  t.after(() => {
    unlinkSync(file);
    rmdirSync(directory);
  });
  return file;
}

test('loads a mounted secret and removes its file locator from the environment', (t) => {
  const secret = randomBytes(32).toString('hex');
  const env = { BETTER_AUTH_SECRET_FILE: fixture(t, secret + '\r\n') };
  loadRuntimeSecrets(env);
  assert.ok(env.BETTER_AUTH_SECRET === secret);
  assert.equal(env.BETTER_AUTH_SECRET_FILE, undefined);
});

test('adds Redis credentials to an uncredentialed address', (t) => {
  const password = randomBytes(32).toString('hex');
  const env = {
    REDIS_URL: 'redis://app-redis:6379',
    REDIS_PASSWORD_FILE: fixture(t, password),
  };
  loadRuntimeSecrets(env);
  const address = new URL(env.REDIS_URL);
  assert.equal(address.hostname, 'app-redis');
  assert.equal(address.username, 'default');
  assert.ok(address.password === password);
});

test('rejects ambiguous credentials without echoing the supplied values', (t) => {
  const marker = randomBytes(24).toString('hex');
  assert.throws(
    () =>
      loadSecretFile(
        { DATABASE_URL: marker, DATABASE_URL_FILE: fixture(t, marker) },
        'DATABASE_URL',
      ),
    (error) =>
      error.message.includes('DATABASE_URL') && !error.message.includes(marker),
  );
  assert.throws(
    () =>
      loadRuntimeSecrets({
        REDIS_URL: `redis://default:${marker}@app-redis:6379`,
        REDIS_PASSWORD_FILE: fixture(t, marker),
      }),
    (error) =>
      error.message.includes('REDIS_URL') && !error.message.includes(marker),
  );
});

for (const [description, value] of [
  ['empty', ''],
  ['multiline', 'first\nsecond'],
  ['oversized', 'x'.repeat(8193)],
  ['null-containing', 'first\0second'],
]) {
  test(`rejects a secret file that is ${description}`, (t) => {
    const env = { MIGRATION_DATABASE_URL_FILE: fixture(t, value) };
    assert.throws(
      () => loadSecretFile(env, 'MIGRATION_DATABASE_URL'),
      /MIGRATION_DATABASE_URL_FILE/,
    );
  });
}

test('reports a missing secret file by variable name', () => {
  assert.throws(
    () =>
      loadSecretFile(
        { RESEND_API_KEY_FILE: '/run/secrets/no-such-file' },
        'RESEND_API_KEY',
      ),
    /RESEND_API_KEY_FILE/,
  );
});
