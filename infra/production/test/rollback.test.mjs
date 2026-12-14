import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('rollback uses the installed controller when an older release has no helpers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orderflow-rollback-'));
  const path = (name) => join(dir, name);
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const install = (name) =>
    copyFileSync(new URL('../' + name, import.meta.url), path(name));
  git('init', '-q', '-b', 'main', 'source');
  const commit = (name) => {
    git(
      '-C',
      'source',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.test',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '--allow-empty',
      '-qm',
      name,
    );
    return git('-C', 'source', 'rev-parse', 'HEAD');
  };
  const target = commit('earlier');
  const current = commit('current');
  git('clone', '-q', 'source', 'checkout');
  for (const name of ['state', 'deploy', 'database']) mkdirSync(path(name));
  install('deploy/deploy.sh');
  symlinkSync(path('deploy/deploy.sh'), path('controller'));
  const release = (revision, digit) =>
    `APP=example.test/app@sha256:${digit.repeat(64)}
MIGRATOR=example.test/migrator@sha256:${digit.repeat(64)}
REVISION=${revision}
DEPLOYED_AT=2026-01-01T00:00:00Z
`;
  writeFileSync(path('state/previous'), release(target, 'a'));
  writeFileSync(path('state/current'), release(current, 'b'));
  writeFileSync(
    path('config'),
    `ORDERFLOW_DEPLOY_ENVIRONMENT=rehearsal
ORDERFLOW_DEPLOY_ROOT="${path('checkout')}"
ORDERFLOW_DEPLOY_STATE_DIR="${path('state')}"
ORDERFLOW_APP_REPOSITORY=example.test/app
ORDERFLOW_MIGRATOR_REPOSITORY=example.test/migrator
ORDERFLOW_DEPLOY_PUBLIC_HOST=api.example.test
ORDERFLOW_DEPLOY_FETCH_SOURCE=true
ORDERFLOW_DEPLOY_TLS_WAIT_SECONDS=1
`,
    { mode: 0o600 },
  );
  writeFileSync(
    path('docker'),
    `#!/usr/bin/env bash
case "$*" in
  pull*) ;;
  "image inspect"*RepoDigests*) echo "\${!#}" ;;
  "image inspect"*) echo "${target}" ;;
  inspect*) echo healthy ;;
  compose*"migrate.mjs inspect") echo 'orderflow-migrations {"pending":0,"unknown":0}' ;;
  compose*" ps -q "*) echo service ;;
  compose*" up "*) echo "\${!#}" >> services ;;
  compose*" exec "*) ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  writeFileSync(path('curl'), '#!/bin/sh\necho probe >> probes\n', {
    mode: 0o700,
  });
  const rollback = () =>
    spawnSync('bash', [path('controller'), 'rollback', 'rehearsal'], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: dir + ':' + process.env.PATH,
        ORDERFLOW_DEPLOY_CONFIG: path('config'),
      },
    });

  const refused = rollback();
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /missing controller helper/);
  assert.equal(git('-C', 'checkout', 'rev-parse', 'HEAD'), current);
  install('deploy/wait-for-https.sh');
  const result = rollback();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git('-C', 'checkout', 'rev-parse', 'HEAD'), target);
  assert.equal(
    readFileSync(path('services'), 'utf8'),
    'api-1\napi-2\nworker-1\nworker-2\n',
  );
  assert.equal(readFileSync(path('probes'), 'utf8'), 'probe\n'.repeat(8));
  assert.match(
    readFileSync(path('state/current'), 'utf8'),
    new RegExp('REVISION=' + target),
  );
  assert.equal(
    readFileSync(path('state/rolled-back'), 'utf8'),
    release(current, 'b'),
  );
});
