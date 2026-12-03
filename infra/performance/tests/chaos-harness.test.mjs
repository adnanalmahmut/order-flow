import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  apiAbruptSingleFailureSpec,
  apiGracefulSingleFailureSpec,
  apiTotalOutageSpec,
} from '../experiments/api-process-failure.mjs';
import {
  combinedApiKillAndPaymentOutageSpec,
  combinedTelemetryCollectorOutageSpec,
  combinedWorkerKillAndPaymentAmbiguousSpec,
  combinedWorkerKillAndQueueFlushSpec,
} from '../experiments/combined-chaos.mjs';
import { postgresRestartRecoverySpec } from '../experiments/postgres-failure.mjs';
import {
  paymentSimAmbiguousMutationsSpec,
  paymentSimOutageRecoverySpec,
  paymentSimRestartRecoverySpec,
  paymentSimSlowDegradationSpec,
} from '../experiments/payment-resilience.mjs';
import {
  appRedisOutageSpec,
  queueRedisDataLossSpec,
  queueRedisOutageSpec,
} from '../experiments/redis-failure.mjs';
import { smokeWorkerRestartSpec } from '../experiments/smoke-worker-restart.mjs';
import {
  workerAbruptSingleFailureSpec,
  workerGracefulSingleFailureSpec,
  workerTotalOutageSpec,
} from '../experiments/worker-process-failure.mjs';
import {
  acquireExperimentLock,
  bucketK6TimelineEvents,
  computeBusinessEffectsDelta,
  evaluateWorkloadAcceptance,
  validateExperimentSpec,
  verifyTrackedCheckoutsWithPool,
} from '../lib/chaos.mjs';
import {
  assertChaosOptIn,
  assertSafeChaosQueuePrefix,
  assertSafeComposeProjectName,
  assertSafeRestoreDatabaseName,
  verifyContainerIdentity,
  verifyLiveRedisNamespace,
} from '../lib/safety.mjs';
import { runPgBackupRestoreDrill } from '../scripts/pg-backup-restore-drill.mjs';
import { validateEnduranceArgs } from '../scripts/run-endurance-chaos.mjs';

test('assertChaosOptIn fails closed without explicit isolated + destructive + chaos flags', () => {
  assert.throws(
    () =>
      assertChaosOptIn({
        ORDERFLOW_PERF_ENV: 'isolated',
        ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
      }),
    /ORDERFLOW_CHAOS_ALLOW/,
  );
  assert.throws(
    () =>
      assertChaosOptIn({
        ORDERFLOW_PERF_ENV: 'development',
        ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
        ORDERFLOW_CHAOS_ALLOW: 'true',
      }),
    /ORDERFLOW_PERF_ENV/,
  );
  assert.doesNotThrow(() =>
    assertChaosOptIn({
      ORDERFLOW_PERF_ENV: 'isolated',
      ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
      ORDERFLOW_CHAOS_ALLOW: 'true',
    }),
  );
});

test('assertSafeComposeProjectName and assertSafeChaosQueuePrefix reject dev/unrelated targets', () => {
  assert.throws(
    () => assertSafeComposeProjectName('orderflow'),
    /approved isolated chaos project/,
  );
  assert.throws(
    () => assertSafeComposeProjectName('birzeka-platform-development'),
    /approved isolated chaos project/,
  );
  assert.equal(
    assertSafeComposeProjectName('orderflow-performance'),
    'orderflow-performance',
  );

  assert.throws(
    () => assertSafeChaosQueuePrefix('orderflow-q'),
    /approved isolated chaos namespace/,
  );
  assert.throws(
    () => assertSafeChaosQueuePrefix('bull'),
    /approved isolated chaos namespace/,
  );
  assert.equal(
    assertSafeChaosQueuePrefix('orderflow_perf_q'),
    'orderflow_perf_q',
  );
});

