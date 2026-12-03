import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadApiDependencies } from '../lib/api-deps.mjs';
import {
  captureBusinessStateSnapshot,
  fetchSimulatorStats,
  waitForStrictFinancialReconciliation,
} from '../lib/chaos.mjs';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import {
  assertChaosOptIn,
  execFileSyncBounded,
} from '../lib/safety.mjs';
import { captureDbAndRedisSnapshot } from './diagnostics.mjs';
import { runChaosExperimentById } from './run-experiment.mjs';
import { runSeed } from './seed.mjs';
import { stackCommand } from './stack.mjs';
import { verifyDatabaseInvariants, waitForBacklogDrain } from './verify-invariants.mjs';

const FAULT_ROTATION = [
  'worker-abrupt-single-loss',
  'queue-redis-data-loss',
  'payment-sim-ambiguous-mutations',
  'api-graceful-single-loss',
  'payment-sim-outage-recovery',
];

const VALID_MODES = new Set(['persistent', 'independent']);

export function validateEnduranceArgs(options = {}) {
  const mode = options.mode ?? 'persistent';
  if (!VALID_MODES.has(mode)) {
    throw new Error(
      `Fail-closed: invalid endurance mode "${mode}" (expected "persistent" or "independent").`,
    );
  }
  const rawDuration = options.durationMinutes ?? 60;
  const durationMinutes = Number(rawDuration);
  if (!Number.isFinite(durationMinutes) || durationMinutes < 1 || durationMinutes > 240) {
    throw new Error(
      `Fail-closed: durationMinutes must be a finite number between 1 and 240 (got "${rawDuration}").`,
    );
  }
  let maxCycles = null;
  if (options.maxCycles !== undefined && options.maxCycles !== null) {
    const parsedMax = Number(options.maxCycles);
    if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 500) {
      throw new Error(
        `Fail-closed: maxCycles must be an integer between 1 and 500 (got "${options.maxCycles}").`,
      );
    }
    maxCycles = parsedMax;
  }
  return {
    mode,
    durationMinutes,
    maxCycles,
    dataset: options.dataset ?? (mode === 'persistent' ? 'standard' : 'smoke'),
  };
}

function parseArgs(argv) {
  const raw = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--duration-minutes') {
      if (!next) throw new Error('Fail-closed: --duration-minutes requires a value.');
      raw.durationMinutes = Number(next);
      i += 1;
    } else if (arg === '--max-cycles') {
      if (!next) throw new Error('Fail-closed: --max-cycles requires a value.');
      raw.maxCycles = Number(next);
      i += 1;
    } else if (arg === '--mode') {
      if (!next) throw new Error('Fail-closed: --mode requires "persistent" or "independent".');
      raw.mode = next;
      i += 1;
    } else if (arg === '--dataset') {
      if (!next) throw new Error('Fail-closed: --dataset requires a value.');
      raw.dataset = next;
      i += 1;
    }
  }
  return validateEnduranceArgs(raw);
}

