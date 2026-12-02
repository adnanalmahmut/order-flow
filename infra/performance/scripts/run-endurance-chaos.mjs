import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import { assertChaosOptIn } from '../lib/safety.mjs';
import { runChaosExperimentById } from './run-experiment.mjs';
import { stackCommand } from './stack.mjs';

const FAULT_ROTATION = [
  'worker-abrupt-single-loss',
  'queue-redis-data-loss',
  'payment-sim-ambiguous-mutations',
  'api-graceful-single-loss',
  'payment-sim-outage-recovery',
];

function parseArgs(argv) {
  let durationMinutes = 60;
  let maxCycles = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--duration-minutes' && next) {
      durationMinutes = Math.max(1, Number(next));
      i += 1;
    } else if (arg === '--max-cycles' && next) {
      maxCycles = Math.max(1, Number(next));
      i += 1;
    }
  }
  return { durationMinutes, maxCycles };
}

function readContainerMemoryBytes() {
  try {
    const raw = execFileSync(
      'docker',
      [
        'stats',
        '--no-stream',
        '--format',
        '{{.Name}}|{{.MemUsage}}',
      ],
      { encoding: 'utf8' },
    );
    const out = {};
    for (const line of raw.split(/\r?\n/)) {
      if (!line.includes('orderflow-performance-')) continue;
      const [name, usage] = line.split('|');
      if (name && usage) out[name.trim()] = usage.trim();
    }
    return out;
  } catch {
    return {};
  }
}

export async function runEnduranceChaos(options = {}) {
  const env = loadPerfEnv(options.envOverrides);
  assertChaosOptIn(env);

  const durationMinutes = options.durationMinutes ?? 60;
  const maxCycles = options.maxCycles ?? null;
  const overrides = {
    PERF_API_REPLICAS: '2',
    PERF_WORKER_REPLICAS: '2',
    PERF_API_DB_POOL_MAX: '12',
    PERF_WORKER_DB_POOL_MAX: '8',
    PERF_RELIABILITY: 'true',
  };

  const startedAtMs = Date.now();
  const deadlineMs = startedAtMs + durationMinutes * 60_000;
  const cycles = [];

  try {
    await stackCommand('clean', [], overrides);
    await stackCommand('up', [], overrides);

    let index = 0;
    while (
      Date.now() < deadlineMs &&
      (maxCycles === null || index < maxCycles)
    ) {
      const experimentId = FAULT_ROTATION[index % FAULT_ROTATION.length];
      const res = await runChaosExperimentById(experimentId, {
        envOverrides: overrides,
      });
      const containerMemory = readContainerMemoryBytes();
      cycles.push({
        cycle: index + 1,
        experimentId,
        runId: res.runId,
        passed: res.passed,
        durationsMs: res.report.durationsMs,
        postPgConnections: res.report.postDbSnapshot?.pgActivity?.total_connections ?? null,
        postUngrantedLocks: res.report.postDbSnapshot?.ungrantedLocks ?? null,
        postRedisMemoryBytes: res.report.postDbSnapshot?.redis?.usedMemoryBytes ?? null,
        deadLettered: res.report.terminalOutcomes?.actual?.outboxDeadLettered ?? null,
        reviewRequired: res.report.terminalOutcomes?.actual?.paymentsReviewRequired ?? null,
        financialAuditPassed: res.report.financialAudit?.passed ?? null,
        containerMemory,
      });
      index += 1;
    }

    const elapsedMinutes = Number(
      ((Date.now() - startedAtMs) / 60_000).toFixed(2),
    );
    const failed = cycles.filter((c) => !c.passed).length;
    const summary = {
      schemaVersion: 1,
      startedAt: new Date(startedAtMs).toISOString(),
      completedAt: new Date().toISOString(),
      targetDurationMinutes: durationMinutes,
      actualElapsedMinutes: elapsedMinutes,
      totalCycles: cycles.length,
      passedCycles: cycles.length - failed,
      failedCycles: failed,
      cycles,
    };

    const outDir = resolve(REPO_ROOT, '.perf-results');
    mkdirSync(outDir, { recursive: true });
    const summaryPath = resolve(outDir, 'stage04-endurance-summary.json');
    writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
    return { summaryPath, summary };
  } finally {
    await stackCommand('clean', [], overrides).catch(() => undefined);
  }
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const { summaryPath, summary } = await runEnduranceChaos(args);
  console.log(
    JSON.stringify(
      { event: 'stage04_endurance_completed', summaryPath, ...summary },
      null,
      2,
    ),
  );
  if (summary.failedCycles > 0 || summary.totalCycles === 0) {
    process.exitCode = 1;
  }
}
