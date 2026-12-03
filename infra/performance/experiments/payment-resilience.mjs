import { execFileSync } from 'node:child_process';
import { REPO_ROOT } from '../lib/env.mjs';
import {
  createChaosK6WorkloadStarter,
  runChaosExperiment,
} from '../lib/chaos.mjs';

function composeExec(composeArgs, env, args) {
  execFileSync('docker', [...composeArgs, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
}

async function simPost(env, path, body) {
  const res = await fetch(`${env.PERF_SIMULATOR_URL.replace(/\/+$/, '')}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(
      `Simulator POST ${path} failed (${res.status}): ${await res.text()}`,
    );
  }
  return res.json();
}

async function waitForSimulatorHealthy(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url.replace(/\/+$/, '')}/health`, {
        headers: { connection: 'close' },
      });
      if (res.ok) return;
    } catch {
      // Waiting for restarted simulator container.
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for simulator /health within ${timeoutMs}ms`);
}

export const paymentSimOutageRecoverySpec = {
  id: 'payment-sim-outage-recovery',
  hypothesis:
    'Sustained 503 unavailability from the payment simulator causes workers/API to fail boundedly and trip protection without partial DB corruption; clearing the outage restores normal checkout confirmations and reconciles all eligible work cleanly with 1-to-1 PostgreSQL-to-simulator parity.',
  topology: {
    apiReplicas: 2,
    workerReplicas: 2,
    separateQueueRedis: true,
    observability: false,
  },
  dataset: { profile: 'smoke', seed: 20261203, seedOnStart: true },
  workload: {
    scenario: 'full-purchase',
    rate: 1,
    warmupDuration: '2s',
    measureDuration: '46s',
    vus: 10,
    maxVUs: 19,
    extraEnv: { PERF_CONFIRM_POLL_ATTEMPTS: '16' },
  },
  workloadPolicy: {
    mode: 'allow_expected_during_disruption',
    allowedFailureKinds: ['http_503', 'http_502', 'http_504', 'network_error'],
    allowedFailureRoutes: ['POST /api/v1/checkouts/:checkoutId/payment'],
    inFlightDrainGraceMs: 2_500,
    asyncRecoveryWindowMs: 38_000,
    allowDroppedIterationsDuringFault: false,
    minPreFaultRequests: 5,
    minFaultActiveRequests: 3,
    minPostRecoveryRequests: 8,
    minPostRecoveryWorkflows: 3,
  },
  target: {
    component: 'perf-payment-sim',
    services: [
      'perf-payment-sim',
      'perf-api',
      'perf-worker',
      'perf-postgres',
      'perf-redis',
      'perf-queue-redis',
    ],
  },
  fault: {
    kind: 'payment_provider_outage_503',
    preFaultDelayMs: 4_500,
    durationMs: 3_500,
    description:
      'Inject sticky HTTP 503 PROVIDER_UNAVAILABLE across all simulator routes under full-purchase traffic, then clear.',
  },
  expectedDegradedBehavior:
    'Payment initiation/reconciliation returns transient 503 errors; no partial orders or duplicate intents are created.',
  recoveryAction: 'Clear simulator faults and let reconciler drain pending/uncertain operations.',
  recoveryDeadlineMs: 75_000,
  invariantChecks: {
    allowOrphanedSimulatorObjects: false,
    financialAudit: true,
    strictFinalReconciliation: true,
  },
  expectedTerminals: {
    outboxDeadLettered: 0,
    paymentsReviewRequired: 0,
    paymentOpsReview: 0,
    providerEventsReview: 0,
    providerEventsExhausted: 0,
    refundsUnresolvedFailed: 0,
    refundsReviewBlocked: 0,
  },
  cleanup: 'Clear all simulator fault plans and reset latency to default.',
};

export const paymentSimAmbiguousMutationsSpec = {
  ...paymentSimOutageRecoverySpec,
  id: 'payment-sim-ambiguous-mutations',
  hypothesis:
    'Deterministic timeout_after and socket drop_after faults on create_intent and transient retrieve failures converge cleanly via stable idempotency keys without duplicate provider intents or refunds.',
  workloadPolicy: {
    ...paymentSimOutageRecoverySpec.workloadPolicy,
    allowedFailureKinds: ['http_503', 'http_502', 'http_504', 'network_error'],
    allowedFailureRoutes: ['POST /api/v1/checkouts/:checkoutId/payment'],
    allowDroppedIterationsDuringFault: true,
  },
  fault: {
    kind: 'payment_provider_ambiguous_outcomes',
    preFaultDelayMs: 4_000,
    durationMs: 4_000,
    description:
      'Queue timeout_after and drop_after faults on create_intent plus transient retrieve_intent 503s under full-purchase traffic.',
  },
  recoveryAction: 'Worker operation reconciler replays stable idempotency keys and confirms captures.',
};

export const paymentSimSlowDegradationSpec = {
  ...paymentSimOutageRecoverySpec,
  id: 'payment-sim-slow-degradation',
  hypothesis:
    'Injecting high provider latency (1200ms + 300ms jitter) degrades checkout throughput smoothly without duplicate intents/refunds or stuck locks; resetting latency restores baseline performance.',
  workload: {
    scenario: 'full-purchase',
    rate: 1,
    warmupDuration: '2s',
    measureDuration: '24s',
    vus: 8,
    maxVUs: 18,
    extraEnv: { PERF_CONFIRM_POLL_ATTEMPTS: '20' },
  },
  workloadPolicy: {
    mode: 'zero_errors',
    allowDroppedIterationsDuringFault: false,
    minPreFaultRequests: 5,
    minFaultActiveRequests: 3,
    minPostRecoveryRequests: 8,
    minPostRecoveryWorkflows: 3,
  },
  fault: {
    kind: 'payment_provider_slow_responses',
    preFaultDelayMs: 4_500,
    durationMs: 3_500,
    description:
      'Raise simulator latency to 1200ms +/- 300ms under full-purchase traffic, then restore 15ms.',
  },
  recoveryAction: 'Restore simulator latency to 15ms and drain backlog.',
};

export const paymentSimRestartRecoverySpec = {
  ...paymentSimOutageRecoverySpec,
  id: 'payment-sim-restart-recovery',
  hypothesis:
    'Stopping and restarting the isolated perf-payment-sim container with SIM_STATE_FILE persistence preserves committed provider intents and idempotency keys, letting OrderFlow reconcile and maintain 1-to-1 PostgreSQL-to-simulator parity.',
  workloadPolicy: {
    mode: 'allow_expected_during_disruption',
    allowedFailureKinds: [
      'http_503',
      'http_502',
      'http_504',
      'network_error',
      'sim_http_0',
      'sim_http_503',
    ],
    allowedFailureRoutes: [
      'POST /api/v1/checkouts/:checkoutId/payment',
      'SIM POST /control/intents/capture-by-correlation',
    ],
    inFlightDrainGraceMs: 2_500,
    asyncRecoveryWindowMs: 38_000,
    allowDroppedIterationsDuringFault: false,
    minPreFaultRequests: 5,
    minFaultActiveRequests: 3,
    minPostRecoveryRequests: 8,
    minPostRecoveryWorkflows: 3,
  },
  fault: {
    kind: 'payment_simulator_restart',
    preFaultDelayMs: 4_500,
    durationMs: 2_500,
    description:
      'Stop and restart perf-payment-sim container during full-purchase traffic with durable SIM_STATE_FILE volume.',
  },
  recoveryAction: 'Start perf-payment-sim, wait for /health, and drain backlog.',
};

export function runPaymentSimOutageRecovery(options = {}) {
  const envOverrides = { ...options.envOverrides, PERF_RELIABILITY: 'true' };
  return runChaosExperiment(
    paymentSimOutageRecoverySpec,
    {
      startWorkload: createChaosK6WorkloadStarter(
        paymentSimOutageRecoverySpec,
        envOverrides,
      ),
      injectFault: async ({ env }) => {
        await simPost(env, '/control/faults', {
          expectedIdentity: env.PERF_SIMULATOR_IDENTITY,
          replace: true,
          faults: [{ route: '*', kind: 'unavailable', times: 'always' }],
        });
      },
      recover: async ({ env }) => {
        await simPost(env, '/control/faults/clear', {
          expectedIdentity: env.PERF_SIMULATOR_IDENTITY,
        });
      },
      cleanup: async ({ env }) => {
        await simPost(env, '/control/faults/clear', {
          expectedIdentity: env.PERF_SIMULATOR_IDENTITY,
        }).catch(() => undefined);
      },
    },
    { ...options, envOverrides },
  );
}

export function runPaymentSimAmbiguousMutations(options = {}) {
  const envOverrides = { ...options.envOverrides, PERF_RELIABILITY: 'true' };
  return runChaosExperiment(
    paymentSimAmbiguousMutationsSpec,
    {
      startWorkload: createChaosK6WorkloadStarter(
        paymentSimAmbiguousMutationsSpec,
        envOverrides,
      ),
      injectFault: async ({ env }) => {
        await simPost(env, '/control/faults', {
          expectedIdentity: env.PERF_SIMULATOR_IDENTITY,
          replace: true,
          faults: [
            { route: 'create_intent', kind: 'timeout_after', times: 2 },
            { route: 'create_intent', kind: 'drop_after', times: 2 },
            { route: 'retrieve_intent', kind: 'unavailable', times: 2 },
          ],
        });
      },
      recover: async ({ env }) => {
        await simPost(env, '/control/faults/clear', {
          expectedIdentity: env.PERF_SIMULATOR_IDENTITY,
        });
      },
      cleanup: async ({ env }) => {
        await simPost(env, '/control/faults/clear', {
          expectedIdentity: env.PERF_SIMULATOR_IDENTITY,
        }).catch(() => undefined);
      },
    },
    { ...options, envOverrides },
  );
}

export function runPaymentSimSlowDegradation(options = {}) {
  const envOverrides = { ...options.envOverrides, PERF_RELIABILITY: 'true' };
  return runChaosExperiment(
    paymentSimSlowDegradationSpec,
    {
      startWorkload: createChaosK6WorkloadStarter(
        paymentSimSlowDegradationSpec,
        envOverrides,
      ),
      injectFault: async ({ env }) => {
        await simPost(env, '/control/config', {
          expectedIdentity: env.PERF_SIMULATOR_IDENTITY,
          latencyMs: 1200,
          jitterMs: 300,
        });
      },
      recover: async ({ env }) => {
        await simPost(env, '/control/config', {
          expectedIdentity: env.PERF_SIMULATOR_IDENTITY,
          latencyMs: Number(env.PERF_SIMULATOR_LATENCY_MS ?? 15),
          jitterMs: Number(env.PERF_SIMULATOR_JITTER_MS ?? 0),
        });
      },
      cleanup: async ({ env }) => {
        await simPost(env, '/control/config', {
          expectedIdentity: env.PERF_SIMULATOR_IDENTITY,
          latencyMs: Number(env.PERF_SIMULATOR_LATENCY_MS ?? 15),
          jitterMs: Number(env.PERF_SIMULATOR_JITTER_MS ?? 0),
        }).catch(() => undefined);
      },
    },
    { ...options, envOverrides },
  );
}

export function runPaymentSimRestartRecovery(options = {}) {
  const envOverrides = { ...options.envOverrides, PERF_RELIABILITY: 'true' };
  return runChaosExperiment(
    paymentSimRestartRecoverySpec,
    {
      startWorkload: createChaosK6WorkloadStarter(
        paymentSimRestartRecoverySpec,
        envOverrides,
      ),
      injectFault: async ({ composeArgs, env }) => {
        composeExec(composeArgs, env, ['stop', '-t', '2', 'perf-payment-sim']);
      },
      recover: async ({ composeArgs, env }) => {
        composeExec(composeArgs, env, ['start', 'perf-payment-sim']);
        await waitForSimulatorHealthy(env.PERF_SIMULATOR_URL, 20_000);
      },
      cleanup: async ({ composeArgs, env }) => {
        try {
          composeExec(composeArgs, env, ['start', 'perf-payment-sim']);
          await waitForSimulatorHealthy(env.PERF_SIMULATOR_URL, 20_000);
        } catch {
          // Best-effort restore.
        }
      },
    },
    { ...options, envOverrides },
  );
}