function readContainerMemoryUsage() {
  try {
    const raw = execFileSyncBounded(
      'docker',
      [
        'stats',
        '--no-stream',
        '--format',
        '{{.Name}}|{{.MemUsage}}',
      ],
      { encoding: 'utf8', timeoutMs: 10_000 },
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
  const config = validateEnduranceArgs(options);
  const env = loadPerfEnv(options.envOverrides);
  assertChaosOptIn(env);

  const overrides = {
    PERF_API_REPLICAS: '2',
    PERF_WORKER_REPLICAS: '2',
    PERF_API_DB_POOL_MAX: '12',
    PERF_WORKER_DB_POOL_MAX: '8',
    PERF_RELIABILITY: 'true',
  };

  const wallStartedAtMs = Date.now();
  const setupStartedAtMs = wallStartedAtMs;
  let setupCompletedAtMs = null;
  let activeStartedAtMs = null;
  let activeCompletedAtMs = null;
  let cleanupStartedAtMs = null;
  let cleanupCompletedAtMs = null;

  const cycles = [];
  let initialDbSizeBytes = null;
  let initialBusinessState = null;
  let finalStrictReconciliation = null;

  try {
    await stackCommand('clean', [], overrides);
    await stackCommand('up', [], overrides);

    if (config.mode === 'persistent') {
      await runSeed({
        dataset: config.dataset,
        seed: 20261205,
        envOverrides: { ...overrides, ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true' },
      });
    }

    const { Pool } = await loadApiDependencies();
    const initialPool = new Pool({ connectionString: loadPerfEnv(overrides).PERF_DATABASE_URL });
    initialPool.on('error', () => undefined);
    try {
      const preSnap = await captureDbAndRedisSnapshot(overrides);
      initialDbSizeBytes = preSnap.pgDatabaseSizeBytes ?? null;
      initialBusinessState = await captureBusinessStateSnapshot(initialPool);
    } finally {
      await initialPool.end().catch(() => undefined);
    }

    setupCompletedAtMs = Date.now();
    activeStartedAtMs = setupCompletedAtMs;
    const activeDeadlineMs = activeStartedAtMs + config.durationMinutes * 60_000;

    let cumulativeMaxBacklog = 0;
    let index = 0;
    while (
      Date.now() < activeDeadlineMs &&
      (config.maxCycles === null || index < config.maxCycles)
    ) {
      const experimentId = FAULT_ROTATION[index % FAULT_ROTATION.length];
      const customerOffset = config.mode === 'persistent' ? index * 18 : 0;
      const res = await runChaosExperimentById(experimentId, {
        envOverrides: overrides,
        dataset: config.dataset,
        seedOnStart: config.mode === 'persistent' ? false : true,
        customerOffset,
        strictFinalReconciliation: false,
        allowFailure: true,
      });

      const cycleMaxBacklog = res.report.backlog?.maxObservedBacklog?.totalActive ?? 0;
      cumulativeMaxBacklog = Math.max(cumulativeMaxBacklog, cycleMaxBacklog);
      const cycleDbSize = res.report.postDbSnapshot?.pgDatabaseSizeBytes ?? null;
      const containerMemory = readContainerMemoryUsage();

      cycles.push({
        cycle: index + 1,
        experimentId,
        runId: res.runId,
        customerOffset,
        passed: res.passed,
        acceptanceFailures: res.report.acceptanceFailures ?? [],
        durationsMs: res.report.durationsMs,
        maxObservedBacklog: res.report.backlog?.maxObservedBacklog ?? null,
        cumulativeMaxBacklog,
        postPgConnections: res.report.postDbSnapshot?.pgActivity?.total_connections ?? null,
        postPgDatabaseSizeBytes: cycleDbSize,
        dbGrowthSinceSeedBytes:
          cycleDbSize !== null && initialDbSizeBytes !== null
            ? cycleDbSize - initialDbSizeBytes
            : null,
        postUngrantedLocks: res.report.postDbSnapshot?.ungrantedLocks ?? null,
        postRedisMemoryBytes: res.report.postDbSnapshot?.redis?.usedMemoryBytes ?? null,
        deadLettered: res.report.terminalOutcomes?.actual?.outboxDeadLettered ?? null,
        reviewRequired: res.report.terminalOutcomes?.actual?.paymentsReviewRequired ?? null,
        cumulativeBusinessState: res.report.businessEffects?.post ?? null,
        financialAudit: res.report.financialAudit
          ? {
              passed: res.report.financialAudit.passed,
              financialRecoveryStatus:
                res.report.financialAudit.financialRecoveryStatus,
              pendingReconciliationCount:
                res.report.financialAudit.pendingReconciliationCount ?? 0,
              summary: res.report.financialAudit.summary,
            }
          : null,
        containerMemory,
      });
      index += 1;
    }

    // Strict final financial reconciliation after all endurance cycles complete.
    const { Pool: VerifyPool } = await loadApiDependencies();
    const verifyEnv = loadPerfEnv(overrides);
    const verifyPool = new VerifyPool({ connectionString: verifyEnv.PERF_DATABASE_URL });
    verifyPool.on('error', () => undefined);
    try {
      const strictSettlement = await waitForStrictFinancialReconciliation(
        verifyPool,
        verifyEnv.PERF_SIMULATOR_URL,
        {
          timeoutMs: 60_000,
          allowOrphanedSimulatorObjects: false,
          expectedScope: verifyEnv.PERF_PAYMENTS_SIMULATED_SCOPE,
        },
      );
      const finalDrain = await waitForBacklogDrain({
        timeoutMs: 30_000,
        envOverrides: overrides,
      });
      const finalSimStats = await fetchSimulatorStats(verifyEnv.PERF_SIMULATOR_URL);
      const finalInvariants = await verifyDatabaseInvariants({
        envOverrides: overrides,
        simulatorStats: finalSimStats,
        simulatorState: strictSettlement.simulatorState,
        allowFutureReconcile: false,
        allowOrphanedSimulatorObjects: false,
        expectedScope: verifyEnv.PERF_PAYMENTS_SIMULATED_SCOPE,
        requireDrained: true,
        allowFailure: true,
      });
      finalStrictReconciliation = {
        settled: strictSettlement.settled && finalDrain.drained,
        passed:
          finalInvariants.passed &&
          (finalInvariants.financialAudit?.pendingReconciliationCount ?? 0) === 0,
        failures: finalInvariants.failures,
        financialAudit: finalInvariants.financialAudit,
        finalBusinessState: await captureBusinessStateSnapshot(verifyPool),
        finalDbSnapshot: await captureDbAndRedisSnapshot(overrides),
      };
    } finally {
      await verifyPool.end().catch(() => undefined);
    }

    activeCompletedAtMs = Date.now();
    const activeDurationMs = activeCompletedAtMs - activeStartedAtMs;
    const setupDurationMs = setupCompletedAtMs - setupStartedAtMs;
    const failed = cycles.filter((c) => !c.passed).length;

    cleanupStartedAtMs = Date.now();
    await stackCommand('clean', [], overrides);
    cleanupCompletedAtMs = Date.now();

    const cleanupDurationMs = cleanupCompletedAtMs - cleanupStartedAtMs;
    const summary = {
      schemaVersion: 2,
      mode: config.mode,
      dataset: config.dataset,
      startedAt: new Date(wallStartedAtMs).toISOString(),
      setupStartedAt: new Date(setupStartedAtMs).toISOString(),
      setupCompletedAt: new Date(setupCompletedAtMs).toISOString(),
      activeStartedAt: new Date(activeStartedAtMs).toISOString(),
      activeCompletedAt: new Date(activeCompletedAtMs).toISOString(),
      cleanupStartedAt: new Date(cleanupStartedAtMs).toISOString(),
      cleanupCompletedAt: new Date(cleanupCompletedAtMs).toISOString(),
      completedAt: new Date(cleanupCompletedAtMs).toISOString(),
      targetActiveDurationMinutes: config.durationMinutes,
      setupDurationMs,
      activeDurationMs,
      activeElapsedMinutes: Number((activeDurationMs / 60_000).toFixed(2)),
      cleanupDurationMs,
      totalWallClockMs: cleanupCompletedAtMs - wallStartedAtMs,
      actualElapsedMinutes: Number((activeDurationMs / 60_000).toFixed(2)),
      initialDbSizeBytes,
      initialBusinessState,
      cumulativeMaxBacklog,
      totalCycles: cycles.length,
      passedCycles: cycles.length - failed,
      failedCycles: failed,
      finalStrictReconciliation,
      cycles,
    };

    const outDir = resolve(REPO_ROOT, '.perf-results');
    mkdirSync(outDir, { recursive: true });
    const summaryPath = resolve(outDir, 'stage04-endurance-summary.json');
    writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
    return { summaryPath, summary };
  } finally {
    if (!cleanupCompletedAtMs) {
      await stackCommand('clean', [], overrides).catch(() => undefined);
    }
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
  if (
    summary.failedCycles > 0 ||
    summary.totalCycles === 0 ||
    summary.finalStrictReconciliation?.passed !== true
  ) {
    process.exitCode = 1;
  }
}
