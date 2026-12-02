import { execFileSync } from 'node:child_process';
import { REPO_ROOT } from '../lib/env.mjs';
import { runChaosExperiment } from '../lib/chaos.mjs';
import { runK6Scenario } from '../scripts/run-k6.mjs';
import { waitForPerfStackReady } from '../scripts/stack.mjs';

export const smokeWorkerRestartSpec = {
  id: 'smoke-worker-restart',
  hypothesis:
    'Abruptly terminating perf-worker while checkout traffic creates durable outbox work causes backlog to accumulate in PostgreSQL without breaking API availability or losing/duplicating business effects; restarting perf-worker drains all eligible backlog within 60s.',
  topology: {
    apiReplicas: 1,
    workerReplicas: 1,
    observability: false,
    resourceAllocation: {
      perfApiCpus: '1.0',
      perfApiMem: '512m',
      perfWorkerCpus: '0.5',
      perfWorkerMem: '512m',
      perfPostgresCpus: '1.0',
      perfPostgresMem: '1g',
      perfRedisCpus: '0.25',
      perfRedisMem: '256m',
    },
  },
  dataset: {
    profile: 'smoke',
    seed: 20261202,
    seedOnStart: true,
  },
  workload: {
    scenario: 'single-store-checkout',
    rate: 4,
    warmupDuration: '2s',
    measureDuration: '8s',
    vus: 4,
    maxVUs: 8,
  },
  target: {
    component: 'perf-worker',
    services: [
      'perf-worker',
      'perf-api',
      'perf-postgres',
      'perf-redis',
      'perf-payment-sim',
    ],
  },
  fault: {
    kind: 'container_kill',
    signal: 'SIGKILL',
    preFaultDelayMs: 2_500,
    durationMs: 4_500,
    description:
      'Kill perf-worker with SIGKILL during checkout creation so durable outbox deliveries accumulate, then restart perf-worker.',
    allowWorkloadErrorsDuringFault: false,
  },
  expectedDegradedBehavior:
    'API remains ready and creates checkouts/outbox events; outbox_due climbs in PostgreSQL while perf-worker is down.',
  recoveryAction:
    'Start perf-worker via docker compose start perf-worker and verify worker DB/Redis readiness.',
  recoveryDeadlineMs: 60_000,
  invariantChecks: {
    allowOrphanedSimulatorObjects: false,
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
  cleanup: 'Ensure perf-worker is running and healthy.',
};

function runComposeAction(composeArgs, env, args) {
  execFileSync('docker', [...composeArgs, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
}

export async function runSmokeWorkerRestart(options = {}) {
  const result = await runChaosExperiment(
    smokeWorkerRestartSpec,
    {
      preCheck: async ({ env }) => {
        const res = await fetch(`${env.PERF_BASE_URL}/api/health/ready`, {
          headers: { connection: 'close' },
        });
        if (!res.ok) {
          throw new Error(`Pre-check /api/health/ready returned ${res.status}`);
        }
      },
      startWorkload: ({ runId, markWorkloadStarted }) =>
        runK6Scenario({
          scenario: smokeWorkerRestartSpec.workload.scenario,
          dataset: smokeWorkerRestartSpec.dataset.profile,
          runId: `${runId}-k6`,
          rate: String(smokeWorkerRestartSpec.workload.rate),
          warmupDuration: smokeWorkerRestartSpec.workload.warmupDuration,
          measureDuration: smokeWorkerRestartSpec.workload.measureDuration,
          preAllocatedVUs: String(smokeWorkerRestartSpec.workload.vus),
          maxVUs: String(smokeWorkerRestartSpec.workload.maxVUs),
          noDeps: true,
          onK6Starting: markWorkloadStarted,
          envOverrides: options.envOverrides,
        }),
      injectFault: async ({ composeArgs, env }) => {
        runComposeAction(composeArgs, env, [
          'kill',
          '--signal',
          'SIGKILL',
          'perf-worker',
        ]);
      },
      recover: async ({ composeArgs, env }) => {
        runComposeAction(composeArgs, env, ['start', 'perf-worker']);
      },
      cleanup: async ({ composeArgs, env }) => {
        try {
          runComposeAction(composeArgs, env, ['start', 'perf-worker']);
          await waitForPerfStackReady(env);
        } catch {
          // Best-effort recovery in finally.
        }
      },
    },
    options,
  );

  if (result.report.backlog.maxObservedBacklog.totalActive <= 0) {
    throw new Error(
      `Smoke chaos experiment did not observe accumulated backlog during worker outage (maxObservedBacklog=${JSON.stringify(result.report.backlog.maxObservedBacklog)}).`,
    );
  }
  return result;
}
