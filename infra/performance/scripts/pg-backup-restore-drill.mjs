import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadApiDependencies } from '../lib/api-deps.mjs';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import {
  acquireOperationLock,
  assertChaosOptIn,
  assertSafeComposeProjectName,
  assertSafePerfDatabaseUrl,
  assertSafeRestoreDatabaseName,
  DEFAULT_CHAOS_COMPOSE_PROJECT,
  execFileSyncBounded,
  verifyLiveComposeTargets,
  verifyLiveDatabaseIdentity,
} from '../lib/safety.mjs';
import { getComposeArgs } from './stack.mjs';
import {
  evaluateBacklogDrainWithPool,
  evaluateInvariantsWithPool,
} from './verify-invariants.mjs';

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

async function readTableCounts(queryable) {
  const counts = {};
  for (const table of TABLES_TO_COMPARE) {
    const res = await queryable.query(`SELECT count(*)::int AS c FROM ${table}`);
    counts[table] = Number(res.rows[0]?.c ?? 0);
  }
  return counts;
}

export function buildUniqueRestoreDbName(sourceDbName) {
  const stamp = new Date()
    .toISOString()
    .replace(/[^0-9]/g, '')
    .slice(0, 14);
  const suffix = randomBytes(4).toString('hex');
  const candidate = `${sourceDbName}_restore_drill_${stamp}_${suffix}`;
  return assertSafeRestoreDatabaseName(sourceDbName, candidate);
}

function assertSafeIdentifier(value, label) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value)) {
    throw new Error(`Fail-closed: unsafe SQL identifier for ${label}: "${value}"`);
  }
  return value;
}

