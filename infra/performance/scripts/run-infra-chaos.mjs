import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import { assertChaosOptIn } from '../lib/safety.mjs';
import { runChaosExperimentById } from './run-experiment.mjs';
import { stackCommand } from './stack.mjs';

const STANDARD_EXPERIMENTS = [
  'api-graceful-single-loss',
  'api-abrupt-single-loss',
  'api-total-outage',
  'worker-graceful-single-loss',
  'worker-abrupt-single-loss',
  'worker-total-outage',
  'postgres-restart-recovery',
];

const REDIS_QUEUE_EXPERIMENTS = [
  'queue-redis-outage',
  'queue-redis-data-loss',
];

const REDIS_APP_EXPERIMENTS = [
  'app-redis-outage',
];

export async function runInfraChaosCampaign() {
  const env = loadPerfEnv();
  assertChaosOptIn(env);

  const results = [];

  try {
    // 1. 2 API + 2 Worker standard topology
    const stdOverrides = {
      PERF_API_REPLICAS: '2',
      PERF_WORKER_REPLICAS: '2',
      PERF_API_DB_POOL_MAX: '12',
      PERF_WORKER_DB_POOL_MAX: '8',
      PERF_RELIABILITY: 'false',
    };
    await stackCommand('clean', [], stdOverrides);
    await stackCommand('up', [], stdOverrides);

    for (const id of STANDARD_EXPERIMENTS) {
      const res = await runChaosExperimentById(id, { envOverrides: stdOverrides });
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

    // 2a. Separate Application Redis + Queue Redis topology (Queue Redis outage & flush)
    const queueRedisOverrides = {
      ...stdOverrides,
      PERF_RELIABILITY: 'true',
    };
    await stackCommand('clean', [], queueRedisOverrides);
    await stackCommand('up', [], queueRedisOverrides);

    for (const id of REDIS_QUEUE_EXPERIMENTS) {
      const res = await runChaosExperimentById(id, {
        envOverrides: queueRedisOverrides,
      });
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

    // 2b. Separate Application Redis + Queue Redis with normal rate-limits (fail-closed verification)
    const appRedisOverrides = {
      ...queueRedisOverrides,
      PERF_RATE_LIMIT_PROFILE: 'normal',
      PERF_THROTTLE_LIMIT: '100',
      PERF_AUTH_RATE_LIMIT_ENABLED: 'true',
    };
    await stackCommand('clean', [], appRedisOverrides);
    await stackCommand('up', [], appRedisOverrides);

    for (const id of REDIS_APP_EXPERIMENTS) {
      const res = await runChaosExperimentById(id, {
        envOverrides: appRedisOverrides,
      });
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

    const outDir = resolve(REPO_ROOT, '.perf-results');
    mkdirSync(outDir, { recursive: true });
    const summaryPath = resolve(outDir, 'stage02-infra-chaos-summary.json');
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
    await stackCommand('clean', [], { PERF_RELIABILITY: 'true' }).catch(
      () => undefined,
    );
  }
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { summaryPath, summary } = await runInfraChaosCampaign();
  console.log(
    JSON.stringify(
      { event: 'stage02_infra_chaos_completed', summaryPath, ...summary },
      null,
      2,
    ),
  );
  if (summary.failed > 0) {
    process.exitCode = 1;
  }
}