test('verifyContainerIdentity enforces Compose labels, service allowlist, and isolated env vars', () => {
  const validEntry = {
    Name: '/orderflow-performance-perf-worker-1',
    Config: {
      Labels: {
        'com.docker.compose.project': 'orderflow-performance',
        'com.docker.compose.service': 'perf-worker',
      },
      Env: [
        'QUEUE_PREFIX=orderflow_perf_q',
        'PAYMENTS_SIMULATED_SCOPE=sim_perf',
        'DATABASE_URL=postgresql://perf_user:pw@perf-postgres:5432/order_flow_perf',
      ],
    },
  };

  assert.deepEqual(
    verifyContainerIdentity(validEntry, {
      expectedProject: 'orderflow-performance',
      expectedService: 'perf-worker',
      expectedQueuePrefix: 'orderflow_perf_q',
      expectedSimScope: 'sim_perf',
      expectedDbName: 'order_flow_perf',
    }),
    {
      name: 'orderflow-performance-perf-worker-1',
      project: 'orderflow-performance',
      service: 'perf-worker',
    },
  );

  assert.throws(
    () =>
      verifyContainerIdentity(
        {
          ...validEntry,
          Config: {
            ...validEntry.Config,
            Labels: {
              'com.docker.compose.project': 'orderflow-dev',
              'com.docker.compose.service': 'perf-worker',
            },
          },
        },
        {
          expectedProject: 'orderflow-performance',
          expectedService: 'perf-worker',
        },
      ),
    /Compose project/,
  );

  assert.throws(
    () =>
      verifyContainerIdentity(
        {
          ...validEntry,
          Config: {
            ...validEntry.Config,
            Env: ['QUEUE_PREFIX=orderflow-q'],
          },
        },
        {
          expectedProject: 'orderflow-performance',
          expectedService: 'perf-worker',
          expectedQueuePrefix: 'orderflow_perf_q',
        },
      ),
    /QUEUE_PREFIX/,
  );

  assert.throws(
    () =>
      verifyContainerIdentity(
        {
          ...validEntry,
          Config: {
            ...validEntry.Config,
            Env: ['DATABASE_URL=postgresql://postgres:postgres@localhost:5432/order_flow'],
          },
        },
        {
          expectedProject: 'orderflow-performance',
          expectedService: 'perf-worker',
          expectedDbName: 'order_flow_perf',
        },
      ),
    /DATABASE_URL/,
  );
});

test('verifyLiveRedisNamespace rejects foreign bull or dev queue keys', async () => {
  await assert.rejects(
    () =>
      verifyLiveRedisNamespace(
        {
          ping: async () => 'PONG',
          scan: async (_cursor, _m, pattern) =>
            pattern === 'orderflow-q:*'
              ? ['0', ['orderflow-q:commerce-events:id']]
              : ['0', []],
        },
        'orderflow_perf_q',
      ),
    /development queue key/,
  );

  const ok = await verifyLiveRedisNamespace(
    {
      ping: async () => 'PONG',
      scan: async (_cursor, _m, pattern) =>
        pattern === 'orderflow_perf_q:*'
          ? ['0', ['orderflow_perf_q:commerce-events:id']]
          : ['0', []],
    },
    'orderflow_perf_q',
  );
  assert.equal(ok.matchedPrefixKeys, 1);
});

test('validateExperimentSpec validates required fields and accepts all Stage 01 & Stage 02 specs', () => {
  for (const spec of [
    smokeWorkerRestartSpec,
    apiGracefulSingleFailureSpec,
    apiAbruptSingleFailureSpec,
    apiTotalOutageSpec,
    workerGracefulSingleFailureSpec,
    workerAbruptSingleFailureSpec,
    workerTotalOutageSpec,
    queueRedisOutageSpec,
    queueRedisDataLossSpec,
    appRedisOutageSpec,
    postgresRestartRecoverySpec,
    paymentSimOutageRecoverySpec,
    paymentSimAmbiguousMutationsSpec,
    paymentSimSlowDegradationSpec,
    paymentSimRestartRecoverySpec,
    combinedWorkerKillAndQueueFlushSpec,
    combinedApiKillAndPaymentOutageSpec,
    combinedWorkerKillAndPaymentAmbiguousSpec,
    combinedTelemetryCollectorOutageSpec,
  ]) {
    assert.doesNotThrow(() => validateExperimentSpec(spec), spec.id);
  }
  assert.throws(
    () => validateExperimentSpec({ ...smokeWorkerRestartSpec, hypothesis: '' }),
    /missing required field "hypothesis"/,
  );
  assert.throws(
    () =>
      validateExperimentSpec({
        ...smokeWorkerRestartSpec,
        recoveryDeadlineMs: 0,
      }),
    /recoveryDeadlineMs must be > 0/,
  );
});

