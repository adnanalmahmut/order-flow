import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import { assertPerfOptIn } from '../lib/safety.mjs';
import { runK6Scenario } from './run-k6.mjs';
import { runSeed } from './seed.mjs';
import { getComposeArgs, waitForPerfStackReady } from './stack.mjs';

function recreateAppForTuning(envOverrides) {
  const env = loadPerfEnv({
    ...envOverrides,
    ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
  });
  const args = [
    ...getComposeArgs(env),
    'up',
    '-d',
    '--force-recreate',
    '--wait',
    'perf-api',
    'perf-worker',
    'perf-lb',
  ];
  const res = spawnSync('docker', args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    throw new Error(`Failed to recreate perf app stack (exit ${res.status})`);
  }
  spawnSync(
    'docker',
    [...getComposeArgs(env), 'exec', '-T', 'perf-lb', 'nginx', '-s', 'reload'],
    { cwd: REPO_ROOT, env: { ...process.env, ...env }, stdio: 'inherit' },
  );
  return env;
}

function summarizeReport(caseName, scenario, envOverrides, report) {
  return {
    caseName,
    scenario,
    envOverrides,
    passed: report.passed,
    throughput: report.k6Summary?.throughput ?? null,
    httpLatencyMs: report.k6Summary?.latencyMs?.http ?? null,
    workflowLatencyMs: report.k6Summary?.latencyMs?.workflow ?? null,
    checkoutLatencyMs: report.k6Summary?.latencyMs?.checkout ?? null,
    outcomes: report.k6Summary?.outcomes ?? null,
    containerStats: report.containerStats?.perService ?? null,
    prometheusSummary: report.prometheusSummary ?? null,
    invariantsPassed: report.invariantCheck?.passed ?? null,
  };
}

