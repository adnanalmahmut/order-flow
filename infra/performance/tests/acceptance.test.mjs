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
  const spike = {
    passed: false,
    throughput: {},
    drainResult: { drained: true },
    invariantsPassed: true,
  };
  const options = { only: new Set(['spike']) };
  assert.ok(evaluateCampaign({ spike }, options).passed);
  spike.drainResult.drained = false;
  assert.equal(evaluateCampaign({ spike }, options).passed, false);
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
