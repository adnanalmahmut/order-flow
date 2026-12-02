import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import {
  assertApprovedTargetUrl,
  assertPerfOptIn,
  verifyLiveSimulatorIdentity,
} from '../lib/safety.mjs';
import { collectRunMetadata } from './metadata.mjs';
import { getComposeArgs } from './stack.mjs';

function parseArgs(argv) {
  const opts = {
    scenario: 'smoke',
    dataset: 'smoke',
    runId: null,
    vus: null,
    iterations: null,
    rate: null,
    warmupDuration: null,
    measureDuration: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--scenario' && next) {
      opts.scenario = next;
      i += 1;
    } else if (arg === '--dataset' && next) {
      opts.dataset = next;
      i += 1;
    } else if (arg === '--run-id' && next) {
      opts.runId = next;
      i += 1;
    } else if (arg === '--vus' && next) {
      opts.vus = next;
      i += 1;
    } else if (arg === '--iterations' && next) {
      opts.iterations = next;
      i += 1;
    } else if (arg === '--rate' && next) {
      opts.rate = next;
      i += 1;
    } else if (arg === '--warmup' && next) {
      opts.warmupDuration = next;
      i += 1;
    } else if (arg === '--duration' && next) {
      opts.measureDuration = next;
      i += 1;
    }
  }
  return opts;
}

async function fetchSimulatorStats(simulatorUrl) {
  const res = await fetch(`${simulatorUrl.replace(/\/+$/, '')}/control/stats`, {
    headers: { connection: 'close' },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch simulator stats: HTTP ${res.status}`);
  }
  return res.json();
}

export async function runK6Scenario(options = {}) {
  const env = loadPerfEnv(options.envOverrides);
  assertPerfOptIn(env);
  assertApprovedTargetUrl(env.PERF_BASE_URL, 'PERF_BASE_URL');
  assertApprovedTargetUrl(env.PERF_SIMULATOR_URL, 'PERF_SIMULATOR_URL');

  const scenario = options.scenario ?? 'smoke';
  const dataset = options.dataset ?? 'smoke';
  const scriptHostPath = resolve(
    REPO_ROOT,
    `infra/performance/k6/scenarios/${scenario}.js`,
  );
  if (!existsSync(scriptHostPath)) {
    throw new Error(`Missing k6 scenario script: ${scriptHostPath}`);
  }

  const manifestHostPath = resolve(
    REPO_ROOT,
    `.perf-results/manifests/${dataset}.json`,
  );
  if (!existsSync(manifestHostPath)) {
    throw new Error(
      `Missing dataset manifest ${manifestHostPath}. Run seed first.`,
    );
  }

  await verifyLiveSimulatorIdentity(
    env.PERF_SIMULATOR_URL,
    env.PERF_SIMULATOR_IDENTITY,
    env.PERF_PAYMENTS_SIMULATED_SCOPE,
  );

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runId = options.runId || `${scenario}-${stamp}`;
  const runDir = resolve(REPO_ROOT, `.perf-results/${runId}`);
  mkdirSync(runDir, { recursive: true });
  chmodSync(resolve(REPO_ROOT, '.perf-results'), 0o777);
  chmodSync(runDir, 0o777);

  const workload = {
    scenario,
    dataset,
    vus: options.vus ? Number(options.vus) : Number(env.PERF_VUS || 2),
    iterations: options.iterations
      ? Number(options.iterations)
      : Number(env.PERF_ITERATIONS || 2),
    rate: options.rate ? Number(options.rate) : Number(env.PERF_RATE || 10),
    warmupDuration: options.warmupDuration || env.PERF_WARMUP_DURATION || '5s',
    measureDuration: options.measureDuration || env.PERF_MEASURE_DURATION || '15s',
  };

  const preSimStats = await fetchSimulatorStats(env.PERF_SIMULATOR_URL);
  const metadata = await collectRunMetadata({
    runId,
    manifestHostPath,
    workload,
    envOverrides: options.envOverrides,
  });
  writeFileSync(
    resolve(runDir, 'metadata.json'),
    JSON.stringify(metadata, null, 2),
  );

  const composeArgs = getComposeArgs(env);
  const k6Args = [
    ...composeArgs,
    'run',
    '--rm',
    '-T',
    '-e',
    'ORDERFLOW_PERF_ENV=isolated',
    '-e',
    'PERF_BASE_URL=http://perf-lb:4100',
    '-e',
    'PERF_SIMULATOR_URL=http://perf-payment-sim:4195',
    '-e',
    `PERF_TRUSTED_ORIGIN=${env.PERF_BASE_URL}`,
    '-e',
    `PERF_MANIFEST_PATH=/results/manifests/${dataset}.json`,
    '-e',
    `PERF_RUN_ID=${runId}`,
    '-e',
    'PERF_RESULTS_DIR=/results',
    '-e',
    `PERF_SCENARIO=${scenario}`,
    '-e',
    `PERF_SEED=${metadata.dataset?.seed ?? env.PERF_SEED}`,
    '-e',
    `PERF_VUS=${workload.vus}`,
    '-e',
    `PERF_ITERATIONS=${workload.iterations}`,
    '-e',
    `PERF_RATE=${workload.rate}`,
    '-e',
    `PERF_WARMUP_DURATION=${workload.warmupDuration}`,
    '-e',
    `PERF_MEASURE_DURATION=${workload.measureDuration}`,
    '-e',
    `PERF_RATE_LIMIT_PROFILE=${env.PERF_RATE_LIMIT_PROFILE}`,
    'perf-k6',
    'run',
    `/scripts/scenarios/${scenario}.js`,
  ];

  const k6Result = spawnSync('docker', k6Args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });

  const postSimStats = await fetchSimulatorStats(env.PERF_SIMULATOR_URL);
  const summaryPath = resolve(runDir, 'k6-summary.json');
  const k6Summary = existsSync(summaryPath)
    ? JSON.parse(readFileSync(summaryPath, 'utf8'))
    : null;

  const report = {
    schemaVersion: 1,
    runId,
    scenario,
    exitCode: k6Result.status ?? 1,
    passed: k6Result.status === 0,
    metadata,
    simulatorCallsDelta: {
      createIntent:
        postSimStats.calls.createIntent - preSimStats.calls.createIntent,
      retrieveIntent:
        postSimStats.calls.retrieveIntent - preSimStats.calls.retrieveIntent,
      cancelIntent:
        postSimStats.calls.cancelIntent - preSimStats.calls.cancelIntent,
      createRefund:
        postSimStats.calls.createRefund - preSimStats.calls.createRefund,
      retrieveRefund:
        postSimStats.calls.retrieveRefund - preSimStats.calls.retrieveRefund,
    },
    k6Summary: k6Summary
      ? {
          durationSeconds: k6Summary.durationSeconds,
          throughput: k6Summary.throughput,
          latencyMs: k6Summary.latencyMs,
          outcomes: k6Summary.outcomes,
          thresholdFailures: k6Summary.thresholdFailures,
        }
      : null,
  };

  writeFileSync(
    resolve(runDir, 'report.json'),
    JSON.stringify(report, null, 2),
  );

  if (k6Result.status !== 0) {
    throw new Error(
      `k6 scenario "${scenario}" failed with exit code ${k6Result.status}. See ${runDir}/report.json`,
    );
  }

  return { runId, runDir, report };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const { runId, runDir, report } = await runK6Scenario(args);
  console.log(
    JSON.stringify({
      event: 'perf_run_completed',
      runId,
      runDir,
      passed: report.passed,
      throughput: report.k6Summary?.throughput,
      outcomes: report.k6Summary?.outcomes,
    }),
  );
}
