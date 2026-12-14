import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import { assertPerfOptIn } from '../lib/safety.mjs';
import { runK6Scenario } from './run-k6.mjs';
import { runSeed } from './seed.mjs';
import { stackCommand } from './stack.mjs';

export const SCALING_TOPOLOGIES = [
  // Matrix A — Fixed Total Resource Budget (1.5 app vCPU, 1024 MiB RAM, 24 app DB connections)
  {
    id: 'fixed-1a-1w',
    matrix: 'fixed_budget',
    label: '1 API (1.0c/512m) + 1 Worker (0.5c/512m)',
    allocation: {
      totalAppCpus: 1.5,
      totalAppMemMiB: 1024,
      totalAppDbConns: 24,
      postgresMaxConnections: 100,
    },
    env: {
      PERF_API_REPLICAS: '1',
      PERF_API_CPUS: '1.0',
      PERF_API_MEM: '512m',
      PERF_API_DB_POOL_MAX: '16',
      PERF_WORKER_REPLICAS: '1',
      PERF_WORKER_CPUS: '0.5',
      PERF_WORKER_MEM: '512m',
      PERF_WORKER_DB_POOL_MAX: '8',
      PERF_QUEUE_CONCURRENCY: '10',
    },
  },
  {
    id: 'fixed-2a-1w',
    matrix: 'fixed_budget',
    label: '2 APIs (0.5c/256m each) + 1 Worker (0.5c/512m)',
    allocation: {
      totalAppCpus: 1.5,
      totalAppMemMiB: 1024,
      totalAppDbConns: 24,
      postgresMaxConnections: 100,
    },
    env: {
      PERF_API_REPLICAS: '2',
      PERF_API_CPUS: '0.5',
      PERF_API_MEM: '256m',
      PERF_API_DB_POOL_MAX: '8',
      PERF_WORKER_REPLICAS: '1',
      PERF_WORKER_CPUS: '0.5',
      PERF_WORKER_MEM: '512m',
      PERF_WORKER_DB_POOL_MAX: '8',
      PERF_QUEUE_CONCURRENCY: '10',
    },
  },
  {
    id: 'fixed-2a-2w',
    matrix: 'fixed_budget',
    label: '2 APIs (0.5c/256m each) + 2 Workers (0.25c/256m each)',
    allocation: {
      totalAppCpus: 1.5,
      totalAppMemMiB: 1024,
      totalAppDbConns: 24,
      postgresMaxConnections: 100,
    },
    env: {
      PERF_API_REPLICAS: '2',
      PERF_API_CPUS: '0.5',
      PERF_API_MEM: '256m',
      PERF_API_DB_POOL_MAX: '8',
      PERF_WORKER_REPLICAS: '2',
      PERF_WORKER_CPUS: '0.25',
      PERF_WORKER_MEM: '256m',
      PERF_WORKER_DB_POOL_MAX: '4',
      PERF_QUEUE_CONCURRENCY: '5',
    },
  },
  // Matrix B — Added Resource Capacity (per-replica budget scaled alongside replica count)
  {
    id: 'added-2a-1w',
    matrix: 'added_capacity',
    label: '2 APIs (0.75c/512m each) + 1 Worker (0.5c/512m)',
    allocation: {
      totalAppCpus: 2.0,
      totalAppMemMiB: 1536,
      totalAppDbConns: 32,
      postgresMaxConnections: 100,
    },
    env: {
      PERF_API_REPLICAS: '2',
      PERF_API_CPUS: '0.75',
      PERF_API_MEM: '512m',
      PERF_API_DB_POOL_MAX: '12',
      PERF_WORKER_REPLICAS: '1',
      PERF_WORKER_CPUS: '0.5',
      PERF_WORKER_MEM: '512m',
      PERF_WORKER_DB_POOL_MAX: '8',
      PERF_QUEUE_CONCURRENCY: '10',
    },
  },
  {
    id: 'added-2a-2w',
    matrix: 'added_capacity',
    label: '2 APIs (0.75c/512m each) + 2 Workers (0.5c/512m each)',
    allocation: {
      totalAppCpus: 2.5,
      totalAppMemMiB: 2048,
      totalAppDbConns: 40,
      postgresMaxConnections: 100,
    },
    env: {
      PERF_API_REPLICAS: '2',
      PERF_API_CPUS: '0.75',
      PERF_API_MEM: '512m',
      PERF_API_DB_POOL_MAX: '12',
      PERF_WORKER_REPLICAS: '2',
      PERF_WORKER_CPUS: '0.5',
      PERF_WORKER_MEM: '512m',
      PERF_WORKER_DB_POOL_MAX: '8',
      PERF_QUEUE_CONCURRENCY: '10',
    },
  },
  {
    id: 'added-2a-4w',
    matrix: 'added_capacity',
    label: '2 APIs (0.75c/512m each) + 4 Workers (0.25c/256m each)',
    allocation: {
      totalAppCpus: 2.5,
      totalAppMemMiB: 2048,
      totalAppDbConns: 48,
      postgresMaxConnections: 100,
    },
    env: {
      PERF_API_REPLICAS: '2',
      PERF_API_CPUS: '0.75',
      PERF_API_MEM: '512m',
      PERF_API_DB_POOL_MAX: '12',
      PERF_WORKER_REPLICAS: '4',
      PERF_WORKER_CPUS: '0.25',
      PERF_WORKER_MEM: '256m',
      PERF_WORKER_DB_POOL_MAX: '6',
      PERF_QUEUE_CONCURRENCY: '6',
    },
  },
];

