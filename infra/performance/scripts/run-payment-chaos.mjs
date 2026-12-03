import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import { assertChaosOptIn } from '../lib/safety.mjs';
import { runChaosExperimentById } from './run-experiment.mjs';
import { stackCommand } from './stack.mjs';

const PAYMENT_EXPERIMENTS = [
  'payment-sim-outage-recovery',
  'payment-sim-ambiguous-mutations',
  'payment-sim-slow-degradation',
  'payment-sim-restart-recovery',
];

export async function runPaymentChaosCampaign() {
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
  try {
    await stackCommand('clean', [], overrides);
    await stackCommand('up', [], overrides);

    for (const id of PAYMENT_EXPERIMENTS) {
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
        simulatorReplays: res.report.simulatorReplays,
        simulatorFaultsInjected: res.report.simulatorFaultsInjected,
        workloadMetrics: res.report.workloadMetrics,
      });
    }

    const outDir = resolve(REPO_ROOT, '.perf-results');
    mkdirSync(outDir, { recursive: true });
    const summaryPath = resolve(outDir, 'stage03-payment-chaos-summary.json');
    const summary = {
      schemaVersion: 1,
      completedAt: new Date().toISOString(),
      total: results.length,
      passed: results.filter((r) => r.passed).length,
      failed: results.filter((r) => !r.passed).length,
      results,
    };
    writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
    return { summaryPath, summary };
  } finally {
    await stackCommand('clean', [], overrides).catch(() => undefined);
  }
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { summaryPath, summary } = await runPaymentChaosCampaign();
  console.log(
    JSON.stringify(
      { event: 'stage03_payment_chaos_completed', summaryPath, ...summary },
      null,
      2,
    ),
  );
  if (summary.failed > 0) {
    process.exitCode = 1;
  }
}