export async function runPgBackupRestoreDrill(options = {}) {
  const env = loadPerfEnv(options.envOverrides);
  assertChaosOptIn(env);
  const { dbName } = assertSafePerfDatabaseUrl(env.PERF_DATABASE_URL);
  const composeProject = assertSafeComposeProjectName(
    env.PERF_COMPOSE_PROJECT ?? DEFAULT_CHAOS_COMPOSE_PROJECT,
  );
  const restoreDbName = options.restoreDbName
    ? assertSafeRestoreDatabaseName(dbName, options.restoreDbName)
    : buildUniqueRestoreDbName(dbName);
  assertSafeIdentifier(restoreDbName, 'restoreDbName');

  const pgUser = assertSafeIdentifier(
    env.PERF_POSTGRES_USER || 'perf_user',
    'pgUser',
  );
  const subprocessTimeoutMs = options.subprocessTimeoutMs ?? 60_000;
  const composeArgs = getComposeArgs(env);
  const resultsRoot = resolve(REPO_ROOT, '.perf-results');
  mkdirSync(resultsRoot, { recursive: true });

  const lock = acquireOperationLock(resultsRoot, restoreDbName, {
    operation: 'pg_backup_restore_drill',
    lockToken: options.lockToken,
  });

  const deps = options.deps ?? {};
  const execBounded = deps.execBounded ?? execFileSyncBounded;
  const verifyDbIdentity = deps.verifyLiveDatabaseIdentity ?? verifyLiveDatabaseIdentity;
  const verifyCompose = deps.verifyLiveComposeTargets ?? verifyLiveComposeTargets;
  const PoolCtor = deps.Pool ?? (await loadApiDependencies()).Pool;

  const sourcePool = new PoolCtor({ connectionString: env.PERF_DATABASE_URL });
  const dumpPathInContainer = `/tmp/orderflow_drill_${restoreDbName}.dump`;
  const restoreUrlObj = new URL(env.PERF_DATABASE_URL);
  restoreUrlObj.pathname = `/${restoreDbName}`;

  const startedAt = new Date().toISOString();
  let targetIdentityVerified = false;
  let createdRestoreDb = false;
  let dumpFileCreated = false;
  let snapshotClient = null;
  let restorePool = null;

  try {
    // 1. Fail-closed verification BEFORE any destructive operation or cleanup eligibility.
    await verifyDbIdentity(sourcePool, dbName);
    verifyCompose(
      composeArgs,
      ['perf-postgres'],
      {
        expectedProject: composeProject,
        expectedDbName: dbName,
      },
      { ...process.env, ...env },
    );
    targetIdentityVerified = true;

    // Ensure restore database does not already exist; never drop pre-existing DBs.
    const existingDbRes = await sourcePool.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [restoreDbName],
    );
    if ((existingDbRes.rows ?? []).length > 0) {
      throw new Error(
        `Fail-closed: isolated restore database "${restoreDbName}" already exists; refusing to touch pre-existing database.`,
      );
    }

    // 2. Verify quiescent/drained source state and export a consistent MVCC snapshot.
    const drainStatus = await evaluateBacklogDrainWithPool(sourcePool);
    if (drainStatus.remaining > 0) {
      throw new Error(
        `Fail-closed: refusing backup drill while source backlog is active (remaining=${drainStatus.remaining}).`,
      );
    }

    snapshotClient = await sourcePool.connect();
    await snapshotClient.query(
      'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
    );
    const snapRes = await snapshotClient.query(
      'SELECT pg_export_snapshot() AS snapshot_id',
    );
    const snapshotId = snapRes.rows?.[0]?.snapshot_id;
    if (!snapshotId) {
      throw new Error('Fail-closed: pg_export_snapshot() did not return a snapshot ID.');
    }
    const snapshotDrainStatus = await evaluateBacklogDrainWithPool(snapshotClient);
    if (snapshotDrainStatus.remaining > 0) {
      throw new Error(
        `Fail-closed: exported MVCC snapshot has active backlog (remaining=${snapshotDrainStatus.remaining}).`,
      );
    }
    const sourceCounts = await readTableCounts(snapshotClient);

    // 3. Capture custom-format logical backup using exact exported snapshot (bounded subprocess).
    dumpFileCreated = true;
    execBounded(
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
        `--snapshot=${snapshotId}`,
        '--file',
        dumpPathInContainer,
        dbName,
      ],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, ...env },
        stdio: 'inherit',
        timeoutMs: subprocessTimeoutMs,
      },
    );
    await snapshotClient.query('COMMIT');
    snapshotClient.release();
    snapshotClient = null;

    // 4. Create uniquely named isolated restore DB (never DROP IF EXISTS pre-existing DB).
    await sourcePool.query(
      `CREATE DATABASE "${restoreDbName}" OWNER "${pgUser}"`,
    );
    createdRestoreDb = true;

    execBounded(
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
      {
        cwd: REPO_ROOT,
        env: { ...process.env, ...env },
        stdio: 'inherit',
        timeoutMs: subprocessTimeoutMs,
      },
    );

    // 5. Connect in read-only transaction mode and verify zero external worker/API sessions.
    restorePool = new PoolCtor({
      connectionString: restoreUrlObj.toString(),
      options: '-c default_transaction_read_only=on',
    });
    const sessionRes = await restorePool.query(
      `SELECT count(*)::int AS active_external FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [restoreDbName],
    );
    const activeExternalSessions = Number(
      sessionRes.rows?.[0]?.active_external ?? 0,
    );
    if (activeExternalSessions > 0) {
      throw new Error(
        `Fail-closed: detected ${activeExternalSessions} unexpected external sessions connected to restored DB "${restoreDbName}".`,
      );
    }

    const restoredCounts = await readTableCounts(restorePool);

    const mismatches = [];
    for (const table of TABLES_TO_COMPARE) {
      if (sourceCounts[table] !== restoredCounts[table]) {
        mismatches.push(
          `${table}: source=${sourceCounts[table]} restored=${restoredCounts[table]}`,
        );
      }
    }

    // Structural/financial/terminal invariants verified on read-only restore DB
    // (drain verified at MVCC snapshot time because restore DB has workers disabled).
    const invariantResult = await evaluateInvariantsWithPool(restorePool, {
      requireDrained: false,
    });

    const passed = mismatches.length === 0 && invariantResult.passed;
    const summary = {
      schemaVersion: 2,
      startedAt,
      completedAt: new Date().toISOString(),
      sourceDb: dbName,
      restoreDb: restoreDbName,
      snapshotId,
      financialProcessingDisabledOnRestore: true,
      activeExternalSessionsOnRestore: activeExternalSessions,
      sourceCounts,
      restoredCounts,
      mismatches,
      invariantPassed: invariantResult.passed,
      invariantFailures: invariantResult.failures,
      passed,
    };

    writeFileSync(
      resolve(resultsRoot, 'stage04-backup-restore-drill.json'),
      JSON.stringify(summary, null, 2),
    );

    if (!passed) {
      throw new Error(
        `PG backup/restore drill failed: mismatches=${mismatches.join(',')} invariants=${invariantResult.failures.join(',')}`,
      );
    }

    return summary;
  } finally {
    if (snapshotClient) {
      await snapshotClient.query('ROLLBACK').catch(() => undefined);
      snapshotClient.release();
    }
    if (restorePool) {
      await restorePool.end().catch(() => undefined);
    }
    // Never delete any DB if target verification failed or current run did not create it.
    if (targetIdentityVerified && createdRestoreDb) {
      await sourcePool
        .query(`DROP DATABASE IF EXISTS "${restoreDbName}"`)
        .catch(() => undefined);
    }
    if (targetIdentityVerified && dumpFileCreated) {
      try {
        execBounded(
          'docker',
          [...composeArgs, 'exec', '-T', 'perf-postgres', 'rm', '-f', dumpPathInContainer],
          {
            cwd: REPO_ROOT,
            env: { ...process.env, ...env },
            stdio: 'ignore',
            timeoutMs: 15_000,
          },
        );
      } catch {
        // Best-effort temp dump cleanup inside verified container.
      }
    }
    await sourcePool.end().catch(() => undefined);
    lock.release();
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
