import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { evaluateCampaign, evaluateRun } from '../lib/acceptance.mjs';
import { verifyReplay } from '../lib/replay.mjs';
import { replayMetric, replayWords } from '../k6/lib/replay.js';
import { createSummaryHandler } from '../k6/lib/summary.js';

const latency = { p95: 100, p99: 150 };
function purchase() {
  return {
    scenario: 'full-purchase',
    runId: 'test',
    thresholdFailures: [],
    latencyMs: { http: latency, checkout: latency, workflow: latency },
    throughput: {
      httpRequestsTotal: 100,
      started: 20,
      planned: 20,
      workflowIterationsTotal: 20,
      confirmedPurchases: 20,
      successfulCheckoutsTotal: 20,
    },
    outcomes: {
      checksPassRate: 1,
      workflowFailures: 0,
      unexpectedFailures: 0,
      droppedIterations: 0,
    },
  };
}
test('zero exit cannot mask an incomplete, slow or missing run', () => {
  const accepts = (s) => evaluateRun(s, 'full-purchase', 'test').passed;
  assert.ok(accepts(purchase()));
  assert.equal(accepts(null), false);
  for (const mutate of [
    (s) => (s.runId = 'stale'),
    (s) => s.throughput.confirmedPurchases--,
    (s) => s.throughput.started--,
    (s) => s.throughput.planned++,
    (s) => s.outcomes.droppedIterations++,
    (s) => s.outcomes.workflowFailures++,
    (s) => (s.latencyMs.checkout = { p95: 301, p99: 302 }),
    (s) => (s.latencyMs.http = { p95: 1, p99: 301 }),
    (s) => s.thresholdFailures.push('failed'),
    (s) => (s.latencyMs.workflow = null),
  ]) {
    const summary = purchase();
    mutate(summary);
    assert.equal(accepts(summary), false);
  }
});
test('warmup drops are separate from measured drops', () => {
  const handler = createSummaryHandler(
    {
      resultsDir: 'results',
      runId: 'test',
      measureDuration: '5s',
      timeUnit: '1s',
      rate: 2,
    },
    { hasWarmup: true },
  );
  const result = handler({
    metrics: {
      dropped_iterations: { values: { count: 9 } },
      'dropped_iterations{phase:warmup}': { values: { count: 8 } },
      'dropped_iterations{phase:measure}': { values: { count: 1 } },
    },
  });
  const { outcomes, throughput } = JSON.parse(
    result['results/test/k6-summary.json'],
  );
  assert.equal(outcomes.droppedIterations, 1);
  assert.equal(outcomes.warmupDroppedIterations, 8);
  assert.equal(throughput.planned, 10);
});
test('mandatory failure exits nonzero and exploratory overload still needs recovery', () => {
  const mod = new URL('../lib/acceptance.mjs', import.meta.url);
  const r = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    "import {requireAcceptance,evaluateCampaign} from '" +
      mod +
      "';requireAcceptance(evaluateCampaign({},{only:new Set(['smoke'])}))",
  ]);
  assert.equal(r.status, 1);
  assert.match(r.stderr.toString(), /Required checks failed/);
});
function overloadRun(scenario) {
  return {
    scenario,
    runId: 'test__' + scenario,
    passed: false,
    throughput: {
      httpRequestsTotal: 500,
      started: 100,
      workflowIterationsTotal: 98,
    },
    drainResult: { drained: true },
    invariantsPassed: true,
  };
}
const empties = [
  (r) => (r.throughput = {}),
  (r) => (r.throughput = null),
  (r) => (r.throughput.httpRequestsTotal = 0),
  (r) => (r.throughput.started = 0),
  (r) => (r.throughput.workflowIterationsTotal = 0),
  (r) => (r.throughput.workflowIterationsTotal = 101),
  (r) => (r.error = 'k6 crashed'),
];
test('spike acceptance requires executed traffic, drain and invariants', () => {
  const options = { only: new Set(['spike']) };
  const accepts = (spike) => evaluateCampaign({ spike }, options).passed;
  assert.ok(accepts(overloadRun('spike-commerce')));
  assert.equal(accepts(null), false);
  for (const mutate of [
    ...empties,
    (r) => (r.drainResult.drained = false),
    (r) => (r.drainResult = null),
    (r) => (r.invariantsPassed = false),
    (r) => (r.invariantsPassed = null),
  ]) {
    const spike = overloadRun('spike-commerce');
    mutate(spike);
    assert.equal(accepts(spike), false);
  }
});
test('stress acceptance requires six executed runs and write-path recovery', () => {
  const options = { only: new Set(['stress']) };
  const runs = () =>
    ['public-browse', 'public-browse', 'mixed-commerce', 'mixed-commerce']
      .concat(['single-store-checkout', 'single-store-checkout'])
      .map(overloadRun)
      .map((r) =>
        r.scenario === 'public-browse'
          ? { ...r, drainResult: null, invariantsPassed: null }
          : r,
      );
  const accepts = (stressBreakpoint) =>
    evaluateCampaign({ stressBreakpoint }, options).passed;
  assert.ok(accepts(runs()));
  assert.equal(accepts([]), false);
  assert.equal(accepts(runs().slice(1)), false);
  for (const index of [0, 2, 5]) {
    for (const mutate of empties) {
      const all = runs();
      mutate(all[index]);
      assert.equal(accepts(all), false);
    }
  }
  for (const mutate of [
    (r) => (r.drainResult = null),
    (r) => (r.invariantsPassed = null),
    (r) => (r.invariantsPassed = false),
  ]) {
    const all = runs();
    mutate(all[3]);
    assert.equal(accepts(all), false);
  }
  const browseBroken = runs();
  browseBroken[0].invariantsPassed = false;
  assert.equal(accepts(browseBroken), false);
});
test('two VUs returning different IDs fail even with one persistent row per case', async () => {
  const id = '10000000-0000-4000-8000-000000000001';
  const customers = Array.from({ length: 15 }, (_, i) => ({
    userId: String(i),
  }));
  const manifest = { customers, products: [{ id: 'product' }] };
  const metrics = {};
  const pool = {
    query: async (sql, [keys]) => ({
      rows: keys.map((key, i) => ({
        id,
        idempotency_key: key,
        customer_user_id: String(i),
        product_id: 'product',
        reserved_quantity: 1,
        status: 'held',
      })),
    }),
  };
  for (let slot = 0; slot < 15; slot++) {
    replayWords(id).forEach((value, word) => {
      metrics[replayMetric(slot, word)] = {
        values: { min: value, max: value },
      };
    });
  }
  const verify = () => verifyReplay(pool, { runId: 'test', manifest, metrics });
  assert.deepEqual(await verify(), []);
  metrics[replayMetric(0, 3)].values.max++;
  assert.equal((await verify()).length, 1);
  delete metrics[replayMetric(3, 2)];
  assert.equal((await verify()).length, 2);
});
