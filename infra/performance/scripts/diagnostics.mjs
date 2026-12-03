import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadApiDependencies } from '../lib/api-deps.mjs';
import { loadPerfEnv } from '../lib/env.mjs';
import { assertSafePerfDatabaseUrl, assertSafePerfRedisUrl } from '../lib/safety.mjs';

const execFileAsync = promisify(execFile);

function parsePercent(raw) {
  if (!raw || typeof raw !== 'string') return 0;
  const val = Number.parseFloat(raw.replace('%', '').trim());
  return Number.isFinite(val) ? val : 0;
}

function parseMemToMiB(raw) {
  if (!raw || typeof raw !== 'string') return 0;
  const usagePart = raw.split('/')[0].trim();
  const match = usagePart.match(/^([\d.]+)\s*(B|KiB|MiB|GiB|kB|MB|GB)$/i);
  if (!match) return 0;
  const val = Number.parseFloat(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === 'b') return val / (1024 * 1024);
  if (unit === 'kib' || unit === 'kb') return val / 1024;
  if (unit === 'mib' || unit === 'mb') return val;
  if (unit === 'gib' || unit === 'gb') return val * 1024;
  return 0;
}

export function serviceFromContainerName(name) {
  return name
    .replace(/^orderflow-performance-/, '')
    .replace(/-run-[a-f0-9]+$/i, '')
    .replace(/-\d+$/, '');
}

export function startContainerStatsSampler(intervalMs = 2000) {
  const samplesByContainer = new Map();
  let stopped = false;
  let inFlight = false;

  const sampleOnce = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const { stdout } = await execFileAsync('docker', [
        'stats',
        '--no-stream',
        '--format',
        '{{json .}}',
      ]);
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const row = JSON.parse(trimmed);
        if (!row.Name || !row.Name.startsWith('orderflow-performance-')) continue;
        const cpuPct = parsePercent(row.CPUPerc);
        const memMiB = parseMemToMiB(row.MemUsage);
        if (!samplesByContainer.has(row.Name)) {
          samplesByContainer.set(row.Name, []);
        }
        samplesByContainer.get(row.Name).push({ cpuPct, memMiB });
      }
    } catch {
      // Ignore transient docker stats errors if containers are starting/stopping.
    } finally {
      inFlight = false;
    }
  };

  void sampleOnce();
  const timer = setInterval(() => {
    void sampleOnce();
  }, intervalMs);
  timer.unref?.();

  return async function stop() {
    stopped = true;
    clearInterval(timer);
    const perContainer = {};
    const perService = {};
    for (const [name, list] of samplesByContainer.entries()) {
      if (list.length === 0) continue;
      const avgCpuPct = list.reduce((a, b) => a + b.cpuPct, 0) / list.length;
      const maxCpuPct = Math.max(...list.map((s) => s.cpuPct));
      const avgMemMiB = list.reduce((a, b) => a + b.memMiB, 0) / list.length;
      const maxMemMiB = Math.max(...list.map((s) => s.memMiB));
      const stats = {
        samples: list.length,
        avgCpuPct: Number(avgCpuPct.toFixed(2)),
        maxCpuPct: Number(maxCpuPct.toFixed(2)),
        avgMemMiB: Number(avgMemMiB.toFixed(2)),
        maxMemMiB: Number(maxMemMiB.toFixed(2)),
      };
      perContainer[name] = stats;
      const service = serviceFromContainerName(name);
      if (!perService[service]) {
        perService[service] = {
          containers: 1,
          avgCpuPct: stats.avgCpuPct,
          maxCpuPct: stats.maxCpuPct,
          avgMemMiB: stats.avgMemMiB,
          maxMemMiB: stats.maxMemMiB,
        };
      } else {
        perService[service].containers += 1;
        perService[service].avgCpuPct = Number(
          (perService[service].avgCpuPct + stats.avgCpuPct).toFixed(2),
        );
        perService[service].maxCpuPct = Number(
          Math.max(perService[service].maxCpuPct, stats.maxCpuPct).toFixed(2),
        );
        perService[service].avgMemMiB = Number(
          (perService[service].avgMemMiB + stats.avgMemMiB).toFixed(2),
        );
        perService[service].maxMemMiB = Number(
          (perService[service].maxMemMiB + stats.maxMemMiB).toFixed(2),
        );
      }
    }
    return { perService, perContainer };
  };
}

