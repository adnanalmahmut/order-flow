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
  computeBusinessEffectsDelta,
  validateExperimentSpec,
} from '../lib/chaos.mjs';
import {
  assertChaosOptIn,
  assertSafeChaosQueuePrefix,
  assertSafeComposeProjectName,
  verifyContainerIdentity,
  verifyLiveRedisNamespace,
} from '../lib/safety.mjs';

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
