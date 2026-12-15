import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadApiDependencies } from '../lib/api-deps.mjs';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import {
  assertPerfOptIn,
  assertSafePerfDatabaseUrl,
  verifyLiveDatabaseIdentity,
} from '../lib/safety.mjs';
import { runK6Scenario } from './run-k6.mjs';
import { runSeed } from './seed.mjs';
import { getComposeArgs, waitForPerfStackReady } from './stack.mjs';
import {
  collectExpirationDiagnosticsWithPool,
  formatBacklogDrainFailure,
  verifyDatabaseInvariants,
  waitForBacklogDrain,
} from './verify-invariants.mjs';

function captureWorkerLogs(env, outputPath) {
  try {
    const ids = execFileSync(
      'docker',
      [...getComposeArgs(env), 'ps', '-q', 'perf-worker'],
      { cwd: REPO_ROOT, env: { ...process.env, ...env }, encoding: 'utf8' },
    )
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    const chunks = [];
    for (const id of ids) {
      const logs = execFileSync('docker', ['logs', '--tail', '500', id], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      chunks.push(`=== worker ${id} ===\n${logs}`);
    }
    writeFileSync(outputPath, chunks.join('\n'));
    return outputPath;
  } catch {
    return null;
  }
}

function recreateAppContainers(env) {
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
    throw new Error(`Failed to recreate app containers (exit ${res.status})`);
  }
  spawnSync(
    'docker',
    [...getComposeArgs(env), 'exec', '-T', 'perf-lb', 'nginx', '-s', 'reload'],
    { cwd: REPO_ROOT, env: { ...process.env, ...env }, stdio: 'inherit' },
  );
}

