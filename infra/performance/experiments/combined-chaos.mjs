import { execFileSync } from 'node:child_process';
import { REPO_ROOT } from '../lib/env.mjs';
import {
  createChaosK6WorkloadStarter,
  probeHealthOnce,
  runChaosExperiment,
} from '../lib/chaos.mjs';
import { assertSafeChaosQueuePrefix } from '../lib/safety.mjs';

function composeExec(composeArgs, env, args) {
  execFileSync('docker', [...composeArgs, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
}

function getServiceContainerIds(composeArgs, env, service) {
  const raw = execFileSync(
    'docker',
    [...composeArgs, 'ps', '-a', '-q', service],
    { cwd: REPO_ROOT, env: { ...process.env, ...env }, encoding: 'utf8' },
  ).trim();
  return raw.split(/\r?\n/).filter(Boolean);
}

async function simPost(env, path, body) {
  const res = await fetch(`${env.PERF_SIMULATOR_URL.replace(/\/+$/, '')}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Simulator POST ${path} failed (${res.status}): ${await res.text()}`);
  }
  return res.json();
}

export const combinedWorkerKillAndQueueFlushSpec = {
  id: 'combined-worker-kill-and-queue-flush',
  hypothesis:
    'Killing one worker via SIGKILL while simultaneously flushing isolated queue Redis loses zero durable deliveries; surviving and restarted workers reconstruct jobs from PostgreSQL and drain within 90s.',
  topology: {
    apiReplicas: 2,
    workerReplicas: 2,
    separateQueueRedis: true,
    observability: false,
  },
  dataset: { profile: 'smoke', seed: 20261204, seedOnStart: true },
  workload: {
    scenario: 'mixed-commerce',
    rate: 14,
    warmupDuration: '2s',
    measureDuration: '18s',
    vus: 6,
    maxVUs: 12,
  },
  workloadPolicy: {
    mode: 'zero_errors',
    allowDroppedIterationsDuringFault: false,
    minPreFaultRequests: 8,
    minFaultActiveRequests: 5,
    minPostRecoveryRequests: 8,
    minPostRecoveryWorkflows: 3,
  },
  target: {
    component: 'perf-worker,perf-queue-redis',
    services: [
      'perf-api',
      'perf-worker',
      'perf-postgres',
      'perf-redis',
      'perf-queue-redis',
      'perf-payment-sim',
    ],
  },
  fault: {
    kind: 'combined_worker_sigkill_and_queue_flushdb',
    preFaultDelayMs: 4_500,
    durationMs: 3_000,
    description:
      'SIGKILL perf-worker replica 1 and immediately FLUSHDB isolated perf-queue-redis under 14/s mixed-commerce load.',
  },
  expectedDegradedBehavior:
    'HTTP traffic stays 100% healthy while queue jobs rebuild from PostgreSQL outbox/repair sweeps.',
  recoveryAction: 'Restart killed worker replica and drain backlog.',
  recoveryDeadlineMs: 90_000,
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
  cleanup: 'Ensure both perf-worker replicas are running.',
};

export const combinedApiKillAndPaymentOutageSpec = {
  ...combinedWorkerKillAndQueueFlushSpec,
  id: 'combined-api-kill-and-payment-outage',
  hypothesis:
    'Abruptly killing one API replica while injected 503 payment simulator unavailability occurs degrades only in-flight requests; clearing provider faults and restarting the killed API replica restores readiness and achieves 1-to-1 PostgreSQL-to-simulator parity.',
  workload: {
    scenario: 'full-purchase',
    rate: 1,
    warmupDuration: '2s',
    measureDuration: '48s',
    vus: 10,
    maxVUs: 19,
    extraEnv: { PERF_CONFIRM_POLL_ATTEMPTS: '16' },
  },
  workloadPolicy: {
    mode: 'allow_expected_during_disruption',
    allowedFailureKinds: ['http_502', 'http_503', 'http_504', 'network_error'],
    allowedFailureRoutes: ['*'],
    inFlightDrainGraceMs: 2_500,
    asyncRecoveryWindowMs: 40_000,
    allowDroppedIterationsDuringFault: false,
    minPreFaultRequests: 5,
    minFaultActiveRequests: 3,
    minPostRecoveryRequests: 8,
    minPostRecoveryWorkflows: 3,
  },
  target: {
    component: 'perf-api,perf-payment-sim',
    services: [
      'perf-api',
      'perf-worker',
      'perf-lb',
      'perf-postgres',
      'perf-redis',
      'perf-queue-redis',
      'perf-payment-sim',
    ],
  },
  fault: {
    kind: 'combined_api_sigkill_and_sim_503',
    preFaultDelayMs: 4_500,
    durationMs: 3_500,
    description:
      'SIGKILL perf-api replica 1 and inject sticky 503 unavailability across simulator routes under full-purchase load.',
  },
  expectedDegradedBehavior:
    'API errors occur briefly on dead peer + 503 payments while survivor API & PostgreSQL remain consistent.',
  recoveryAction: 'Clear simulator faults, restart API replica 1, wait for healthy ready & drain.',
  recoveryDeadlineMs: 90_000,
};

export const combinedWorkerKillAndPaymentAmbiguousSpec = {
  ...combinedApiKillAndPaymentOutageSpec,
  id: 'combined-worker-kill-and-payment-ambiguous',
  hypothesis:
    'Injecting timeout_after and drop_after ambiguous payment mutations while killing a worker replica recovers every uncertain operation via stable idempotency keys without duplicate provider intents or refunds.',
  workloadPolicy: {
    mode: 'allow_expected_during_disruption',
    allowedFailureKinds: ['http_502', 'http_503', 'http_504', 'network_error'],
    allowedFailureRoutes: ['POST /api/v1/checkouts/:checkoutId/payment'],
    inFlightDrainGraceMs: 2_500,
    asyncRecoveryWindowMs: 34_000,
    allowDroppedIterationsDuringFault: false,
    minPreFaultRequests: 5,
    minFaultActiveRequests: 3,
    minPostRecoveryRequests: 8,
    minPostRecoveryWorkflows: 3,
  },
  target: {
    component: 'perf-worker,perf-payment-sim',
    services: [
      'perf-api',
      'perf-worker',
      'perf-postgres',
      'perf-redis',
      'perf-queue-redis',
      'perf-payment-sim',
    ],
  },
  fault: {
    kind: 'combined_worker_sigkill_and_ambiguous_payments',
    preFaultDelayMs: 4_500,
    durationMs: 3_500,
    description:
      'Queue timeout_after + drop_after faults on create_intent and SIGKILL perf-worker replica 1 simultaneously.',
  },
  expectedDegradedBehavior:
    'Ambiguous operations stay uncertain in PostgreSQL until survivor/restarted worker idempotently reconciles them.',
  recoveryAction: 'Clear simulator faults, start killed worker replica, and drain.',
  recoveryDeadlineMs: 75_000,
};

export const combinedTelemetryCollectorOutageSpec = {
  ...combinedWorkerKillAndQueueFlushSpec,
  id: 'combined-telemetry-collector-outage',
  hypothesis:
    'Stopping the OTLP LGTM collector while telemetry export is active does not degrade API readiness, increase HTTP errors, or block transactional commerce/worker execution.',
  topology: {
    apiReplicas: 2,
    workerReplicas: 2,
    separateQueueRedis: true,
    observability: true,
  },
  workload: {
    scenario: 'mixed-commerce',
    rate: 12,
    warmupDuration: '2s',
    measureDuration: '18s',
    vus: 6,
    maxVUs: 12,
  },
  fault: {
    kind: 'otel_collector_outage',
    preFaultDelayMs: 4_500,
    durationMs: 4_000,
    description:
      'Stop local lgtm container while OTEL_SDK_DISABLED=false under mixed-commerce traffic, verify readiness=200 and zero workflow failures.',
  },
  expectedDegradedBehavior:
    'OTLP exporters log bounded diagnostics and drop telemetry batches; HTTP readiness and commerce workflows continue cleanly.',
  recoveryAction: 'Restart local lgtm collector and drain any remaining work.',
  recoveryDeadlineMs: 30_000,
};

export function runCombinedWorkerKillAndQueueFlush(options = {}) {
  const envOverrides = { ...options.envOverrides, PERF_RELIABILITY: 'true' };
  let killedIds = [];
  return runChaosExperiment(
    combinedWorkerKillAndQueueFlushSpec,
    {
      startWorkload: createChaosK6WorkloadStarter(
        combinedWorkerKillAndQueueFlushSpec,
        envOverrides,
      ),
      injectFault: async ({ composeArgs, env, queueRedis }) => {
        assertSafeChaosQueuePrefix(env.PERF_QUEUE_PREFIX);
        const workerIds = getServiceContainerIds(composeArgs, env, 'perf-worker');
        killedIds = [workerIds[0]];
        execFileSync('docker', ['kill', '--signal', 'SIGKILL', ...killedIds], {
          stdio: 'inherit',
        });
        await queueRedis.flushdb();
      },
      recover: async () => {
        if (killedIds.length > 0) {
          execFileSync('docker', ['start', ...killedIds], { stdio: 'inherit' });
        }
      },
      cleanup: async ({ composeArgs, env }) => {
        const ids = getServiceContainerIds(composeArgs, env, 'perf-worker');
        if (ids.length > 0) {
          try {
            execFileSync('docker', ['start', ...ids], { stdio: 'ignore' });
          } catch {
            // Best effort.
          }
        }
      },
    },
    { ...options, envOverrides },
  );
}

export function runCombinedApiKillAndPaymentOutage(options = {}) {
  const envOverrides = { ...options.envOverrides, PERF_RELIABILITY: 'true' };
  let killedIds = [];
  return runChaosExperiment(
    combinedApiKillAndPaymentOutageSpec,
    {
      startWorkload: createChaosK6WorkloadStarter(
        combinedApiKillAndPaymentOutageSpec,
        envOverrides,
      ),
      injectFault: async ({ composeArgs, env }) => {
        const apiIds = getServiceContainerIds(composeArgs, env, 'perf-api');
        killedIds = [apiIds[0]];
        await simPost(env, '/control/faults', {
          expectedIdentity: env.PERF_SIMULATOR_IDENTITY,
          replace: true,
          faults: [{ route: '*', kind: 'unavailable', times: 'always' }],
        });
        execFileSync('docker', ['kill', '--signal', 'SIGKILL', ...killedIds], {
          stdio: 'inherit',
        });
      },
      recover: async ({ env }) => {
        await simPost(env, '/control/faults/clear', {
          expectedIdentity: env.PERF_SIMULATOR_IDENTITY,
        });
        if (killedIds.length > 0) {
          execFileSync('docker', ['start', ...killedIds], { stdio: 'inherit' });
          const deadline = Date.now() + 20_000;
          while (Date.now() < deadline) {
            const ready = killedIds.every((id) => {
              try {
                execFileSync(
                  'docker',
                  [
                    'exec',
                    id,
                    'node',
                    '-e',
                    "fetch('http://127.0.0.1:4000/api/health/ready').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))",
                  ],
                  { stdio: 'ignore' },
                );
                return true;
              } catch {
                return false;
              }
            });
            if (ready) break;
            await new Promise((r) => setTimeout(r, 1_000));
          }
        }
      },
      cleanup: async ({ composeArgs, env }) => {
        await simPost(env, '/control/faults/clear', {
          expectedIdentity: env.PERF_SIMULATOR_IDENTITY,
        }).catch(() => undefined);
        const ids = getServiceContainerIds(composeArgs, env, 'perf-api');
        if (ids.length > 0) {
          try {
            execFileSync('docker', ['start', ...ids], { stdio: 'ignore' });
          } catch {
            // Best effort.
          }
        }
      },
    },
    { ...options, envOverrides },
  );
}

export function runCombinedWorkerKillAndPaymentAmbiguous(options = {}) {
  const envOverrides = { ...options.envOverrides, PERF_RELIABILITY: 'true' };
  let killedIds = [];
  return runChaosExperiment(
    combinedWorkerKillAndPaymentAmbiguousSpec,
    {
      startWorkload: createChaosK6WorkloadStarter(
        combinedWorkerKillAndPaymentAmbiguousSpec,
        envOverrides,
      ),
      injectFault: async ({ composeArgs, env }) => {
        await simPost(env, '/control/faults', {
          expectedIdentity: env.PERF_SIMULATOR_IDENTITY,
          replace: true,
          faults: [
            { route: 'create_intent', kind: 'timeout_after', times: 2 },
            { route: 'create_intent', kind: 'drop_after', times: 2 },
          ],
        });
        const workerIds = getServiceContainerIds(composeArgs, env, 'perf-worker');
        killedIds = [workerIds[0]];
        execFileSync('docker', ['kill', '--signal', 'SIGKILL', ...killedIds], {
          stdio: 'inherit',
        });
      },
      recover: async ({ env }) => {
        await simPost(env, '/control/faults/clear', {
          expectedIdentity: env.PERF_SIMULATOR_IDENTITY,
        });
        if (killedIds.length > 0) {
          execFileSync('docker', ['start', ...killedIds], { stdio: 'inherit' });
        }
      },
      cleanup: async ({ composeArgs, env }) => {
        await simPost(env, '/control/faults/clear', {
          expectedIdentity: env.PERF_SIMULATOR_IDENTITY,
        }).catch(() => undefined);
        const ids = getServiceContainerIds(composeArgs, env, 'perf-worker');
        if (ids.length > 0) {
          try {
            execFileSync('docker', ['start', ...ids], { stdio: 'ignore' });
          } catch {
            // Best effort.
          }
        }
      },
    },
    { ...options, envOverrides },
  );
}

export function runCombinedTelemetryCollectorOutage(options = {}) {
  const envOverrides = {
    ...options.envOverrides,
    PERF_RELIABILITY: 'true',
    PERF_OBSERVABILITY: 'true',
    PERF_K6_PROMETHEUS_RW: 'false',
  };
  return runChaosExperiment(
    combinedTelemetryCollectorOutageSpec,
    {
      startWorkload: createChaosK6WorkloadStarter(
        combinedTelemetryCollectorOutageSpec,
        envOverrides,
      ),
      injectFault: async ({ env }) => {
        execFileSync(
          'docker',
          ['compose', '-f', 'infra/compose/compose.observability.yaml', 'stop', 'lgtm'],
          { cwd: REPO_ROOT, stdio: 'inherit' },
        );
        const ready = await probeHealthOnce(env.PERF_BASE_URL, 2_500);
        if (!ready.ok) {
          throw new Error(
            `Expected /api/health/ready=200 during OTLP collector outage, got ${ready.status}`,
          );
        }
      },
      recover: async () => {
        execFileSync(
          'docker',
          ['compose', '-f', 'infra/compose/compose.observability.yaml', 'start', 'lgtm'],
          { cwd: REPO_ROOT, stdio: 'inherit' },
        );
      },
      cleanup: async () => {
        try {
          execFileSync(
            'docker',
            ['compose', '-f', 'infra/compose/compose.observability.yaml', 'start', 'lgtm'],
            { cwd: REPO_ROOT, stdio: 'ignore' },
          );
        } catch {
          // Best effort.
        }
      },
    },
    { ...options, envOverrides },
  );
}

void composeExec;
