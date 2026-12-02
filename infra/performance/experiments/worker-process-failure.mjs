import { execFileSync } from 'node:child_process';
import { REPO_ROOT } from '../lib/env.mjs';
import { probeHealthOnce, runChaosExperiment } from '../lib/chaos.mjs';
import { runK6Scenario } from '../scripts/run-k6.mjs';

function getServiceContainerIds(composeArgs, env, service) {
  const raw = execFileSync(
    'docker',
    [...composeArgs, 'ps', '-a', '-q', service],
    { cwd: REPO_ROOT, env: { ...process.env, ...env }, encoding: 'utf8' },
  ).trim();
  return raw.split(/\r?\n/).filter(Boolean);
}

export const workerGracefulSingleFailureSpec = {
  id: 'worker-graceful-single-loss',
  hypothesis:
    'Gracefully terminating one of two workers during active mixed-commerce traffic lets the survivor worker process due work without interrupting active jobs or creating duplicate inventory/payment/refund effects.',
  topology: { apiReplicas: 2, workerReplicas: 2, observability: false },
  dataset: { profile: 'smoke', seed: 20261202, seedOnStart: true },
  workload: {
    scenario: 'mixed-commerce',
    rate: 12,
    warmupDuration: '2s',
    measureDuration: '10s',
    vus: 6,
    maxVUs: 12,
  },
  target: {
    component: 'perf-worker',
    services: [
      'perf-api',
      'perf-worker',
      'perf-postgres',
      'perf-redis',
      'perf-payment-sim',
    ],
  },
  fault: {
    kind: 'worker_graceful_stop',
    signal: 'SIGTERM',
    preFaultDelayMs: 4_500,
    durationMs: 4_000,
    allowWorkloadErrorsDuringFault: false,
    description:
      'Gracefully stop perf-worker replica 1 under active checkout and payment traffic, then restart.',
  },
  expectedDegradedBehavior:
    'Survivor worker continues draining queue and outbox work; stopped worker completes active jobs before exiting.',
  recoveryAction: 'Restart stopped perf-worker replica and drain all backlog.',
  recoveryDeadlineMs: 60_000,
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
  cleanup: 'Ensure all perf-worker replicas are running.',
};

export const workerAbruptSingleFailureSpec = {
  ...workerGracefulSingleFailureSpec,
  id: 'worker-abrupt-single-loss',
  hypothesis:
    'Killing one worker with SIGKILL during active checkout/payment processing recovers any stalled jobs or expired leases on the survivor worker without duplicate inventory or payment effects.',
  fault: {
    kind: 'worker_sigkill',
    signal: 'SIGKILL',
    preFaultDelayMs: 4_500,
    durationMs: 4_000,
    allowWorkloadErrorsDuringFault: false,
    description:
      'Abruptly SIGKILL perf-worker replica 1 during active mixed-commerce traffic, then restart.',
  },
  recoveryDeadlineMs: 90_000,
};

export const workerTotalOutageSpec = {
  ...workerGracefulSingleFailureSpec,
  id: 'worker-total-outage',
  hypothesis:
    'Abruptly killing all worker replicas causes durable outbox and payment reconciliation work to accumulate in PostgreSQL; restarting all workers drains the backlog within 90s with zero lost or duplicate effects.',
  workload: {
    scenario: 'single-store-checkout',
    rate: 8,
    warmupDuration: '2s',
    measureDuration: '8s',
    vus: 4,
    maxVUs: 8,
  },
  fault: {
    kind: 'worker_total_kill',
    signal: 'SIGKILL',
    preFaultDelayMs: 2_000,
    durationMs: 4_500,
    allowWorkloadErrorsDuringFault: false,
    description:
      'SIGKILL all perf-worker replicas while checkouts generate durable outbox deliveries, then restart all workers.',
  },
  recoveryDeadlineMs: 90_000,
};

function makeWorkerCallbacks(mode, options = {}) {
  let stoppedIds = [];
  const spec =
    mode === 'total'
      ? workerTotalOutageSpec
      : mode === 'abrupt'
        ? workerAbruptSingleFailureSpec
        : workerGracefulSingleFailureSpec;

  return {
    preCheck: async ({ composeArgs, env }) => {
      const ids = getServiceContainerIds(composeArgs, env, 'perf-worker');
      if (ids.length < 2) {
        throw new Error(
          `Expected >= 2 perf-worker replicas for worker failure test, found ${ids.length}`,
        );
      }
      for (let i = 0; i < 2; i += 1) {
        const probe = await probeHealthOnce(env.PERF_BASE_URL, 2_000);
        if (!probe.ok) {
          throw new Error(
            `Expected /api/health/ready=200 before worker chaos test, got ${probe.status}`,
          );
        }
      }
    },
    startWorkload: ({ runId, markWorkloadStarted }) =>
      runK6Scenario({
        scenario: spec.workload.scenario,
        dataset: spec.dataset.profile,
        runId: `${runId}-k6`,
        rate: String(spec.workload.rate),
        warmupDuration: spec.workload.warmupDuration,
        measureDuration: spec.workload.measureDuration,
        preAllocatedVUs: String(spec.workload.vus),
        maxVUs: String(spec.workload.maxVUs),
        noDeps: true,
        allowFailure: Boolean(spec.fault.allowWorkloadErrorsDuringFault),
        onK6Starting: markWorkloadStarted,
        envOverrides: options.envOverrides,
      }),
    injectFault: async ({ composeArgs, env }) => {
      const ids = getServiceContainerIds(composeArgs, env, 'perf-worker');
      if (mode === 'total') {
        stoppedIds = ids;
        execFileSync('docker', ['kill', '--signal', 'SIGKILL', ...stoppedIds], {
          stdio: 'inherit',
        });
      } else if (mode === 'abrupt') {
        stoppedIds = [ids[0]];
        execFileSync('docker', ['kill', '--signal', 'SIGKILL', ...stoppedIds], {
          stdio: 'inherit',
        });
      } else {
        stoppedIds = [ids[0]];
        execFileSync('docker', ['stop', '-t', '10', ...stoppedIds], {
          stdio: 'inherit',
        });
      }
    },
    recover: async () => {
      if (stoppedIds.length > 0) {
        execFileSync('docker', ['start', ...stoppedIds], { stdio: 'inherit' });
      }
    },
    cleanup: async ({ composeArgs, env }) => {
      const ids = getServiceContainerIds(composeArgs, env, 'perf-worker');
      if (ids.length > 0) {
        try {
          execFileSync('docker', ['start', ...ids], { stdio: 'ignore' });
        } catch {
          // Best-effort restore.
        }
      }
    },
  };
}

export function runWorkerGracefulSingleLoss(options = {}) {
  return runChaosExperiment(
    workerGracefulSingleFailureSpec,
    makeWorkerCallbacks('graceful', options),
    options,
  );
}

export function runWorkerAbruptSingleLoss(options = {}) {
  return runChaosExperiment(
    workerAbruptSingleFailureSpec,
    makeWorkerCallbacks('abrupt', options),
    options,
  );
}

export function runWorkerTotalOutage(options = {}) {
  return runChaosExperiment(
    workerTotalOutageSpec,
    makeWorkerCallbacks('total', options),
    options,
  );
}