export async function runRuntimeTuningExperiment(options = {}) {
  const baseEnv = loadPerfEnv({
    ...options.envOverrides,
    ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
  });
  assertPerfOptIn(baseEnv, { destructive: true });

  const image = options.runtimeImage || baseEnv.PERF_RUNTIME_IMAGE;
  const experiments = [
    {
      name: 'default_pools_full_purchase_5',
      scenario: 'full-purchase',
      rate: '5',
      warmup: '10s',
      duration: '25s',
      preVUs: '45',
      maxVUs: '120',
      write: true,
      reseed: true,
      overrides: {
        PERF_RUNTIME_IMAGE: image,
        PERF_OBSERVABILITY: 'true',
        PERF_API_DB_POOL_MAX: '10',
        PERF_WORKER_DB_POOL_MAX: '5',
        PERF_QUEUE_CONCURRENCY: '5',
        PERF_OUTBOX_RELAY_BATCH_SIZE: '50',
      },
    },
    {
      name: 'api_pool_16_full_purchase_5',
      scenario: 'full-purchase',
      rate: '5',
      warmup: '10s',
      duration: '25s',
      preVUs: '45',
      maxVUs: '120',
      write: true,
      reseed: true,
      overrides: {
        PERF_RUNTIME_IMAGE: image,
        PERF_OBSERVABILITY: 'true',
        PERF_API_DB_POOL_MAX: '16',
        PERF_WORKER_DB_POOL_MAX: '5',
        PERF_QUEUE_CONCURRENCY: '5',
        PERF_OUTBOX_RELAY_BATCH_SIZE: '50',
      },
    },
    {
      name: 'api_pool_20_full_purchase_5',
      scenario: 'full-purchase',
      rate: '5',
      warmup: '10s',
      duration: '25s',
      preVUs: '45',
      maxVUs: '120',
      write: true,
      reseed: true,
      overrides: {
        PERF_RUNTIME_IMAGE: image,
        PERF_OBSERVABILITY: 'true',
        PERF_API_DB_POOL_MAX: '20',
        PERF_WORKER_DB_POOL_MAX: '5',
        PERF_QUEUE_CONCURRENCY: '5',
        PERF_OUTBOX_RELAY_BATCH_SIZE: '50',
      },
    },
    {
      name: 'worker_pool_8_conc_10_full_purchase_5',
      scenario: 'full-purchase',
      rate: '5',
      warmup: '10s',
      duration: '25s',
      preVUs: '45',
      maxVUs: '120',
      write: true,
      reseed: true,
      overrides: {
        PERF_RUNTIME_IMAGE: image,
        PERF_OBSERVABILITY: 'true',
        PERF_API_DB_POOL_MAX: '16',
        PERF_WORKER_DB_POOL_MAX: '8',
        PERF_QUEUE_CONCURRENCY: '10',
        PERF_OUTBOX_RELAY_BATCH_SIZE: '50',
      },
    },
    {
      name: 'outbox_batch_50_checkout_20',
      scenario: 'single-store-checkout',
      rate: '20',
      warmup: '10s',
      duration: '25s',
      preVUs: '30',
      maxVUs: '120',
      write: true,
      reseed: true,
      overrides: {
        PERF_RUNTIME_IMAGE: image,
        PERF_OBSERVABILITY: 'true',
        PERF_API_DB_POOL_MAX: '16',
        PERF_WORKER_DB_POOL_MAX: '8',
        PERF_QUEUE_CONCURRENCY: '10',
        PERF_OUTBOX_RELAY_BATCH_SIZE: '50',
      },
    },
    {
      name: 'outbox_batch_100_checkout_20',
      scenario: 'single-store-checkout',
      rate: '20',
      warmup: '10s',
      duration: '25s',
      preVUs: '30',
      maxVUs: '120',
      write: true,
      reseed: false,
      overrides: {
        PERF_RUNTIME_IMAGE: image,
        PERF_OBSERVABILITY: 'true',
        PERF_API_DB_POOL_MAX: '16',
        PERF_WORKER_DB_POOL_MAX: '8',
        PERF_QUEUE_CONCURRENCY: '10',
        PERF_OUTBOX_RELAY_BATCH_SIZE: '100',
      },
    },
    {
      name: 'telemetry_enabled_mixed_50',
      scenario: 'mixed-commerce',
      rate: '50',
      warmup: '10s',
      duration: '25s',
      preVUs: '50',
      maxVUs: '180',
      write: true,
      reseed: true,
      overrides: {
        PERF_RUNTIME_IMAGE: image,
        PERF_OBSERVABILITY: 'true',
        PERF_OTEL_SDK_DISABLED: 'false',
        PERF_API_DB_POOL_MAX: '16',
        PERF_WORKER_DB_POOL_MAX: '8',
        PERF_QUEUE_CONCURRENCY: '10',
        PERF_OUTBOX_RELAY_BATCH_SIZE: '50',
      },
    },
    {
      name: 'telemetry_disabled_mixed_50',
      scenario: 'mixed-commerce',
      rate: '50',
      warmup: '10s',
      duration: '25s',
      preVUs: '50',
      maxVUs: '180',
      write: true,
      reseed: false,
      overrides: {
        PERF_RUNTIME_IMAGE: image,
        PERF_OBSERVABILITY: 'false',
        PERF_OTEL_SDK_DISABLED: 'true',
        PERF_API_DB_POOL_MAX: '16',
        PERF_WORKER_DB_POOL_MAX: '8',
        PERF_QUEUE_CONCURRENCY: '10',
        PERF_OUTBOX_RELAY_BATCH_SIZE: '50',
      },
    },
  ];

  const results = [];
  for (const exp of experiments) {
    console.log(`\n=== Runtime Tuning Case: ${exp.name} ===`);
    const tunedEnv = recreateAppForTuning(exp.overrides);
    await waitForPerfStackReady(tunedEnv);
    if (exp.reseed) {
      await runSeed({
        dataset: 'standard',
        envOverrides: {
          ...exp.overrides,
          ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
        },
      });
    }
    try {
      const res = await runK6Scenario({
        scenario: exp.scenario,
        dataset: 'standard',
        runId: `tuning-${exp.name}`,
        rate: exp.rate,
        warmupDuration: exp.warmup,
        measureDuration: exp.duration,
        preAllocatedVUs: exp.preVUs,
        maxVUs: exp.maxVUs,
        drainBacklog: exp.write,
        drainTimeoutMs: 60_000,
        verifyInvariants: exp.write,
        resetPgStats: true,
        envOverrides: exp.overrides,
      });
      results.push(summarizeReport(exp.name, exp.scenario, exp.overrides, res.report));
    } catch (err) {
      console.error(`Tuning case ${exp.name} failed: ${err.message}`);
      results.push({ caseName: exp.name, scenario: exp.scenario, passed: false, error: err.message });
    }
  }

  const outPath = resolve(REPO_ROOT, '.perf-results/runtime-tuning-experiment.json');
  mkdirSync(resolve(REPO_ROOT, '.perf-results'), { recursive: true });
  writeFileSync(outPath, JSON.stringify({ schemaVersion: 1, runtimeImage: image, results }, null, 2));
  console.log(`Runtime tuning report written to ${outPath}`);
  return results;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  await runRuntimeTuningExperiment({ runtimeImage: process.env.PERF_RUNTIME_IMAGE });
}
