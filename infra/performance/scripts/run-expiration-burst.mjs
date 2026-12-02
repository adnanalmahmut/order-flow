import { spawnSync } from 'node:child_process';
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
import { verifyDatabaseInvariants, waitForBacklogDrain } from './verify-invariants.mjs';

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
      vus: '12',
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
      if (expiredCount < targetCount) {
        throw new Error(
          `Timed out waiting for ${targetCount} checkouts to expire (got ${expiredCount})`,
        );
      }

      const drain = await waitForBacklogDrain({
        timeoutMs: 60_000,
        envOverrides: ttlOverrides,
      });
      if (!drain.drained) {
        throw new Error(
          `Expiration burst backlog did not drain within 60s: ${JSON.stringify(drain)}`,
        );
      }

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

      const invariants = await verifyDatabaseInvariants({
        envOverrides: ttlOverrides,
      });

      const expReport = {
        schemaVersion: 1,
        runId,
        targetCount,
        latenessSeconds: latenessRows[0],
        drain,
        invariants,
        k6Summary: k6Res.report.k6Summary,
      };
      writeFileSync(
        resolve(k6Res.runDir, 'expiration-burst-report.json'),
        JSON.stringify(expReport, null, 2),
      );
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