test('acquireExperimentLock prevents overlapping destructive experiments and cleans stale locks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chaos-lock-test-'));
  try {
    const release1 = acquireExperimentLock(dir, 'exp-1');
    assert.throws(
      () => acquireExperimentLock(dir, 'exp-2'),
      /overlapping chaos experiment blocked/,
    );
    release1();

    // Dead PID lock is automatically treated as stale and replaced.
    writeFileSync(
      join(dir, '.chaos-experiment.lock'),
      JSON.stringify({ experimentId: 'crashed', pid: 999999 }),
    );
    const release2 = acquireExperimentLock(dir, 'exp-3');
    release2();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeBusinessEffectsDelta reports committed deltas, technical recovery attempts, and zero lost/duplicate effects', () => {
  const res = computeBusinessEffectsDelta(
    {
      checkouts_confirmed: 5,
      outbox_total: 10,
      outbox_dispatch_attempts: 10,
      outbox_process_attempts: 0,
      outbox_retried_deliveries: 0,
      payment_op_attempts: 2,
      provider_event_attempts: 1,
    },
    {
      checkouts_confirmed: 12,
      outbox_total: 20,
      outbox_dispatch_attempts: 23,
      outbox_process_attempts: 2,
      outbox_retried_deliveries: 2,
      payment_op_attempts: 5,
      provider_event_attempts: 1,
    },
    { intentsCount: 5, refundsCount: 0, calls: { createIntent: 5, retrieveIntent: 0, cancelIntent: 0, createRefund: 0, retrieveRefund: 0 } },
    { intentsCount: 12, refundsCount: 0, calls: { createIntent: 12, retrieveIntent: 2, cancelIntent: 0, createRefund: 0, retrieveRefund: 0 } },
    { checks: {} },
  );

  assert.equal(res.delta.checkouts_confirmed, 7);
  assert.equal(res.technicalRecoveryAttempts.outboxExtraDispatchAttempts, 3);
  assert.equal(res.technicalRecoveryAttempts.outboxProcessAttempts, 2);
  assert.equal(res.technicalRecoveryAttempts.paymentOpAttempts, 3);
  assert.equal(res.lostOrDuplicateEffects.duplicatePaymentsPerCheckout, 0);
});

test('validateExperimentSpec rejects deprecated allowWorkloadErrorsDuringFault and invalid workloadPolicy', () => {
  assert.throws(
    () =>
      validateExperimentSpec({
        ...apiGracefulSingleFailureSpec,
        fault: {
          ...apiGracefulSingleFailureSpec.fault,
          allowWorkloadErrorsDuringFault: true,
        },
      }),
    /deprecated fault\.allowWorkloadErrorsDuringFault/,
  );

  assert.throws(
    () =>
      validateExperimentSpec({
        ...apiGracefulSingleFailureSpec,
        workloadPolicy: { mode: 'allow_expected_during_disruption' },
      }),
    /allowedFailureKinds/,
  );
});

function buildPoint(metric, value, timeMs, tags = {}) {
  return JSON.stringify({
    type: 'Point',
    metric,
    data: { time: new Date(timeMs).toISOString(), value, tags },
  });
}

