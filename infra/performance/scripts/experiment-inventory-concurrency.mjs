import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadApiDependencies } from '../lib/api-deps.mjs';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import {
  assertPerfOptIn,
  assertSafePerfDatabaseUrl,
  verifyLiveDatabaseIdentity,
} from '../lib/safety.mjs';

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[Math.max(0, idx)].toFixed(3));
}

async function setupExperimentSchema(pool) {
  await pool.query(`DROP TABLE IF EXISTS _exp_reservation_events, _exp_reservations, _exp_inventory_items`);
  await pool.query(`
    CREATE TABLE _exp_inventory_items (
      product_id uuid PRIMARY KEY,
      on_hand integer NOT NULL,
      reserved integer NOT NULL DEFAULT 0,
      version integer NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT _exp_inventory_bounds CHECK (on_hand >= 0 AND reserved >= 0 AND reserved <= on_hand AND version >= 0)
    );
    CREATE TABLE _exp_reservations (
      id uuid PRIMARY KEY,
      attempt_id uuid NOT NULL UNIQUE,
      product_id uuid NOT NULL REFERENCES _exp_inventory_items(product_id),
      quantity integer NOT NULL CHECK (quantity >= 1),
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE _exp_reservation_events (
      id uuid PRIMARY KEY,
      reservation_id uuid NOT NULL REFERENCES _exp_reservations(id),
      product_id uuid NOT NULL,
      inventory_version integer NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (product_id, inventory_version)
    );
  `);
}

async function resetExperimentData(pool, productCount, onHandPerProduct) {
  await pool.query(`TRUNCATE _exp_reservation_events, _exp_reservations, _exp_inventory_items`);
  const productIds = [];
  const values = [];
  const placeholders = [];
  for (let i = 0; i < productCount; i += 1) {
    const id = randomUUID();
    productIds.push(id);
    const base = values.length;
    values.push(id, onHandPerProduct);
    placeholders.push(`($${base + 1}, $${base + 2}, 0, 0)`);
  }
  await pool.query(
    `INSERT INTO _exp_inventory_items (product_id, on_hand, reserved, version) VALUES ${placeholders.join(', ')}`,
    values,
  );
  return productIds;
}

async function attemptSerializable(pool, productId, attemptId) {
  const maxAttempts = 8;
  let retries = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      const sel = await client.query(
        `SELECT on_hand, reserved, version FROM _exp_inventory_items WHERE product_id = $1 FOR UPDATE`,
        [productId],
      );
      const row = sel.rows[0];
      if (!row || row.on_hand - row.reserved < 1) {
        await client.query('ROLLBACK');
        return { outcome: 'insufficient_stock', retries };
      }
      const nextReserved = row.reserved + 1;
      const nextVersion = row.version + 1;
      await client.query(
        `UPDATE _exp_inventory_items SET reserved = $2, version = $3, updated_at = now() WHERE product_id = $1`,
        [productId, nextReserved, nextVersion],
      );
      const resId = randomUUID();
      await client.query(
        `INSERT INTO _exp_reservations (id, attempt_id, product_id, quantity) VALUES ($1, $2, $3, 1)`,
        [resId, attemptId, productId],
      );
      await client.query(
        `INSERT INTO _exp_reservation_events (id, reservation_id, product_id, inventory_version) VALUES ($1, $2, $3, $4)`,
        [randomUUID(), resId, productId, nextVersion],
      );
      await client.query('COMMIT');
      return { outcome: 'reserved', retries };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if ((err?.code === '40001' || err?.code === '40P01') && attempt < maxAttempts) {
        retries += 1;
        await new Promise((r) => setTimeout(r, Math.min(25, attempt * 3)));
        continue;
      }
      return { outcome: err?.code === '40001' ? 'serialization_exhausted' : 'error', retries, code: err?.code };
    } finally {
      client.release();
    }
  }
  return { outcome: 'error', retries };
}

