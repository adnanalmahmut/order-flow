import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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

export const queueRedisOutageSpec = {
  id: 'queue-redis-outage',
  hypothesis:
    'Stopping isolated queue Redis while application Redis stays healthy allows API checkout creation to remain available and persist durable outbox rows in PostgreSQL; restarting queue Redis restores worker delivery and drains all backlog within 90s.',
  topology: {
    apiReplicas: 2,
    workerReplicas: 2,
    separateQueueRedis: true,
    observability: false,
  },
  dataset: { profile: 'smoke', seed: 20261202, seedOnStart: true },
  workload: {
    scenario: 'single-store-checkout',
    rate: 6,
    warmupDuration: '2s',
    measureDuration: '16s',
    vus: 4,
    maxVUs: 8,
  },
  workloadPolicy: {
    mode: 'zero_errors',
    allowDroppedIterationsDuringFault: false,
    minPreFaultRequests: 6,
    minFaultActiveRequests: 4,
    minPostRecoveryRequests: 6,
    minPostRecoveryWorkflows: 2,
  },
  target: {
    component: 'perf-queue-redis',
    services: [
      'perf-queue-redis',
      'perf-redis',
      'perf-api',
      'perf-worker',
      'perf-postgres',
      'perf-payment-sim',
    ],
  },
  fault: {
    kind: 'queue_redis_stop',
    preFaultDelayMs: 4_000,
    durationMs: 4_000,
    description:
      'Stop perf-queue-redis while API continues handling checkouts and persisting outbox work to PostgreSQL, then restart perf-queue-redis.',
  },
  expectedDegradedBehavior:
    'Queue dispatch fails cleanly and reschedules with backoff in PostgreSQL; API HTTP requests and application Redis remain healthy.',
  recoveryAction: 'Start perf-queue-redis and verify worker reconnection and backlog drain.',
  recoveryDeadlineMs: 90_000,
  invariantChecks: { allowOrphanedSimulatorObjects: false },
  expectedTerminals: {
    outboxDeadLettered: 0,
    paymentsReviewRequired: 0,
    paymentOpsReview: 0,
    providerEventsReview: 0,
    providerEventsExhausted: 0,
    refundsUnresolvedFailed: 0,
    refundsReviewBlocked: 0,
  },
  cleanup: 'Ensure perf-queue-redis is running.',
};

export const queueRedisDataLossSpec = {
  ...queueRedisOutageSpec,
  id: 'queue-redis-data-loss',
  hypothesis:
    'Flushing all transport data in isolated perf-queue-redis while durable deliveries exist in PostgreSQL causes zero permanent data loss; workers reconstruct jobs from PostgreSQL via repairExpiredLeases and OutboxRelayService within 90s.',
  workload: {
    scenario: 'mixed-commerce',
    rate: 8,
    warmupDuration: '2s',
    measureDuration: '16s',
    vus: 4,
    maxVUs: 8,
  },
  workloadPolicy: {
    mode: 'zero_errors',
    allowDroppedIterationsDuringFault: false,
    minPreFaultRequests: 6,
    minFaultActiveRequests: 4,
    minPostRecoveryRequests: 8,
    minPostRecoveryWorkflows: 3,
  },
  fault: {
    kind: 'queue_redis_flushdb',
    preFaultDelayMs: 4_500,
    durationMs: 1_000,
    description:
      'Execute FLUSHDB exclusively on verified isolated perf-queue-redis during active processing, then allow PostgreSQL repair + relay to reconstruct queue jobs.',
  },
  recoveryDeadlineMs: 90_000,
};

export const appRedisOutageSpec = {
  id: 'app-redis-outage',
  hypothesis:
    'Stopping application Redis (perf-redis) under normal rate-limit profile causes /api/health/ready to return 503 while /api/health/live stays 200 and rate-limited / auth requests fail closed (never bypassing security controls); restarting perf-redis restores readiness within 30s.',
  topology: {
    apiReplicas: 2,
    workerReplicas: 2,
    separateQueueRedis: true,
    rateLimitProfile: 'normal',
    observability: false,
  },
  dataset: { profile: 'smoke', seed: 20261202, seedOnStart: true },
  workload: {
    scenario: 'none',
    description: 'Explicit readiness, liveness, throttled, and auth fail-closed probes.',
  },
  workloadPolicy: {
    mode: 'probe_only',
    allowedFailureKinds: ['http_500', 'http_503'],
    requireHealthyBusinessTrafficAfterRecovery: true,
  },
  target: {
    component: 'perf-redis',
    services: [
      'perf-redis',
      'perf-queue-redis',
      'perf-api',
      'perf-worker',
      'perf-postgres',
      'perf-payment-sim',
    ],
  },
  fault: {
    kind: 'app_redis_stop',
    preFaultDelayMs: 0,
    durationMs: 3_000,
    description:
      'Stop isolated perf-redis, assert /api/health/live=200, /api/health/ready=503, and fail-closed rejection on throttled and auth endpoints, then restart perf-redis.',
  },
  expectedDegradedBehavior:
    'API liveness stays 200; readiness fails boundedly with 503; throttled and Better Auth rate-limited routes fail closed with 5xx instead of bypassing Redis.',
  recoveryAction: 'Start perf-redis and wait for /api/health/ready=200 and successful auth/throttled probes.',
  recoveryDeadlineMs: 30_000,
  invariantChecks: { allowOrphanedSimulatorObjects: false },
  expectedTerminals: {
    outboxDeadLettered: 0,
    paymentsReviewRequired: 0,
    paymentOpsReview: 0,
    providerEventsReview: 0,
    providerEventsExhausted: 0,
    refundsUnresolvedFailed: 0,
    refundsReviewBlocked: 0,
  },
  cleanup: 'Ensure perf-redis is running.',
};

