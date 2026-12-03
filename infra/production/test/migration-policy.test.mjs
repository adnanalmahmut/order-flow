import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  classify,
  parsePolicy,
  policyProblems,
} from '../docker/migration-policy.mjs';

const api = fileURLToPath(new URL('../../../apps/api/', import.meta.url));
const base = '20260101000000_base';
const policy = (migrations = {}) =>
  parsePolicy(JSON.stringify({ baseline: base, migrations }));

test('every repository migration is classified for rolling deployment', () => {
  const folder = join(api, 'drizzle');
  const migrations = readdirSync(folder)
    .filter((name) => statSync(join(folder, name)).isDirectory())
    .sort();
  const repository = parsePolicy(
    readFileSync(join(api, 'migration-compatibility.json'), 'utf8'),
  );
  assert.deepEqual(policyProblems(repository, migrations), []);
});

test('classifies baseline, declared and undeclared migrations', () => {
  const declared = policy({
    '20260201000000_add_note': 'compatible',
    '20260301000000_drop_note': 'breaking',
  });
  assert.equal(classify(declared, '20251231000000_old'), 'baseline');
  assert.equal(classify(declared, base), 'baseline');
  assert.equal(classify(declared, '20260201000000_add_note'), 'compatible');
  assert.equal(classify(declared, '20260301000000_drop_note'), 'breaking');
  assert.equal(classify(declared, '20260401000000_unknown'), 'unclassified');
  assert.equal(classify(declared, 'not-a-migration'), 'unclassified');
});

test('reports unclassified, stale and baseline problems', () => {
  const declared = policy({ '20260301000000_removed': 'compatible' });
  assert.deepEqual(
    policyProblems(declared, [base, '20260201000000_new']),
    [
      '20260201000000_new has no compatibility classification',
      '20260301000000_removed is classified but missing',
    ],
  );
  assert.deepEqual(policyProblems(policy(), ['20251231000000_old']), [
    `baseline ${base} is not a migration`,
  ]);
});

test('rejects malformed policies', () => {
  for (const value of [
    {},
    { baseline: base },
    { baseline: 'x', migrations: {} },
    { baseline: base, migrations: [] },
    { baseline: base, migrations: {}, extra: true },
    { baseline: base, migrations: { '20260201000000_x': 'maybe' } },
    { baseline: base, migrations: { '20251231000000_old': 'compatible' } },
  ]) {
    assert.throws(() => parsePolicy(JSON.stringify(value)));
  }
});