test('bucketK6TimelineEvents and evaluateWorkloadAcceptance fail closed on setup, preFault, postRecovery, disallowed fault errors, and non-overlapping faults', () => {
  const baseMs = Date.parse('2026-12-03T00:00:00.000Z');
  const windows = {
    setupCompletedAtMs: baseMs + 1_000,
    faultStartAtMs: baseMs + 5_000,
    faultRemovedAtMs: baseMs + 8_000,
    disruptionEndAtMs: baseMs + 10_000,
  };

  const healthyLines = [
    buildPoint('http_reqs', 1, baseMs + 500, { traffic_class: 'setup', phase: 'setup' }),
    ...Array.from({ length: 10 }, (_, i) =>
      buildPoint('http_reqs', 1, baseMs + 2_000 + i * 200, { traffic_class: 'app', phase: 'measure' }),
    ),
    ...Array.from({ length: 6 }, (_, i) =>
      buildPoint('http_reqs', 1, baseMs + 5_500 + i * 300, { traffic_class: 'app', phase: 'measure' }),
    ),
    buildPoint('orderflow_unexpected_failures_total', 1, baseMs + 6_000, {
      traffic_class: 'app',
      phase: 'measure',
      kind: 'http_502',
      route: 'GET /api/v1/products',
    }),
    ...Array.from({ length: 10 }, (_, i) =>
      buildPoint('http_reqs', 1, baseMs + 11_000 + i * 200, { traffic_class: 'app', phase: 'measure' }),
    ),
    buildPoint('orderflow_workflow_iterations_total', 1, baseMs + 12_000, { outcome: 'browse' }),
    buildPoint('orderflow_workflow_iterations_total', 1, baseMs + 12_500, { outcome: 'checkout' }),
    buildPoint('orderflow_workflow_iterations_total', 1, baseMs + 13_000, { outcome: 'checkout' }),
  ];

  const healthyResult = { report: { exitCode: 99, k6Summary: { ok: true } } };
  const validTimeline = bucketK6TimelineEvents(healthyLines.join('\n'), windows);
  const passEval = evaluateWorkloadAcceptance(
    apiGracefulSingleFailureSpec,
    healthyResult,
    validTimeline,
  );
  assert.equal(passEval.passed, true);

  // 1. Setup error must fail even for allow_expected_during_disruption
  const setupFailTimeline = bucketK6TimelineEvents(
    [
      ...healthyLines,
      buildPoint('orderflow_unexpected_failures_total', 1, baseMs + 400, {
        traffic_class: 'setup',
        phase: 'setup',
        kind: 'http_500',
        route: 'POST /api/auth/sign-in/email',
      }),
    ].join('\n'),
    windows,
  );
  const setupFail = evaluateWorkloadAcceptance(
    apiGracefulSingleFailureSpec,
    healthyResult,
    setupFailTimeline,
  );
  assert.equal(setupFail.passed, false);
  assert.ok(setupFail.failures.some((f) => f.includes('setup_failures')));

  // 2. Pre-fault error must fail even when disruption policy allows errors during fault
  const preFaultFail = evaluateWorkloadAcceptance(
    apiGracefulSingleFailureSpec,
    healthyResult,
    bucketK6TimelineEvents(
      [
        ...healthyLines,
        buildPoint('orderflow_unexpected_failures_total', 1, baseMs + 3_000, {
          traffic_class: 'app',
          phase: 'measure',
          kind: 'http_502',
          route: 'GET /api/v1/products',
        }),
      ].join('\n'),
      windows,
    ),
  );
  assert.equal(preFaultFail.passed, false);
  assert.ok(preFaultFail.failures.some((f) => f.includes('prefault_workload_failures')));

  // 3. Post-recovery error must fail
  const postFail = evaluateWorkloadAcceptance(
    apiGracefulSingleFailureSpec,
    healthyResult,
    bucketK6TimelineEvents(
      [
        ...healthyLines,
        buildPoint('orderflow_unexpected_failures_total', 1, baseMs + 13_500, {
          traffic_class: 'app',
          phase: 'measure',
          kind: 'http_502',
          route: 'GET /api/v1/products',
        }),
      ].join('\n'),
      windows,
    ),
  );
  assert.equal(postFail.passed, false);
  assert.ok(postFail.failures.some((f) => f.includes('post_recovery_workload_failures')));

  // 4. Disallowed error kind/route during fault must fail
  const wrongKind = evaluateWorkloadAcceptance(
    paymentSimOutageRecoverySpec,
    healthyResult,
    bucketK6TimelineEvents(
      [
        ...healthyLines,
        buildPoint('orderflow_unexpected_failures_total', 1, baseMs + 6_100, {
          traffic_class: 'app',
          phase: 'measure',
          kind: 'http_404',
          route: 'GET /api/v1/products',
        }),
      ].join('\n'),
      windows,
    ),
  );
  assert.equal(wrongKind.passed, false);
  assert.ok(wrongKind.failures.some((f) => f.includes('disallowed_fault_active_failure')));

  // 5. Non-overlapping fault (no traffic during faultActive window) must fail
  const noOverlapLines = healthyLines.filter((l) => {
    const t = Date.parse(JSON.parse(l).data.time);
    return t < windows.faultStartAtMs || t > windows.disruptionEndAtMs;
  });
  const noOverlap = evaluateWorkloadAcceptance(
    apiGracefulSingleFailureSpec,
    { report: { exitCode: 0, k6Summary: { ok: true } } },
    bucketK6TimelineEvents(noOverlapLines.join('\n'), windows),
  );
  assert.equal(noOverlap.passed, false);
  assert.ok(noOverlap.failures.some((f) => f.includes('fault_did_not_overlap_traffic')));

  // 6. Missing workload execution or missing post-recovery workflows must fail
  const missingWorkload = evaluateWorkloadAcceptance(
    apiGracefulSingleFailureSpec,
    null,
    validTimeline,
  );
  assert.equal(missingWorkload.passed, false);
  assert.ok(missingWorkload.failures.includes('missing_workload_execution'));

  // 7. Async recovery window permits worker-poll lag inside breaker cooldown,
  //    but rejects workflow errors AFTER asyncRecoveryEndAtMs
  const asyncWindows = {
    setupCompletedAtMs: baseMs + 1_000,
    faultStartAtMs: baseMs + 5_000,
    faultRemovedAtMs: baseMs + 8_000,
    disruptionEndAtMs: baseMs + 10_000,
    asyncRecoveryEndAtMs: baseMs + 20_000,
  };
  const postAsyncErrLines = [
    ...healthyLines,
    buildPoint('orderflow_workflow_iterations_total', 1, baseMs + 15_000, { outcome: 'error' }),
    buildPoint('orderflow_workflow_iterations_total', 1, baseMs + 22_000, { outcome: 'error' }),
  ];
  const asyncFailEval = evaluateWorkloadAcceptance(
    {
      ...apiGracefulSingleFailureSpec,
      workloadPolicy: {
        ...apiGracefulSingleFailureSpec.workloadPolicy,
        asyncRecoveryWindowMs: 15_000,
        minPostRecoveryWorkflows: 1,
      },
    },
    healthyResult,
    bucketK6TimelineEvents(postAsyncErrLines.join('\n'), asyncWindows),
  );
  assert.equal(asyncFailEval.passed, false);
  assert.ok(asyncFailEval.failures.some((f) => f.includes('post_recovery_workflow_errors=1')));
});

