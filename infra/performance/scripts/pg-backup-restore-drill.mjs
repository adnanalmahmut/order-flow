import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadApiDependencies } from '../lib/api-deps.mjs';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import {
  assertChaosOptIn,
  assertSafePerfDatabaseUrl,
  verifyLiveDatabaseIdentity,
} from '../lib/safety.mjs';
import { getComposeArgs } from './stack.mjs';
import { evaluateInvariantsWithPool } from './verify-invariants.mjs';

const TABLES_TO_COMPARE = [
  'stores',
  'products',
  'inventory_items',
  'checkouts',
  'store_orders',
  'order_items',
  'inventory_reservations',
  'inventory_reservation_events',
  'payments',
  'payment_refunds',
  'payment_gateway_operations',
  'payment_provider_events',
  'outbox_events',
  'outbox_deliveries',
  'inbox_messages',
];

async function readTableCounts(pool) {
  const counts = {};
  for (const table of TABLES_TO_COMPARE) {
    const res = await pool.query(`SELECT count(*)::int AS c FROM ${table}`);
    counts[table] = Number(res.rows[0]?.c ?? 0);
  }
  return counts;
}

export async function runPgBackupRestoreDrill(options = {}) {
  const env = loadPerfEnv(options.envOverrides);
  assertChaosOptIn(env);
  const { dbName } = assertSafePerfDatabaseUrl(env.PERF_DATABASE_URL);
  const restoreDbName = `${dbName}_restore_drill`;
  if (dbName !== 'order_flow_perf') {
    throw new Error(`Refusing backup/restore drill against unexpected DB "${dbName}"`);
  }

  const composeArgs = getComposeArgs(env);
  const { Pool } = await loadApiDependencies();
  const sourcePool = new Pool({ connectionString: env.PERF_DATABASE_URL });
  const pgUser = env.PERF_POSTGRES_USER || 'perf_user';

  const dumpPathInContainer = `/tmp/orderflow_drill_${Date.now()}.dump`;
  const restoreUrlObj = new URL(env.PERF_DATABASE_URL);
  restoreUrlObj.pathname = `/${restoreDbName}`;

  const startedAt = new Date().toISOString();
  let restorePool = null;

  try {
    await verifyLiveDatabaseIdentity(sourcePool, dbName);
    const sourceCounts = await readTableCounts(sourcePool);

    // 1. Capture custom-format logical backup from verified isolated perf-postgres.
    execFileSync(
      'docker',
      [
        ...composeArgs,
        'exec',
        '-T',
        'perf-postgres',
        'pg_dump',
        '-U',
        pgUser,
        '--format=custom',
        '--file',
        dumpPathInContainer,
        dbName,
      ],
      { cwd: REPO_ROOT, env: { ...process.env, ...env }, stdio: 'inherit' },
    );

    // 2. Recreate clean isolated verification database and restore into it (never touching order_flow_perf).
    await sourcePool.query(`DROP DATABASE IF EXISTS ${restoreDbName}`);
    await sourcePool.query(`CREATE DATABASE ${restoreDbName} OWNER ${pgUser}`);

    execFileSync(
      'docker',
      [
        ...composeArgs,
        'exec',
        '-T',
        'perf-postgres',
        'pg_restore',
        '-U',
        pgUser,
        '-d',
        restoreDbName,
        '--no-owner',
        '--exit-on-error',
        dumpPathInContainer,
      ],
      { cwd: REPO_ROOT, env: { ...process.env, ...env }, stdio: 'inherit' },
    );

    // 3. Validate row-count parity and run OrderFlow invariants against restored database.
    restorePool = new Pool({ connectionString: restoreUrlObj.toString() });
    const restoredCounts = await readTableCounts(restorePool);

    const mismatches = [];
    for (const table of TABLES_TO_COMPARE) {
      if (sourceCounts[table] !== restoredCounts[table]) {
        mismatches.push(
          `${table}: source=${sourceCounts[table]} restored=${restoredCounts[table]}`,
        );
      }
    }

    const invariantResult = await evaluateInvariantsWithPool(restorePool, {
      requireDrained: true,
    });

    const passed = mismatches.length === 0 && invariantResult.passed;
    const summary = {
      schemaVersion: 1,
      startedAt,
      completedAt: new Date().toISOString(),
      sourceDb: dbName,
      restoreDb: restoreDbName,
      sourceCounts,
      restoredCounts,
      mismatches,
      invariantPassed: invariantResult.passed,
      invariantFailures: invariantResult.failures,
      passed,
    };

    const outDir = resolve(REPO_ROOT, '.perf-results');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      resolve(outDir, 'stage04-backup-restore-drill.json'),
      JSON.stringify(summary, null, 2),
    );

    if (!passed) {
      throw new Error(
        `PG backup/restore drill failed: mismatches=${mismatches.join(',')} invariants=${invariantResult.failures.join(',')}`,
      );
    }

    return summary;
  } finally {
    if (restorePool) {
      await restorePool.end().catch(() => undefined);
    }
    await sourcePool
      .query(`DROP DATABASE IF EXISTS ${restoreDbName}`)
      .catch(() => undefined);
    try {
      execFileSync(
        'docker',
        [...composeArgs, 'exec', '-T', 'perf-postgres', 'rm', '-f', dumpPathInContainer],
        { cwd: REPO_ROOT, env: { ...process.env, ...env }, stdio: 'ignore' },
      );
    } catch {
      // Best-effort temp dump cleanup inside container.
    }
    await sourcePool.end().catch(() => undefined);
  }
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const result = await runPgBackupRestoreDrill();
  console.log(
    JSON.stringify({ event: 'pg_backup_restore_drill_completed', ...result }, null, 2),
  );
}
