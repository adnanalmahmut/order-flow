import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const wrapper = fileURLToPath(
  new URL('../deploy/orderflow-deploy-ssh', import.meta.url),
);
const bin = mkdtempSync(join(tmpdir(), 'orderflow-deploy-ssh-'));
// The stub records the exact argv the wrapper would pass to sudo.
writeFileSync(join(bin, 'sudo'), '#!/bin/sh\nprintf "%s\\n" "$@"\n');
chmodSync(join(bin, 'sudo'), 0o755);

const digest = (name) => `ghcr.io/owner/orderflow-${name}@sha256:${'a'.repeat(64)}`;

function run(request) {
  return spawnSync('bash', [wrapper], {
    env: { PATH: `${bin}:/usr/bin:/bin`, SSH_ORIGINAL_COMMAND: request },
    encoding: 'utf8',
  });
}

test('passes validated deploy, rollback and status requests to the fixed sudo rule', () => {
  const deploy = run(`deploy production rolling ${digest('application')} ${digest('migrator')}`);
  assert.equal(deploy.status, 0);
  assert.deepEqual(deploy.stdout.trim().split('\n'), [
    '--non-interactive', '/usr/local/sbin/orderflow-deploy', 'deploy', 'production',
    'rolling', digest('application'), digest('migrator'),
  ]);
  assert.equal(run('rollback staging').stdout.trim().split('\n').at(-1), 'staging');
  assert.equal(run('status').status, 0);
});

test('rejects shell syntax, mutable tags and unknown actions', () => {
  for (const request of [
    '',
    'bash',
    'status; id',
    `deploy production rolling ghcr.io/owner/orderflow-application:latest ${digest('migrator')}`,
    `deploy production rolling ${digest('application')} ${digest('migrator')} && id`,
    `deploy production rolling $(id)@sha256:${'a'.repeat(64)} ${digest('migrator')}`,
    `deploy live rolling ${digest('application')} ${digest('migrator')}`,
    `deploy production yolo ${digest('application')} ${digest('migrator')}`,
    'rollback production\nstatus',
    `status ${'x'.repeat(600)}`,
  ]) {
    const result = run(request);
    assert.equal(result.status, 2, `rejected: ${JSON.stringify(request.slice(0, 80))}`);
    assert.equal(result.stdout, '');
  }
});