export function runQueueRedisOutage(options = {}) {
  const envOverrides = { ...options.envOverrides, PERF_RELIABILITY: 'true' };
  return runChaosExperiment(
    queueRedisOutageSpec,
    {
      startWorkload: createChaosK6WorkloadStarter(
        queueRedisOutageSpec,
        envOverrides,
      ),
      injectFault: async ({ composeArgs, env }) => {
        composeExec(composeArgs, env, ['stop', '-t', '2', 'perf-queue-redis']);
      },
      recover: async ({ composeArgs, env }) => {
        composeExec(composeArgs, env, ['start', 'perf-queue-redis']);
      },
      cleanup: async ({ composeArgs, env }) => {
        try {
          composeExec(composeArgs, env, ['start', 'perf-queue-redis']);
        } catch {
          // Best-effort restore.
        }
      },
    },
    { ...options, envOverrides },
  );
}

export function runQueueRedisDataLoss(options = {}) {
  const envOverrides = { ...options.envOverrides, PERF_RELIABILITY: 'true' };
  return runChaosExperiment(
    queueRedisDataLossSpec,
    {
      startWorkload: createChaosK6WorkloadStarter(
        queueRedisDataLossSpec,
        envOverrides,
      ),
      injectFault: async ({ env, queueRedis }) => {
        assertSafeChaosQueuePrefix(env.PERF_QUEUE_PREFIX);
        if (env.PERF_QUEUE_REDIS_URL === env.PERF_REDIS_URL) {
          throw new Error(
            'Fail-closed: queue-redis-data-loss requires separate perf-queue-redis domain.',
          );
        }
        await queueRedis.flushdb();
      },
      recover: async () => {
        // Recovery is autonomous from PostgreSQL via OutboxRelayService + repairExpiredLeases + payment_scheduler.
      },
    },
    { ...options, envOverrides },
  );
}

export function runAppRedisOutage(options = {}) {
  const envOverrides = { ...options.envOverrides, PERF_RELIABILITY: 'true' };
  return runChaosExperiment(
    appRedisOutageSpec,
    {
      preCheck: async ({ env }) => {
        const probe = await probeHealthOnce(env.PERF_BASE_URL, 2_000);
        if (!probe.ok) {
          throw new Error(`Expected ready=200 before app Redis outage, got ${probe.status}`);
        }
        return { preFaultOk: true };
      },
      injectFault: async ({ composeArgs, env }) => {
        composeExec(composeArgs, env, ['stop', '-t', '2', 'perf-redis']);
        // Bounded readiness failure + liveness independence.
        const liveRes = await fetch(`${env.PERF_BASE_URL}/api/health/live`, {
          headers: { connection: 'close' },
        });
        if (!liveRes.ok) {
          throw new Error(`Expected /api/health/live=200 during Redis outage, got ${liveRes.status}`);
        }
        const readyProbe = await probeHealthOnce(env.PERF_BASE_URL, 3_000);
        if (readyProbe.ok || readyProbe.status !== 503) {
          throw new Error(
            `Expected /api/health/ready=503 during Redis outage, got ${readyProbe.status}`,
          );
        }
        // Verify throttled endpoint fails closed (not 200) during app Redis outage.
        const throttledRes = await fetch(
          `${env.PERF_BASE_URL}/api/v1/products?limit=1`,
          { headers: { connection: 'close' } },
        );
        if (throttledRes.status < 500) {
          throw new Error(
            `Fail-closed violation: /api/v1/products returned ${throttledRes.status} during app Redis outage`,
          );
        }
        // Verify Better Auth rate-limited route also fails closed during app Redis outage.
        const manifest = JSON.parse(
          readFileSync(`${REPO_ROOT}/.perf-results/manifests/smoke.json`, 'utf8'),
        );
        const customer = manifest.customers[0];
        const authRes = await fetch(`${env.PERF_BASE_URL}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: env.PERF_BASE_URL,
            connection: 'close',
          },
          body: JSON.stringify({
            email: customer.email,
            password: customer.password,
          }),
        });
        if (authRes.status < 500) {
          throw new Error(
            `Fail-closed violation: /api/auth/sign-in/email returned ${authRes.status} during app Redis outage`,
          );
        }
        return { faultObserved: true };
      },
      recover: async ({ composeArgs, env }) => {
        composeExec(composeArgs, env, ['start', 'perf-redis']);
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          const probe = await probeHealthOnce(env.PERF_BASE_URL, 1_500);
          if (probe.ok) break;
          await new Promise((r) => setTimeout(r, 250));
        }
        return { postRecoveryOk: true };
      },
      cleanup: async ({ composeArgs, env }) => {
        try {
          composeExec(composeArgs, env, ['start', 'perf-redis']);
        } catch {
          // Best-effort restore.
        }
      },
    },
    { ...options, envOverrides },
  );
}
