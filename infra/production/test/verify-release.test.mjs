import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyRelease } from '../deploy/verify-release.mjs';

const repository = 'Owner/order-flow';
const revision = 'a'.repeat(40);
const application = `ghcr.io/owner/orderflow-application@sha256:${'1'.repeat(64)}`;
const migrator = `ghcr.io/owner/orderflow-migrator@sha256:${'2'.repeat(64)}`;
const run = () => ({
  id: 42,
  run_attempt: 1,
  path: '.github/workflows/release.yml',
  event: 'push',
  status: 'completed',
  conclusion: 'success',
  head_sha: revision,
  repository: { full_name: repository },
  head_repository: { full_name: repository },
});
const manifest = () => ({
  version: 'v1.0.0',
  revision,
  application,
  migrator,
  attested: false,
  run_id: 42,
  run_attempt: 1,
});
const verify = (changes = {}) =>
  verifyRelease({
    run: { ...run(), ...changes.run },
    manifest: { ...manifest(), ...changes.manifest },
    repository,
    application: changes.application ?? application,
    migrator: changes.migrator ?? migrator,
  });

test('accepts the exact pair from a successful release run', () => {
  assert.deepEqual(verify(), []);
});

test('rejects failed, foreign or untrusted runs', () => {
  assert.match(verify({ run: { conclusion: 'failure' } }).join(), /did not succeed/);
  assert.match(verify({ run: { status: 'in_progress' } }).join(), /did not succeed/);
  assert.match(verify({ run: { path: '.github/workflows/ci.yml' } }).join(), /release workflow/);
  assert.match(verify({ run: { event: 'pull_request' } }).join(), /event/);
  assert.match(
    verify({ run: { head_repository: { full_name: 'fork/order-flow' } } }).join(),
    /fork/,
  );
  assert.match(
    verify({ run: { repository: { full_name: 'other/order-flow' } } }).join(),
    /another repository/,
  );
});

test('rejects mismatched revisions, runs and mixed or unapproved images', () => {
  assert.match(verify({ manifest: { revision: 'b'.repeat(40) } }).join(), /revision/);
  assert.match(verify({ manifest: { run_id: 41 } }).join(), /another run/);
  assert.match(verify({ manifest: { run_attempt: 2 } }).join(), /another run attempt/);
  const otherMigrator = `ghcr.io/owner/orderflow-migrator@sha256:${'3'.repeat(64)}`;
  assert.match(verify({ migrator: otherMigrator }).join(), /migrator digest is not in this release/);
  const tagged = 'ghcr.io/owner/orderflow-application:latest';
  assert.match(verify({ application: tagged }).join(), /application digest/);
  const foreign = `ghcr.io/attacker/orderflow-application@sha256:${'1'.repeat(64)}`;
  assert.match(
    verify({ manifest: { application: foreign }, application: foreign }).join(),
    /not an approved repository digest/,
  );
  assert.match(verify({ manifest: { extra: true } }).join(), /unexpected fields/);
});
