import { evaluateRun } from '../lib/acceptance.mjs';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import {
  assertApprovedTargetUrl,
  assertPerfOptIn,
  verifyLiveSimulatorIdentity,
} from '../lib/safety.mjs';
import {
  captureDbAndRedisSnapshot,
  computePgStatDelta,
  queryPrometheusRunSummary,
  resetPgStatStatements,
  startContainerStatsSampler,
} from './diagnostics.mjs';
import { collectRunMetadata } from './metadata.mjs';
import { getComposeArgs } from './stack.mjs';
import { verifyDatabaseInvariants, waitForBacklogDrain } from './verify-invariants.mjs';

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
    preAllocatedVUs: null,
    maxVUs: null,
    verifyInvariants: false,
    drainBacklog: false,
    resetPgStats: false,
    extraEnv: {},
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
    } else if (arg === '--preallocated-vus' && next) {
      opts.preAllocatedVUs = next;
      i += 1;
    } else if (arg === '--max-vus' && next) {
      opts.maxVUs = next;
      i += 1;
    } else if (arg === '--verify-invariants') {
      opts.verifyInvariants = true;
    } else if (arg === '--drain-backlog') {
      opts.drainBacklog = true;
    } else if (arg === '--reset-pg-stats') {
      opts.resetPgStats = true;
    } else if (arg === '--extra-env' && next) {
      const eq = next.indexOf('=');
      if (eq > 0) {
        opts.extraEnv[next.slice(0, eq)] = next.slice(eq + 1);
      }
      i += 1;
    }
  }
  return opts;
}