async function attemptExplicitRowLock(pool, productId, attemptId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const sel = await client.query(
      `SELECT on_hand, reserved, version FROM _exp_inventory_items WHERE product_id = $1 FOR UPDATE`,
      [productId],
    );
    const row = sel.rows[0];
    if (!row || row.on_hand - row.reserved < 1) {
      await client.query('ROLLBACK');
      return { outcome: 'insufficient_stock', retries: 0 };
    }
    const nextReserved = row.reserved + 1;
    const nextVersion = row.version + 1;
    await client.query(
      `UPDATE _exp_inventory_items SET reserved = $2, version = $3, updated_at = now() WHERE product_id = $1 AND on_hand - reserved >= 1`,
      [productId, nextReserved, nextVersion],
    );
    const resId = randomUUID();
    await client.query(
      `INSERT INTO _exp_reservations (id, attempt_id, product_id, quantity) VALUES ($1, $2, $3, 1)`,
      [resId, attemptId, productId],
    );
    await client.query(
      `INSERT INTO _exp_reservation_events (id, reservation_id, product_id, inventory_version) VALUES ($1, $2, $3, $4)`,
      [randomUUID(), resId, productId, nextVersion],
    );
    await client.query('COMMIT');
    return { outcome: 'reserved', retries: 0 };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return { outcome: 'error', retries: 0, code: err?.code };
  } finally {
    client.release();
  }
}

async function attemptAtomicConditionalUpdate(pool, productId, attemptId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const upd = await client.query(
      `
      UPDATE _exp_inventory_items
      SET reserved = reserved + 1,
          version = version + 1,
          updated_at = now()
      WHERE product_id = $1
        AND on_hand - reserved >= 1
      RETURNING on_hand, reserved, version
      `,
      [productId],
    );
    if (upd.rows.length === 0) {
      await client.query('ROLLBACK');
      return { outcome: 'insufficient_stock', retries: 0 };
    }
    const row = upd.rows[0];
    const resId = randomUUID();
    await client.query(
      `INSERT INTO _exp_reservations (id, attempt_id, product_id, quantity) VALUES ($1, $2, $3, 1)`,
      [resId, attemptId, productId],
    );
    await client.query(
      `INSERT INTO _exp_reservation_events (id, reservation_id, product_id, inventory_version) VALUES ($1, $2, $3, $4)`,
      [randomUUID(), resId, productId, row.version],
    );
    await client.query('COMMIT');
    return { outcome: 'reserved', retries: 0 };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return { outcome: 'error', retries: 0, code: err?.code };
  } finally {
    client.release();
  }
}

const STRATEGIES = {
  serializable: attemptSerializable,
  explicit_row_lock: attemptExplicitRowLock,
  atomic_conditional_update: attemptAtomicConditionalUpdate,
};