test('verifyTrackedCheckoutsWithPool detects missing or altered acknowledged pre-fault checkouts', async () => {
  const res = await verifyTrackedCheckoutsWithPool(
    {
      async query() {
        return {
          rows: [
            {
              id: 'chk-1',
              customer_user_id: 'cust-1',
              idempotency_key: 'idem-1',
              status: 'confirmed',
              total_amount_minor: 999,
              currency: 'USD',
              item_count: 1,
              reservation_count: 1,
            },
          ],
        };
      },
    },
    [
      {
        checkoutId: 'chk-1',
        customerUserId: 'cust-1',
        idempotencyKey: 'idem-1',
        totalAmountMinor: 1500,
        currency: 'USD',
      },
      {
        checkoutId: 'chk-missing',
        customerUserId: 'cust-2',
        idempotencyKey: 'idem-2',
        totalAmountMinor: 1000,
        currency: 'USD',
      },
    ],
  );
  assert.equal(res.passed, false);
  assert.ok(res.failures.includes('tracked_checkout_amount_mismatch=chk-1'));
  assert.ok(res.failures.includes('tracked_checkout_missing=chk-missing'));
});

test('pg backup/restore drill safety fails closed on invalid targets, failed identity, and pre-existing DBs without running DROP or rm', async () => {
  assert.throws(
    () => assertSafeRestoreDatabaseName('order_flow', 'order_flow_restore_drill_1'),
    /unexpected source DB/,
  );
  assert.throws(
    () => assertSafeRestoreDatabaseName('order_flow_perf', 'order_flow_perf'),
    /invalid isolated restore DB name/,
  );

  const queriesExecuted = [];
  const execCalls = [];
  const baseEnvOverrides = {
    ORDERFLOW_PERF_ENV: 'isolated',
    ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
    ORDERFLOW_CHAOS_ALLOW: 'true',
    PERF_DATABASE_URL: 'postgresql://perf_user:pw@127.0.0.1:55432/order_flow_perf',
  };

  // Case 1: Identity check fails -> ZERO SQL DROP and ZERO docker rm
  await assert.rejects(
    () =>
      runPgBackupRestoreDrill({
        envOverrides: baseEnvOverrides,
        deps: {
          Pool: class {
            async query(sql) {
              queriesExecuted.push(sql);
              return { rows: [] };
            }
            async end() {}
          },
          verifyLiveDatabaseIdentity: async () => {
            throw new Error('Fail-closed: identity marker mismatch');
          },
          verifyLiveComposeTargets: () => [],
          execBounded: (_cmd, args) => {
            execCalls.push(args);
          },
        },
      }),
    /identity marker mismatch/,
  );
  assert.equal(
    queriesExecuted.some((q) => /DROP DATABASE/i.test(q)),
    false,
  );
  assert.equal(execCalls.length, 0);

  // Case 2: Pre-existing restore DB -> throws without executing DROP DATABASE
  queriesExecuted.length = 0;
  await assert.rejects(
    () =>
      runPgBackupRestoreDrill({
        envOverrides: baseEnvOverrides,
        restoreDbName: 'order_flow_perf_restore_drill_existing_123',
        deps: {
          Pool: class {
            async query(sql) {
              queriesExecuted.push(sql);
              if (sql.includes('FROM pg_database')) {
                return { rows: [{ '?column?': 1 }] };
              }
              return { rows: [] };
            }
            async end() {}
          },
          verifyLiveDatabaseIdentity: async () => ({ ok: true }),
          verifyLiveComposeTargets: () => [],
          execBounded: (_cmd, args) => {
            execCalls.push(args);
          },
        },
      }),
    /already exists/,
  );
  assert.equal(
    queriesExecuted.some((q) => /DROP DATABASE/i.test(q)),
    false,
  );
  assert.equal(execCalls.length, 0);

  // Case 3: Concurrent operation lock blocks backup/restore drill
  const { REPO_ROOT } = await import('../lib/env.mjs');
  const { resolve } = await import('node:path');
  const release = acquireExperimentLock(resolve(REPO_ROOT, '.perf-results'), 'active-other-op');
  try {
    await assert.rejects(
      () =>
        runPgBackupRestoreDrill({
          envOverrides: baseEnvOverrides,
          deps: {
            Pool: class {
              async query() { return { rows: [] }; }
              async end() {}
            },
            verifyLiveDatabaseIdentity: async () => ({ ok: true }),
            verifyLiveComposeTargets: () => [],
          },
        }),
      /overlapping/,
    );
  } finally {
    release();
  }
});

test('validateEnduranceArgs validates mode, duration, maxCycles, and dataset defaults', () => {
  assert.deepEqual(validateEnduranceArgs({}), {
    mode: 'persistent',
    durationMinutes: 60,
    maxCycles: null,
    dataset: 'standard',
  });
  assert.deepEqual(validateEnduranceArgs({ mode: 'independent', durationMinutes: 10 }), {
    mode: 'independent',
    durationMinutes: 10,
    maxCycles: null,
    dataset: 'smoke',
  });
  assert.throws(() => validateEnduranceArgs({ durationMinutes: 0 }), /between 1 and 240/);
  assert.throws(() => validateEnduranceArgs({ durationMinutes: Number.NaN }), /between 1 and 240/);
  assert.throws(() => validateEnduranceArgs({ mode: 'broken' }), /invalid endurance mode/);
  assert.throws(() => validateEnduranceArgs({ maxCycles: 0 }), /integer between 1 and 500/);
});
