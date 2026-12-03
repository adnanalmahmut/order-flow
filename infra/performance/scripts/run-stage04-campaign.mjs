import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import { assertChaosOptIn } from '../lib/safety.mjs';
import { runPgBackupRestoreDrill } from './pg-backup-restore-drill.mjs';
import { runChaosExperimentById } from './run-experiment.mjs';
import { runK6Scenario } from './run-k6.mjs';
import { runSeed } from './seed.mjs';
import { stackCommand } from './stack.mjs';

const STAGE04_COMBINED_EXPERIMENTS = [
  'combined-worker-kill-and-queue-flush',
  'combined-api-kill-and-payment-outage',
  'combined-worker-kill-and-payment-ambiguous',
];

const TELEMETRY_EXPERIMENT = 'combined-telemetry-collector-outage';

const RECOVERY_OBJECTIVES = {
  apiSingleLossHealthyMaxMs: 15_000,
  apiTotalOutageHealthyMaxMs: 15_000,
  workerDrainMaxMs: 60_000,
  redisDrainMaxMs: 90_000,
  paymentDrainMaxMs: 60_000,
  combinedDrainMaxMs: 90_000,
  telemetryHealthyMaxMs: 30_000,
  maxInvariantFailures: 0,
};

function evaluateObjectives(results) {
  return results.map((entry) => {
    let targetDrainMs = RECOVERY_OBJECTIVES.combinedDrainMaxMs;
    if (entry.experimentId.startsWith('api-')) {
      targetDrainMs = RECOVERY_OBJECTIVES.apiTotalOutageHealthyMaxMs;
    } else if (entry.experimentId.startsWith('worker-')) {
      targetDrainMs = RECOVERY_OBJECTIVES.workerDrainMaxMs;
    } else if (entry.experimentId.startsWith('payment-')) {
      targetDrainMs = RECOVERY_OBJECTIVES.paymentDrainMaxMs;
    }
    const actualDrainMs = entry.durationsMs?.timeToBacklogDrainMs ?? null;
    const withinObjective =
      entry.passed === true &&
      actualDrainMs !== null &&
      actualDrainMs <= targetDrainMs;
    return {
      experimentId: entry.experimentId,
      targetDrainMs,
      actualDrainMs,
      actualHealthyMs: entry.durationsMs?.timeToReadinessMs ?? entry.durationsMs?.timeToHealthyMs ?? null,
      actualStableServiceMs: entry.durationsMs?.timeToStableServiceMs ?? null,
      withinObjective,
    };
  });
}