export async function resetPgStatStatements(envOverrides = {}) {
  const env = loadPerfEnv(envOverrides);
  assertSafePerfDatabaseUrl(env.PERF_DATABASE_URL);
  const { Pool } = await loadApiDependencies();
  const pool = new Pool({ connectionString: env.PERF_DATABASE_URL });
  try {
    await pool.query('SELECT pg_stat_statements_reset()');
  } catch {
    // Extension may not be present in older snapshots.
  } finally {
    await pool.end();
  }
}

export async function captureDbAndRedisSnapshot(envOverrides = {}) {
  const env = loadPerfEnv(envOverrides);
  const { dbName } = assertSafePerfDatabaseUrl(env.PERF_DATABASE_URL);
  assertSafePerfRedisUrl(env.PERF_REDIS_URL);
  const { Pool, Redis } = await loadApiDependencies();
  const pool = new Pool({ connectionString: env.PERF_DATABASE_URL });
  const redis = new Redis(env.PERF_REDIS_URL, {
    maxRetriesPerRequest: 2,
    connectTimeout: 3_000,
  });

  try {
    const dbSizeRes = await pool.query(
      'SELECT pg_database_size(current_database())::bigint AS db_size_bytes',
    );

    const dbStatsRes = await pool.query(
      `
      SELECT
        xact_commit::bigint AS xact_commit,
        xact_rollback::bigint AS xact_rollback,
        blks_read::bigint AS blks_read,
        blks_hit::bigint AS blks_hit,
        tup_returned::bigint AS tup_returned,
        tup_fetched::bigint AS tup_fetched,
        tup_inserted::bigint AS tup_inserted,
        tup_updated::bigint AS tup_updated,
        tup_deleted::bigint AS tup_deleted,
        conflicts::bigint AS conflicts,
        deadlocks::bigint AS deadlocks
      FROM pg_stat_database
      WHERE datname = $1
      `,
      [dbName],
    );

    const activityRes = await pool.query(
      `
      SELECT
        count(*) FILTER (WHERE state = 'active')::int AS active,
        count(*) FILTER (WHERE wait_event_type IS NOT NULL AND state = 'active')::int AS waiting,
        count(*) FILTER (WHERE wait_event_type = 'Lock')::int AS lock_waiting,
        count(*)::int AS total_connections
      FROM pg_stat_activity
      WHERE datname = $1 AND pid <> pg_backend_pid()
      `,
      [dbName],
    );

    const locksRes = await pool.query(`
      SELECT count(*)::int AS ungranted_locks
      FROM pg_locks
      WHERE NOT granted
    `);

    let topStatements = [];
    try {
      const stmtRes = await pool.query(`
        SELECT
          calls::bigint AS calls,
          round(total_exec_time::numeric, 2)::float8 AS total_exec_time_ms,
          round(mean_exec_time::numeric, 2)::float8 AS mean_exec_time_ms,
          round(max_exec_time::numeric, 2)::float8 AS max_exec_time_ms,
          rows::bigint AS rows,
          left(regexp_replace(query, '\\s+', ' ', 'g'), 180) AS query
        FROM pg_stat_statements
        WHERE query NOT LIKE '%pg_stat_%'
        ORDER BY total_exec_time DESC
        LIMIT 10
      `);
      topStatements = stmtRes.rows;
    } catch {
      topStatements = [];
    }

    const memInfo = await redis.info('memory');
    const usedMatch = memInfo.match(/used_memory:(\d+)/);
    const usedHumanMatch = memInfo.match(/used_memory_human:([^\r\n]+)/);

    return {
      capturedAt: new Date().toISOString(),
      pgDatabaseSizeBytes: Number(dbSizeRes.rows[0]?.db_size_bytes ?? 0),
      pgStatDatabase: dbStatsRes.rows[0] ?? null,
      pgActivity: activityRes.rows[0] ?? null,
      ungrantedLocks: locksRes.rows[0]?.ungranted_locks ?? 0,
      topStatements,
      redis: {
        usedMemoryBytes: usedMatch ? Number(usedMatch[1]) : null,
        usedMemoryHuman: usedHumanMatch ? usedHumanMatch[1].trim() : null,
      },
    };
  } finally {
    await redis.quit().catch(() => redis.disconnect());
    await pool.end();
  }
}

export function computePgStatDelta(before, after) {
  if (!before?.pgStatDatabase || !after?.pgStatDatabase) return null;
  const delta = {};
  for (const key of Object.keys(after.pgStatDatabase)) {
    delta[key] =
      Number(after.pgStatDatabase[key] ?? 0) -
      Number(before.pgStatDatabase[key] ?? 0);
  }
  return delta;
}