function parseArgs(argv) {
  const opts = {
    topologies: null,
    quick: false,
    runPrefix: `scaling-${new Date().toISOString().replace(/[:.]/g, '-')}`,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--topologies' && argv[i + 1]) {
      opts.topologies = new Set(argv[i + 1].split(',').map((s) => s.trim()));
      i += 1;
    } else if (argv[i] === '--quick') {
      opts.quick = true;
    } else if (argv[i] === '--prefix' && argv[i + 1]) {
      opts.runPrefix = argv[i + 1];
      i += 1;
    }
  }
  return opts;
}

function summarizeRun(res) {
  return {
    runId: res.runId,
    passed: res.report.passed,
    acceptance: res.report.acceptance,
    exitCode: res.report.exitCode,
    throughput: res.report.k6Summary?.throughput ?? null,
    latencyMs: res.report.k6Summary?.latencyMs ?? null,
    outcomes: res.report.k6Summary?.outcomes ?? null,
    thresholdFailures: res.report.k6Summary?.thresholdFailures ?? [],
    containerStats: res.report.containerStats ?? null,
    pgStatDelta: res.report.pgStatDelta ?? null,
    drainResult: res.report.drainResult ?? null,
    prometheusSummary: res.report.prometheusSummary ?? null,
    invariantsPassed: res.report.invariantCheck?.passed ?? null,
  };
}

export async function runScalingMatrix(options = {}) {
  const baseEnv = loadPerfEnv({
    ...options.envOverrides,
    ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
  });
  assertPerfOptIn(baseEnv, { destructive: true });

  const outDir = resolve(REPO_ROOT, '.perf-results');
  mkdirSync(outDir, { recursive: true });
  const summaryPath = resolve(outDir, 'scaling-matrix-summary.json');

  const quick = Boolean(options.quick);
  const workloads = quick
    ? [
        { key: 'public-browse-100', scenario: 'public-browse', rate: '100', warmup: '5s', duration: '15s', preVUs: '25', maxVUs: '80', write: false },
        { key: 'mixed-commerce-30', scenario: 'mixed-commerce', rate: '30', warmup: '5s', duration: '15s', preVUs: '35', maxVUs: '100', write: true },
      ]
    : [
        { key: 'public-browse-200', scenario: 'public-browse', rate: '200', warmup: '10s', duration: '25s', preVUs: '40', maxVUs: '150', write: false },
        { key: 'mixed-commerce-60', scenario: 'mixed-commerce', rate: '60', warmup: '10s', duration: '35s', preVUs: '60', maxVUs: '180', write: true },
        { key: 'full-purchase-8', scenario: 'full-purchase', rate: '8', warmup: '10s', duration: '35s', preVUs: '45', maxVUs: '120', write: true },
      ];

  const results = {
    startedAt: new Date().toISOString(),
    runtimeImage: baseEnv.PERF_RUNTIME_IMAGE,
    observability: baseEnv.PERF_OBSERVABILITY === 'true',
    quick,
    topologies: [],
  };
  const persist = () => writeFileSync(summaryPath, JSON.stringify(results, null, 2));

  const selected = SCALING_TOPOLOGIES.filter(
    (t) => !options.topologies || options.topologies.has(t.id),
  );

  for (const topology of selected) {
    console.log(`\n=== Topology ${topology.id}: ${topology.label} ===`);
    const topoEnv = {
      ...options.envOverrides,
      ...topology.env,
      ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
    };

    await stackCommand('down', [], topoEnv);
    await stackCommand('up', [], topoEnv);
    await runSeed({ dataset: 'standard', envOverrides: topoEnv });

    const topoRecord = {
      id: topology.id,
      matrix: topology.matrix,
      label: topology.label,
      allocation: topology.allocation,
      env: topology.env,
      workloads: {},
    };

    for (const w of workloads) {
      const runId = `${options.runPrefix}__${topology.id}__${w.key}`;
      console.log(`  -> Running ${w.key} (${w.scenario} @ ${w.rate}/s)...`);
      try {
        const res = await runK6Scenario({
          scenario: w.scenario,
          dataset: 'standard',
          runId,
          rate: w.rate,
          warmupDuration: w.warmup,
          measureDuration: w.duration,
          preAllocatedVUs: w.preVUs,
          maxVUs: w.maxVUs,
          drainBacklog: w.write,
          drainTimeoutMs: 60_000,
          verifyInvariants: w.write,
          resetPgStats: true,
          envOverrides: topoEnv,
        });
        topoRecord.workloads[w.key] = summarizeRun(res);
      } catch (err) {
        const fallback = resolve(REPO_ROOT, `.perf-results/${runId}/report.json`);
        const partial = existsSync(fallback)
          ? JSON.parse(readFileSync(fallback, 'utf8'))
          : null;
        topoRecord.workloads[w.key] = {
          runId,
          ...(partial ? summarizeRun({ runId, report: partial }) : {}),
          passed: false,
          error: err.message,
        };
      }
    }

    results.topologies.push(topoRecord);
    persist();
  }

  results.finishedAt = new Date().toISOString();
  persist();
  console.log(`\nScaling matrix summary written to ${summaryPath}`);
  return { summaryPath, results };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  await runScalingMatrix(args);
}
