import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  evaluateCampaign,
  evaluateRun,
  evaluateSpikeRecovery,
  evaluateStressEvidence,
  EXPECTED_STRESS_CASES,
} from '../lib/acceptance.mjs';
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
function overloadRun(scenario, rate = 15) {
  return {
    scenario,
    rate,
    runId: `test__${scenario}__${rate}`,
    passed: false,
    exitCode: 99,
    throughput: {
      httpRequestsTotal: 500,
      planned: 100,
      started: 100,
      workflowIterationsTotal: 98,
    },
    drainResult: { drained: true },
    invariantsPassed: true,
  };
}
function validSpikeRun(overrides = {}) {
  return {
    ...overloadRun('spike-commerce', 15),
    spikePhases: {
      baseRate: 15,
      peakRate: 90,
      baseline: {
        durationSeconds: 15,
        plannedWorkflows: 225,
        workflows: 225,
        workflowsPerSecond: 15,
        failures: 0,
        failureRate: 0,
        durationMs: { p50: 25, p95: 80 },
      },
      peak: {
        durationSeconds: 30,
        plannedWorkflows: 2700,
        workflows: 1800,
        workflowsPerSecond: 60,
        failures: 5,
        failureRate: 0.0028,
        durationMs: { p50: 180, p95: 900 },
      },
      recovery: {
        durationSeconds: 30,
        plannedWorkflows: 450,
        workflows: 450,
        workflowsPerSecond: 15,
        failures: 0,
        failureRate: 0,
        durationMs: { p50: 30, p95: 95 },
      },
    },
    ...overrides,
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
  (r) => (r.exitCode = 107),
];
test('spike acceptance requires executed traffic, baseline/peak/recovery metrics, drain and invariants', () => {
  const options = { only: new Set(['spike']) };
  const accepts = (spike) => evaluateCampaign({ spike }, options).passed;
  assert.ok(accepts(validSpikeRun()));
  assert.equal(accepts(null), false);
  // Single executed workflow without peak/recovery must fail.
  assert.equal(accepts(overloadRun('spike-commerce', 15)), false);
  for (const mutate of [
    ...empties,
    (r) => (r.drainResult.drained = false),
    (r) => (r.drainResult = null),
    (r) => (r.invariantsPassed = false),
    (r) => (r.invariantsPassed = null),
    (r) => (r.spikePhases = null),
    (r) => (r.spikePhases.peak.workflowsPerSecond = 15),
    (r) => (r.spikePhases.peak.workflows = 10),
    (r) => (r.spikePhases.recovery.workflowsPerSecond = 5),
    (r) => (r.spikePhases.recovery.failureRate = 0.25),
    (r) => (r.spikePhases.recovery.durationMs.p50 = 200),
    (r) => (r.spikePhases.recovery.durationMs.p50 = 600),
    (r) => (r.spikePhases.recovery.durationMs.p95 = 600),
    (r) => (r.spikePhases.recovery.durationMs.p95 = 2100),
    (r) => (r.spikePhases.recovery.durationMs.p50 = undefined),
  ]) {
    const spike = validSpikeRun();
    mutate(spike);
    assert.equal(accepts(spike), false);
    assert.equal(evaluateSpikeRecovery(spike).passed, false);
  }
  assert.ok(
    accepts(
      validSpikeRun({
        spikePhases: {
          ...validSpikeRun().spikePhases,
          baseline: {
            ...validSpikeRun().spikePhases.baseline,
            durationMs: { p50: 45, p95: 1300 },
          },
          recovery: {
            ...validSpikeRun().spikePhases.recovery,
            durationMs: { p50: 49, p95: 1400 },
          },
        },
      }),
    ),
  );
});
test('stress acceptance requires exact workload/rate matrix without duplicates and accepts exploratory threshold breaches', () => {
  const options = { only: new Set(['stress']) };
  const runs = () =>
    EXPECTED_STRESS_CASES.map((c) => {
      const r = overloadRun(c.scenario, c.rate);
      return c.write ? r : { ...r, drainResult: null, invariantsPassed: null };
    });
  const accepts = (stressBreakpoint) =>
    evaluateCampaign({ stressBreakpoint }, options).passed;
  assert.ok(accepts(runs()));
  assert.equal(accepts([]), false);
  assert.equal(accepts(runs().slice(1)), false);
  // Six copies of the same workload must be rejected.
  assert.equal(
    accepts(
      Array.from({ length: 6 }, (_, i) => ({
        ...overloadRun('public-browse', 250),
        runId: `dup-${i}`,
        drainResult: null,
        invariantsPassed: null,
      })),
    ),
    false,
  );
  // Duplicate workload/rate or mismatched rate must be rejected.
  const dupRate = runs();
  dupRate[1] = { ...overloadRun('public-browse', 250), runId: 'dup-rate', drainResult: null, invariantsPassed: null };
  assert.equal(evaluateStressEvidence(dupRate).passed, false);
  const wrongRate = runs();
  wrongRate[0].rate = 999;
  assert.equal(evaluateStressEvidence(wrongRate).passed, false);
  const dupRunId = runs();
  dupRunId[1].runId = dupRunId[0].runId;
  assert.equal(evaluateStressEvidence(dupRunId).passed, false);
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