async function promQuery(promUrl, expr, timeSec) {
  const url = `${promUrl}/api/v1/query?query=${encodeURIComponent(expr)}&time=${Math.floor(timeSec)}`;
  const res = await fetch(url, { headers: { connection: 'close' } });
  if (!res.ok) return null;
  const data = await res.json();
  const val = data?.data?.result?.[0]?.value?.[1];
  return val !== undefined && val !== 'NaN' ? Number(val) : null;
}

async function promMaxOverRange(promUrl, expr, startSec, endSec, stepSec = 5) {
  const url = `${promUrl}/api/v1/query_range?query=${encodeURIComponent(expr)}&start=${Math.floor(startSec)}&end=${Math.ceil(endSec)}&step=${stepSec}s`;
  const res = await fetch(url, { headers: { connection: 'close' } });
  if (!res.ok) return null;
  const data = await res.json();
  const series = data?.data?.result ?? [];
  let maxVal = null;
  for (const item of series) {
    for (const [, raw] of item.values ?? []) {
      const n = Number(raw);
      if (Number.isFinite(n)) {
        maxVal = maxVal === null ? n : Math.max(maxVal, n);
      }
    }
  }
  return maxVal;
}

export async function queryPrometheusRunSummary(
  startMs,
  endMs,
  promUrl = 'http://127.0.0.1:9090',
) {
  try {
    const health = await fetch(`${promUrl}/-/ready`, {
      headers: { connection: 'close' },
    });
    if (!health.ok) return null;

    const startSec = startMs / 1000;
    const endSec = endMs / 1000;
    const windowSec = Math.max(15, Math.ceil(endSec - startSec));
    const w = `${windowSec}s`;

    const [
      apiEventLoopP99Ms,
      workerEventLoopP99Ms,
      apiPoolUtilMax,
      workerPoolUtilMax,
      dbPoolPendingMax,
      dbRetriesIncrease,
      outboxOldestEligibleAgeMaxSec,
      outboxDispatchP95Sec,
      queueWaitingMax,
    ] = await Promise.all([
      promMaxOverRange(
        promUrl,
        'max(nodejs_eventloop_delay_p99_seconds{job="orderflow/orderflow-api"}) * 1000',
        startSec,
        endSec,
      ),
      promMaxOverRange(
        promUrl,
        'max(nodejs_eventloop_delay_p99_seconds{job="orderflow/orderflow-worker"}) * 1000',
        startSec,
        endSec,
      ),
      promMaxOverRange(
        promUrl,
        'max(sum by (instance) (db_client_connection_count{job="orderflow/orderflow-api",db_client_connection_state="used"}) / sum by (instance) (db_client_connection_max{job="orderflow/orderflow-api"}))',
        startSec,
        endSec,
      ),
      promMaxOverRange(
        promUrl,
        'max(sum by (instance) (db_client_connection_count{job="orderflow/orderflow-worker",db_client_connection_state="used"}) / sum by (instance) (db_client_connection_max{job="orderflow/orderflow-worker"}))',
        startSec,
        endSec,
      ),
      promMaxOverRange(
        promUrl,
        'max(db_client_connection_pending_requests)',
        startSec,
        endSec,
      ),
      promQuery(
        promUrl,
        `sum(increase(orderflow_db_transaction_retries_total[${w}]))`,
        endSec,
      ),
      promMaxOverRange(
        promUrl,
        'max(orderflow_outbox_oldest_eligible_age_seconds)',
        startSec,
        endSec,
      ),
      promQuery(
        promUrl,
        `histogram_quantile(0.95, sum by (le) (increase(orderflow_outbox_dispatch_latency_seconds_bucket[${w}])))`,
        endSec,
      ),
      promMaxOverRange(
        promUrl,
        'max(sum by (messaging_destination_name) (orderflow_queue_jobs{orderflow_queue_state="wait"}))',
        startSec,
        endSec,
      ),
    ]);

    return {
      apiEventLoopP99Ms,
      workerEventLoopP99Ms,
      apiPoolUtilMax,
      workerPoolUtilMax,
      dbPoolPendingMax,
      dbRetriesIncrease,
      outboxOldestEligibleAgeMaxSec,
      outboxDispatchP95Sec,
      queueWaitingMax,
    };
  } catch {
    return null;
  }
}