export async function runExpirationBurstCampaign(options = {}) {
  const baseEnv = loadPerfEnv(options.envOverrides);
  assertPerfOptIn(baseEnv);

  const ttlOverrides = {
    ...options.envOverrides,
    PERF_CHECKOUT_RESERVATION_TTL_MINUTES: '1',
    PERF_CHECKOUT_SWEEP_INTERVAL_MS: '1000',
    PERF_OUTBOX_RELAY_INTERVAL_MS: '500',
  };
  const burstEnv = loadPerfEnv({
    ...ttlOverrides,
    ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
  });
  const { dbName } = assertSafePerfDatabaseUrl(burstEnv.PERF_DATABASE_URL);
  const targetCount = Number(options.iterations ?? 60);

  try {
    console.log(
      'Configuring perf-api & perf-worker with 1-minute reservation TTL for expiration burst...',
    );
    recreateAppContainers(burstEnv);
    await waitForPerfStackReady(burstEnv);

    await runSeed({
      dataset: 'standard',
      seed: options.seed,
      envOverrides: {
        ...ttlOverrides,
        ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
      },
    });

    const runId =
      options.runId ||
      `checkout-expiration-burst-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    const k6Res = await runK6Scenario({
      scenario: 'checkout-expiration-burst',
      dataset: 'standard',
      runId,
      vus: String(options.vus ?? 12),
      iterations: String(targetCount),
      resetPgStats: true,
      envOverrides: ttlOverrides,
    });

    const { Pool } = await loadApiDependencies();
    const pool = new Pool({ connectionString: burstEnv.PERF_DATABASE_URL });
    try {
      await verifyLiveDatabaseIdentity(pool, dbName);
      console.log(
        `Waiting up to 120s for all ${targetCount} checkouts to expire (1-minute TTL)...`,
      );
      const deadline = Date.now() + 120_000;
      let expiredCount = 0;
      while (Date.now() < deadline) {
        const { rows } = await pool.query(
          `SELECT count(*)::int AS cnt FROM checkouts WHERE status = 'expired' AND created_at > now() - interval '10 minutes'`,
        );
        expiredCount = rows[0].cnt;
        if (expiredCount >= targetCount) break;
        await new Promise((r) => setTimeout(r, 1_000));
      }
      const expirationTimedOut = expiredCount < targetCount;

      const drainTimeoutMs = Number(options.drainTimeoutMs ?? 60_000);
      const drain = await waitForBacklogDrain({
        timeoutMs: drainTimeoutMs,
        envOverrides: ttlOverrides,
      });

      const { rows: latenessRows } = await pool.query(`
        SELECT
          count(*)::int AS count,
          round(min(EXTRACT(EPOCH FROM (expired_at - reservation_expires_at)))::numeric, 3)::float8 AS min_sec,
          round(percentile_cont(0.50) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (expired_at - reservation_expires_at)))::numeric, 3)::float8 AS p50_sec,
          round(percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (expired_at - reservation_expires_at)))::numeric, 3)::float8 AS p95_sec,
          round(percentile_cont(0.99) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (expired_at - reservation_expires_at)))::numeric, 3)::float8 AS p99_sec,
          round(max(EXTRACT(EPOCH FROM (expired_at - reservation_expires_at)))::numeric, 3)::float8 AS max_sec
        FROM checkouts
        WHERE status = 'expired'
          AND created_at > now() - interval '10 minutes'
      `);

      const diagnostics = await collectExpirationDiagnosticsWithPool(pool, {
        windowMinutes: 10,
      });
      const invariants = await verifyDatabaseInvariants({
        envOverrides: ttlOverrides,
        allowFailure: true,
      });

      let failureReason = null;
      let failureMessage = null;
      if (expirationTimedOut) {
        failureReason = 'expiration_timeout';
        failureMessage = `Timed out waiting for ${targetCount} checkouts to expire (got ${expiredCount})`;
      } else if (!drain.drained) {
        failureReason =
          drain.reason === 'unexpected_terminal_outcomes'
            ? diagnostics.deadLetteredDeliveries.count > 0
              ? 'dead_lettered_deliveries'
              : 'unexpected_terminal_outcomes'
            : (drain.reason ?? 'drain_timeout');
        failureMessage = formatBacklogDrainFailure(drain, drainTimeoutMs);
      } else if (diagnostics.deadLetteredDeliveries.count > 0) {
        failureReason = 'dead_lettered_deliveries';
        failureMessage = `Expiration burst produced ${diagnostics.deadLetteredDeliveries.count} dead-lettered delivery(ies)`;
      } else if (!invariants.passed) {
        failureReason = 'invariants_failed';
        failureMessage = `Database invariant verification failed: ${invariants.failures.join(', ')}`;
      }

      const passed = failureReason === null;
      const workerLogsPath = passed
        ? null
        : captureWorkerLogs(
            burstEnv,
            resolve(k6Res.runDir, 'worker-logs.txt'),
          );

      const expReport = {
        schemaVersion: 2,
        runId,
        passed,
        failureReason,
        failureMessage,
        targetCount,
        expiredCheckoutCount: diagnostics.expiredCheckoutCount,
        releasedReservationCount: diagnostics.releasedReservationCount,
        actualDrainMs: drain.drainMs,
        latenessSeconds: latenessRows[0],
        drain,
        diagnostics,
        invariants,
        workerLogsPath,
        k6Summary: k6Res.report.k6Summary,
      };
      writeFileSync(
        resolve(k6Res.runDir, 'expiration-burst-report.json'),
        JSON.stringify(expReport, null, 2),
      );

      if (!passed) {
        const summary = {
          failureReason,
          failureMessage,
          remainingActiveDeliveries: diagnostics.remainingActiveDeliveries.count,
          deadLetteredDeliveries: diagnostics.deadLetteredDeliveries.count,
          expiredCheckoutCount: diagnostics.expiredCheckoutCount,
          releasedReservationCount: diagnostics.releasedReservationCount,
          inventoryConsistent: diagnostics.inventoryConsistency.passed,
          actualDrainMs: drain.drainMs,
          consumers: diagnostics.consumerSummary,
          reportPath: resolve(k6Res.runDir, 'expiration-burst-report.json'),
        };
        const err = new Error(
          `Expiration burst failed (${failureReason}): ${failureMessage} | diagnostics=${JSON.stringify(summary)}`,
        );
        err.expReport = expReport;
        err.runDir = k6Res.runDir;
        err.runId = runId;
        throw err;
      }

      return { runId, runDir: k6Res.runDir, expReport };
    } finally {
      await pool.end();
    }
  } finally {
    console.log(
      `Restoring configured reservation TTL (${baseEnv.PERF_CHECKOUT_RESERVATION_TTL_MINUTES}m)...`,
    );
    recreateAppContainers(baseEnv);
    await waitForPerfStackReady(baseEnv);
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { runId, runDir, expReport } = await runExpirationBurstCampaign();
  console.log(
    JSON.stringify({
      event: 'perf_expiration_burst_passed',
      runId,
      runDir,
      latenessSeconds: expReport.latenessSeconds,
      invariantsPassed: expReport.invariants.passed,
    }),
  );
}