function runDockerAsync(args, env, hooks = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const observeOutput =
      typeof hooks.onSetupComplete === 'function' ||
      typeof hooks.onOutputLine === 'function';
    const child = spawn('docker', args, {
      cwd: REPO_ROOT,
      env,
      stdio: observeOutput ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });

    let setupSignaled = false;
    const scanOutput = (stream, dest) => {
      let buf = '';
      stream.on('data', (chunk) => {
        dest.write(chunk);
        buf += chunk.toString('utf8');
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!setupSignaled && line.includes('__ORDERFLOW_K6_SETUP_DONE__')) {
            setupSignaled = true;
            hooks.onSetupComplete?.({ atMs: Date.now() });
          }
          hooks.onOutputLine?.(line);
        }
      });
    };

    if (observeOutput) {
      scanOutput(child.stdout, process.stdout);
      scanOutput(child.stderr, process.stderr);
    }

    child.on('error', rejectPromise);
    child.on('close', (status) => resolvePromise({ status: status ?? 1 }));
  });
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
  if (![scenario, dataset, options.runId ?? 'auto'].every(value => /^[a-z0-9][a-z0-9_.-]*$/i.test(value))) {
    throw new Error('Invalid scenario, dataset or run ID');
  }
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
  chmodSync(runDir, 0o700);

  if (existsSync(resolve(runDir, 'k6-summary.json'))) throw new Error('Run ID already has a summary');
  const workload = {
    scenario,
    dataset,
    vus: options.vus ? Number(options.vus) : Number(env.PERF_VUS || 2),
    iterations: options.iterations
      ? Number(options.iterations)
      : Number(env.PERF_ITERATIONS || 2),
    rate: options.rate ? Number(options.rate) : Number(env.PERF_RATE || 10),
    warmupDuration: options.warmupDuration || env.PERF_WARMUP_DURATION || '10s',
    measureDuration: options.measureDuration || env.PERF_MEASURE_DURATION || '30s',
  };

  if (options.resetPgStats) {
    await resetPgStatStatements(options.envOverrides);
  }

  const preSimStats = await fetchSimulatorStats(env.PERF_SIMULATOR_URL);
  const preDbSnapshot = await captureDbAndRedisSnapshot(options.envOverrides);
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
  const extraK6EnvArgs = [];
  if (options.preAllocatedVUs) {
    extraK6EnvArgs.push('-e', `PERF_PREALLOCATED_VUS=${options.preAllocatedVUs}`);
  }
  if (options.maxVUs) {
    extraK6EnvArgs.push('-e', `PERF_MAX_VUS=${options.maxVUs}`);
  }
  if (options.customerOffset !== undefined && options.customerOffset !== null) {
    extraK6EnvArgs.push('-e', `PERF_CUSTOMER_OFFSET=${options.customerOffset}`);
  }
  for (const [k, v] of Object.entries(options.extraEnv ?? {})) {
    extraK6EnvArgs.push('-e', `${k}=${v}`);
  }

  const k6PrometheusRwEnabled =
    env.PERF_OBSERVABILITY === 'true' && env.PERF_K6_PROMETHEUS_RW !== 'false';
  const k6OutputArgs = [];
  if (k6PrometheusRwEnabled) {
    k6OutputArgs.push('-o', 'experimental-prometheus-rw', '--tag', `scenario=${scenario}`);
  }
  const timelinePath = options.captureTimeline
    ? resolve(runDir, 'k6-events.json')
    : null;
  if (options.captureTimeline) {
    k6OutputArgs.push('--out', `json=/results/${runId}/k6-events.json`);
  }

  const k6Args = [
    ...composeArgs,
    'run',
    '--rm',
    '--user',
    `${process.getuid()}:${process.getgid()}`,
    '-T',
    ...(options.noDeps ? ['--no-deps'] : []),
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
    ...extraK6EnvArgs,
    'perf-k6',
    'run',
    '--summary-trend-stats=avg,min,med,p(90),p(95),p(99),max',
    ...k6OutputArgs,
    `/scripts/scenarios/${scenario}.js`,
  ];

  const startedMs = Date.now();
  let setupCompletedAtMs = null;
  const stopStatsSampler = startContainerStatsSampler(2_000);
  let k6Result, containerStats;
  try {
    if (typeof options.onK6Starting === 'function') {
      options.onK6Starting();
    }
    k6Result = await runDockerAsync(
      k6Args,
      { ...process.env, ...env },
      {
        onSetupComplete: ({ atMs }) => {
          setupCompletedAtMs = atMs;
          if (typeof options.onSetupComplete === 'function') {
            options.onSetupComplete({ atMs });
          }
        },
      },
    );
  } finally {
    containerStats = await stopStatsSampler();
  }
  const endedMs = Date.now();

  let drainResult = null;
  if (options.drainBacklog) {
    drainResult = await waitForBacklogDrain({
      timeoutMs: options.drainTimeoutMs ?? 60_000,
      envOverrides: options.envOverrides,
    });
  }

  const postSimStats = await fetchSimulatorStats(env.PERF_SIMULATOR_URL);
  const postDbSnapshot = await captureDbAndRedisSnapshot(options.envOverrides);
  const pgStatDelta = computePgStatDelta(preDbSnapshot, postDbSnapshot);
  const prometheusSummary =
    env.PERF_OBSERVABILITY === 'true'
      ? await queryPrometheusRunSummary(startedMs, endedMs)
      : null;

  const summaryPath = resolve(runDir, 'k6-summary.json');
  const k6Summary = existsSync(summaryPath)
    ? JSON.parse(readFileSync(summaryPath, 'utf8'))
    : null;

  const acceptance = evaluateRun(k6Summary, scenario, runId);
  const replay = scenario === 'idempotency-replay' ? {
    runId, manifest: JSON.parse(readFileSync(manifestHostPath, 'utf8')), metrics: k6Summary?.rawMetrics,
  } : undefined;

  let invariantCheck = null;
  if (options.verifyInvariants || replay) {
    invariantCheck = await verifyDatabaseInvariants({
      envOverrides: options.envOverrides,
      simulatorStats: postSimStats,
      replay,
      allowOrphanedSimulatorObjects: options.allowOrphanedSimulatorObjects,
      expectedTerminals: options.expectedTerminals,
      requireDrained: options.drainBacklog === true,
      allowFailure: true,
    });
  }

  const passed =
    k6Result.status === 0 && acceptance.passed &&
    (drainResult === null || drainResult.drained === true) &&
    (invariantCheck === null || invariantCheck.passed === true);
  const thresholdOnlyExit = k6Result.status === 0 || k6Result.status === 99;
  const completedCleanly =
    passed ||
    (options.exploratoryOverload === true &&
      thresholdOnlyExit &&
      k6Summary !== null &&
      k6Summary.scenario === scenario &&
      k6Summary.runId === runId &&
      (drainResult === null || drainResult.drained === true) &&
      (invariantCheck === null || invariantCheck.passed === true)) ||
    (options.deferAcceptanceToChaosRunner === true && k6Summary !== null &&
      (drainResult === null || drainResult.drained === true) &&
      (invariantCheck === null || invariantCheck.passed === true));

  const report = {
    schemaVersion: 1,
    runId,
    scenario,
    workload,
    exitCode: k6Result.status ?? 1,
    passed,
    acceptance,
    startedAtMs: startedMs,
    endedAtMs: endedMs,
    setupCompletedAtMs,
    timelinePath,
    prometheusRemoteWrite: k6PrometheusRwEnabled,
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
    containerStats,
    pgStatDelta,
    postDbSnapshot: {
      pgActivity: postDbSnapshot.pgActivity,
      ungrantedLocks: postDbSnapshot.ungrantedLocks,
      topStatements: postDbSnapshot.topStatements,
      redis: postDbSnapshot.redis,
    },
    drainResult,
    prometheusSummary,
    invariantCheck,
    k6Summary: k6Summary
      ? {
          durationSeconds: k6Summary.durationSeconds,
          measureDurationSeconds: k6Summary.measureDurationSeconds,
          throughput: k6Summary.throughput,
          latencyMs: k6Summary.latencyMs,
          outcomes: k6Summary.outcomes,
          thresholdFailures: k6Summary.thresholdFailures,
          spikePhases: k6Summary.spikePhases ?? null,
        }
      : null,
  };

  writeFileSync(
    resolve(runDir, 'report.json'),
    JSON.stringify(report, null, 2),
  );

  if (!completedCleanly) {
    throw new Error(
      `k6 scenario "${scenario}" failed (exit=${k6Result.status}, drained=${drainResult?.drained ?? 'n/a'}, invariantsPassed=${invariantCheck?.passed ?? 'n/a'}). See ${runDir}/report.json`,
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