async function runBenchmarkCase(pool, { strategyName, workloadName, productCount, onHandPerProduct, totalAttempts, concurrency }) {
  const fn = STRATEGIES[strategyName];
  const productIds = await resetExperimentData(pool, productCount, onHandPerProduct);
  const latencies = [];
  let reserved = 0;
  let insufficientStock = 0;
  let retries = 0;
  let errors = 0;
  let nextIdx = 0;

  const startedAt = Date.now();
  async function worker() {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= totalAttempts) return;
      const productId = productIds[idx % productIds.length];
      const attemptId = randomUUID();
      const t0 = performance.now();
      const res = await fn(pool, productId, attemptId);
      latencies.push(performance.now() - t0);
      retries += res.retries ?? 0;
      if (res.outcome === 'reserved') reserved += 1;
      else if (res.outcome === 'insufficient_stock') insufficientStock += 1;
      else errors += 1;
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedMs = Date.now() - startedAt;
  latencies.sort((a, b) => a - b);

  const { rows: checkRows } = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM _exp_inventory_items WHERE on_hand < 0 OR reserved < 0 OR reserved > on_hand) AS bad_bounds,
      (SELECT COALESCE(sum(reserved), 0)::int FROM _exp_inventory_items) AS total_reserved_col,
      (SELECT count(*)::int FROM _exp_reservations) AS reservations_count,
      (SELECT count(*)::int FROM _exp_reservation_events) AS events_count,
      (SELECT count(*)::int FROM (
        SELECT i.product_id
        FROM _exp_inventory_items i
        LEFT JOIN (SELECT product_id, count(*)::int AS cnt FROM _exp_reservations GROUP BY product_id) r ON r.product_id = i.product_id
        WHERE i.reserved <> COALESCE(r.cnt, 0)
      ) m) AS mismatches
  `);
  const inv = checkRows[0];
  const expectedMax = productCount * onHandPerProduct;
  const invariantsPassed =
    inv.bad_bounds === 0 &&
    inv.mismatches === 0 &&
    inv.total_reserved_col === reserved &&
    inv.reservations_count === reserved &&
    inv.events_count === reserved &&
    reserved <= expectedMax &&
    (workloadName !== 'hot-product' || reserved === onHandPerProduct);

  return {
    strategy: strategyName,
    workload: workloadName,
    productCount,
    onHandPerProduct,
    totalAttempts,
    concurrency,
    elapsedMs,
    attemptsPerSec: Number(((totalAttempts / elapsedMs) * 1000).toFixed(2)),
    reservationsPerSec: Number(((reserved / elapsedMs) * 1000).toFixed(2)),
    reserved,
    insufficientStock,
    retries,
    errors,
    latencyMs: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      p99: percentile(latencies, 99),
      max: percentile(latencies, 100),
    },
    invariantsPassed,
    invariantCounts: inv,
  };
}

export async function runInventoryConcurrencyExperiment(options = {}) {
  const env = loadPerfEnv({
    ...options.envOverrides,
    ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
  });
  assertPerfOptIn(env, { destructive: true });
  const { dbName } = assertSafePerfDatabaseUrl(env.PERF_DATABASE_URL);
  const { Pool } = await loadApiDependencies();
  const pool = new Pool({ connectionString: env.PERF_DATABASE_URL, max: 20 });

  try {
    await verifyLiveDatabaseIdentity(pool, dbName);
    await setupExperimentSchema(pool);

    const cases = [];
    for (const strategyName of Object.keys(STRATEGIES)) {
      cases.push(
        await runBenchmarkCase(pool, {
          strategyName,
          workloadName: 'low-contention',
          productCount: 200,
          onHandPerProduct: 100,
          totalAttempts: 1000,
          concurrency: 20,
        }),
      );
      cases.push(
        await runBenchmarkCase(pool, {
          strategyName,
          workloadName: 'hot-product',
          productCount: 1,
          onHandPerProduct: 100,
          totalAttempts: 1000,
          concurrency: 50,
        }),
      );
    }

    const report = {
      schemaVersion: 1,
      capturedAt: new Date().toISOString(),
      poolMax: 20,
      cases,
    };

    const outPath = resolve(REPO_ROOT, '.perf-results/inventory-concurrency-experiment.json');
    mkdirSync(resolve(REPO_ROOT, '.perf-results'), { recursive: true });
    writeFileSync(outPath, JSON.stringify(report, null, 2));

    console.log('=== Inventory Concurrency Experiment ===');
    for (const c of cases) {
      console.log(
        JSON.stringify({
          strategy: c.strategy,
          workload: c.workload,
          elapsedMs: c.elapsedMs,
          attemptsPerSec: c.attemptsPerSec,
          reserved: c.reserved,
          conflicts: c.insufficientStock,
          retries: c.retries,
          errors: c.errors,
          p50: c.latencyMs.p50,
          p95: c.latencyMs.p95,
          p99: c.latencyMs.p99,
          invariantsPassed: c.invariantsPassed,
        }),
      );
    }
    return report;
  } finally {
    await pool
      .query(`DROP TABLE IF EXISTS _exp_reservation_events, _exp_reservations, _exp_inventory_items`)
      .catch(() => {});
    await pool.end();
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  await runInventoryConcurrencyExperiment();
}
