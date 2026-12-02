import { fileURLToPath } from 'node:url';
import {
  runApiAbruptSingleLoss,
  runApiGracefulSingleLoss,
  runApiTotalOutage,
} from '../experiments/api-process-failure.mjs';
import {
  runCombinedApiKillAndPaymentOutage,
  runCombinedTelemetryCollectorOutage,
  runCombinedWorkerKillAndPaymentAmbiguous,
  runCombinedWorkerKillAndQueueFlush,
} from '../experiments/combined-chaos.mjs';
import { runPostgresRestartRecovery } from '../experiments/postgres-failure.mjs';
import {
  runPaymentSimAmbiguousMutations,
  runPaymentSimOutageRecovery,
  runPaymentSimRestartRecovery,
  runPaymentSimSlowDegradation,
} from '../experiments/payment-resilience.mjs';
import {
  runAppRedisOutage,
  runQueueRedisDataLoss,
  runQueueRedisOutage,
} from '../experiments/redis-failure.mjs';
import { runSmokeWorkerRestart } from '../experiments/smoke-worker-restart.mjs';
import {
  runWorkerAbruptSingleLoss,
  runWorkerGracefulSingleLoss,
  runWorkerTotalOutage,
} from '../experiments/worker-process-failure.mjs';

const EXPERIMENTS = {
  'smoke-worker-restart': runSmokeWorkerRestart,
  'api-graceful-single-loss': runApiGracefulSingleLoss,
  'api-abrupt-single-loss': runApiAbruptSingleLoss,
  'api-total-outage': runApiTotalOutage,
  'worker-graceful-single-loss': runWorkerGracefulSingleLoss,
  'worker-abrupt-single-loss': runWorkerAbruptSingleLoss,
  'worker-total-outage': runWorkerTotalOutage,
  'queue-redis-outage': runQueueRedisOutage,
  'queue-redis-data-loss': runQueueRedisDataLoss,
  'app-redis-outage': runAppRedisOutage,
  'postgres-restart-recovery': runPostgresRestartRecovery,
  'payment-sim-outage-recovery': runPaymentSimOutageRecovery,
  'payment-sim-ambiguous-mutations': runPaymentSimAmbiguousMutations,
  'payment-sim-slow-degradation': runPaymentSimSlowDegradation,
  'payment-sim-restart-recovery': runPaymentSimRestartRecovery,
  'combined-worker-kill-and-queue-flush': runCombinedWorkerKillAndQueueFlush,
  'combined-api-kill-and-payment-outage': runCombinedApiKillAndPaymentOutage,
  'combined-worker-kill-and-payment-ambiguous': runCombinedWorkerKillAndPaymentAmbiguous,
  'combined-telemetry-collector-outage': runCombinedTelemetryCollectorOutage,
};

function parseArgs(argv) {
  const opts = {
    experiment: 'smoke-worker-restart',
    runId: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--experiment' && next) {
      opts.experiment = next;
      i += 1;
    } else if (arg === '--run-id' && next) {
      opts.runId = next;
      i += 1;
    }
  }
  return opts;
}

export async function runChaosExperimentById(experimentId, options = {}) {
  const runner = EXPERIMENTS[experimentId];
  if (!runner) {
    throw new Error(
      `Unknown chaos experiment "${experimentId}". Available: ${Object.keys(EXPERIMENTS).join(', ')}`,
    );
  }
  return runner(options);
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const { runId, runDir, report } = await runChaosExperimentById(
    args.experiment,
    { runId: args.runId },
  );
  console.log(
    JSON.stringify(
      {
        event: 'chaos_experiment_passed',
        experimentId: report.experimentId,
        runId,
        runDir,
        passed: report.passed,
        durationsMs: report.durationsMs,
        maxObservedBacklog: report.backlog.maxObservedBacklog,
      },
      null,
      2,
    ),
  );
}
