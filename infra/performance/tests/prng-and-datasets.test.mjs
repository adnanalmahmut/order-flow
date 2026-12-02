import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCatalogTitles,
  DATASET_PROFILES,
  getDatasetProfile,
} from '../fixtures/datasets.mjs';
import { createPrng } from '../fixtures/prng.mjs';

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('createPrng produces identical deterministic sequences for identical seeds', () => {
  const a = createPrng(20261202);
  const b = createPrng(20261202);
  const c = createPrng(99999);

  for (let i = 0; i < 25; i += 1) {
    assert.equal(a.nextUint32(), b.nextUint32());
    const uuidA = a.nextUuid();
    const uuidB = b.nextUuid();
    assert.equal(uuidA, uuidB);
    assert.match(uuidA, UUID_V4_RE);
  }

  assert.notEqual(a.nextUuid(), c.nextUuid());
});

test('all four required dataset profiles are defined with expected invariants', () => {
  assert.deepEqual(Object.keys(DATASET_PROFILES).sort(), [
    'flash-sale',
    'large-catalog',
    'smoke',
    'standard',
  ]);

  const smoke = getDatasetProfile('smoke');
  assert.ok(smoke.customers >= 10 && smoke.products >= 10);

  const standard = getDatasetProfile('standard');
  assert.ok(standard.products >= 200 && standard.historicalCheckouts >= 200);

  const large = getDatasetProfile('large-catalog');
  assert.ok(large.products >= 10_000 && large.historicalCheckouts >= 10_000);

  const flash = getDatasetProfile('flash-sale');
  assert.equal(flash.flashSaleStock, 100);
  assert.ok(flash.customers >= 1_000);
});

test('buildCatalogTitles produces non-empty deterministic product copy', () => {
  const prng1 = createPrng(42);
  const prng2 = createPrng(42);
  const first = buildCatalogTitles(prng1, 7);
  const second = buildCatalogTitles(prng2, 7);
  assert.deepEqual(first, second);
  assert.ok(first.name.length > 5);
  assert.ok(first.description.length > 20);
});