export async function runStage04Campaign() {
  const env = loadPerfEnv();
  assertChaosOptIn(env);

  const overrides = {
    PERF_API_REPLICAS: '2',
    PERF_WORKER_REPLICAS: '2',
    PERF_API_DB_POOL_MAX: '12',
    PERF_WORKER_DB_POOL_MAX: '8',
    PERF_RELIABILITY: 'true',
  };

  const results = [];
  let baselineSummary = null;
  let backupDrillSummary = null;

  try {
    await stackCommand('clean', [], overrides);
    await stackCommand('up', [], overrides);

    // 1. Healthy baseline under conservative 2 API + 2 Worker load (16 mixed-commerce/s).
    await runSeed({
      dataset: 'smoke',
      seed: 20261204,
      envOverrides: { ...overrides, ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true' },
    });
    const baselineRun = await runK6Scenario({
      scenario: 'mixed-commerce',
      dataset: 'smoke',
      rate: '16',
      warmupDuration: '2s',
      measureDuration: '10s',
      preAllocatedVUs: '8',
      maxVUs: '16',
      drainBacklog: true,
      verifyInvariants: true,
      envOverrides: overrides,
    });
    baselineSummary = {
      runId: baselineRun.runId,
      passed: baselineRun.report.passed,
      throughput: baselineRun.report.k6Summary?.throughput ?? null,
      latencyMs: baselineRun.report.k6Summary?.latencyMs ?? null,
      drainMs: baselineRun.report.drainResult?.drainMs ?? null,
    };

    // 2. Combined-fault chaos suite under active load.
    for (const id of STAGE04_COMBINED_EXPERIMENTS) {
      const res = await runChaosExperimentById(id, { envOverrides: overrides });
      results.push({
        experimentId: id,
        runId: res.runId,
        passed: res.passed,
        acceptanceFailures: res.report.acceptanceFailures,
        durationsMs: res.report.durationsMs,
        maxObservedBacklog: res.report.backlog.maxObservedBacklog,
        financialAudit: res.report.financialAudit,
        trackedCheckouts: res.report.trackedCheckouts,
        workloadMetrics: res.report.workloadMetrics,
      });
    }

    // 3. Isolated PostgreSQL backup & restore drill before tearing down isolated DB.
    backupDrillSummary = await runPgBackupRestoreDrill({ envOverrides: overrides });

    // 4. Telemetry collector outage experiment with local LGTM + observability overlay.
    const obsOverrides = {
      ...overrides,
      PERF_OBSERVABILITY: 'true',
      PERF_K6_PROMETHEUS_RW: 'false',
    };
    execFileSync(
      'docker',
      ['compose', '-f', 'infra/compose/compose.observability.yaml', 'up', '-d', '--wait'],
      { cwd: REPO_ROOT, stdio: 'inherit' },
    );
    await stackCommand('clean', [], obsOverrides);
    await stackCommand('up', [], obsOverrides);

    const telRes = await runChaosExperimentById(TELEMETRY_EXPERIMENT, {
      envOverrides: obsOverrides,
    });
    results.push({
      experimentId: TELEMETRY_EXPERIMENT,
      runId: telRes.runId,
      passed: telRes.passed,
      acceptanceFailures: telRes.report.acceptanceFailures,
      durationsMs: telRes.report.durationsMs,
      maxObservedBacklog: telRes.report.backlog.maxObservedBacklog,
      financialAudit: telRes.report.financialAudit,
      trackedCheckouts: telRes.report.trackedCheckouts,
      workloadMetrics: telRes.report.workloadMetrics,
    });

    const objectivesEvaluation = evaluateObjectives(results);
    const outDir = resolve(REPO_ROOT, '.perf-results');
    mkdirSync(outDir, { recursive: true });
    const summaryPath = resolve(outDir, 'stage04-verification-summary.json');
    const summary = {
      schemaVersion: 1,
      completedAt: new Date().toISOString(),
      baselineSummary,
      backupDrillSummary: {
        passed: backupDrillSummary.passed,
        sourceDb: backupDrillSummary.sourceDb,
        restoreDb: backupDrillSummary.restoreDb,
        mismatches: backupDrillSummary.mismatches,
        invariantPassed: backupDrillSummary.invariantPassed,
      },
      recoveryObjectives: RECOVERY_OBJECTIVES,
      objectivesEvaluation,
      total: results.length,
      passed: results.filter((r) => r.passed).length,
      failed: results.filter((r) => !r.passed).length,
      results,
    };
    writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
    return { summaryPath, summary };
  } finally {
    await stackCommand('clean', [], {
      ...overrides,
      PERF_OBSERVABILITY: 'true',
    }).catch(() => undefined);
    try {
      execFileSync(
        'docker',
        ['compose', '-f', 'infra/compose/compose.observability.yaml', 'down'],
        { cwd: REPO_ROOT, stdio: 'ignore' },
      );
    } catch {
      // Best-effort stop local LGTM if started.
    }
  }
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { summaryPath, summary } = await runStage04Campaign();
  console.log(
    JSON.stringify(
      { event: 'stage04_verification_completed', summaryPath, ...summary },
      null,
      2,
    ),
  );
  if (
    summary.failed > 0 ||
    !summary.baselineSummary?.passed ||
    !summary.backupDrillSummary?.passed
  ) {
    process.exitCode = 1;
  }
}
