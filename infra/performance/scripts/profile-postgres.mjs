import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadApiDependencies } from '../lib/api-deps.mjs';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import {
  assertPerfOptIn,
  assertSafePerfDatabaseUrl,
  verifyLiveDatabaseIdentity,
} from '../lib/safety.mjs';

function parseArgs(argv) {
  const opts = { label: 'before', out: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--label' && argv[i + 1]) {
      opts.label = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--out' && argv[i + 1]) {
      opts.out = argv[i + 1];
      i += 1;
    }
  }
  return opts;
}

function summarizePlanTree(node, acc = null) {
  const out = acc ?? {
    nodeTypes: [],
    scans: [],
    sharedHitBlocks: 0,
    sharedReadBlocks: 0,
    rowsRemovedByFilter: 0,
  };
  if (!node || typeof node !== 'object') return out;
  if (node['Node Type']) {
    out.nodeTypes.push(node['Node Type']);
    if (/Scan/i.test(node['Node Type'])) {
      out.scans.push({
        type: node['Node Type'],
        relation: node['Relation Name'] ?? null,
        index: node['Index Name'] ?? null,
        actualRows: node['Actual Rows'] ?? 0,
        loops: node['Actual Loops'] ?? 1,
        rowsRemovedByFilter: node['Rows Removed by Filter'] ?? 0,
      });
    }
  }
  if (typeof node['Rows Removed by Filter'] === 'number') {
    out.rowsRemovedByFilter += node['Rows Removed by Filter'];
  }
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) {
      summarizePlanTree(child, out);
    }
  }
  return out;
}

async function explainQuery(pool, name, sqlText, params = [], transactionalRollback = false) {
  const explainSql = `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sqlText}`;
  let planDoc;
  if (transactionalRollback) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(explainSql, params);
      planDoc = res.rows[0]['QUERY PLAN'][0];
      await client.query('ROLLBACK');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } else {
    const res = await pool.query(explainSql, params);
    planDoc = res.rows[0]['QUERY PLAN'][0];
  }

  const root = planDoc.Plan ?? {};
  const tree = summarizePlanTree(root);
  return {
    name,
    planningTimeMs: Number((planDoc['Planning Time'] ?? 0).toFixed(3)),
    executionTimeMs: Number((planDoc['Execution Time'] ?? 0).toFixed(3)),
    actualRows: root['Actual Rows'] ?? 0,
    sharedHitBlocks: root['Shared Hit Blocks'] ?? 0,
    sharedReadBlocks: root['Shared Read Blocks'] ?? 0,
    scans: tree.scans,
    nodeTypes: [...new Set(tree.nodeTypes)],
    rowsRemovedByFilter: tree.rowsRemovedByFilter,
    plan: planDoc,
  };
}

export async function runPostgresProfile(options = {}) {
  const env = loadPerfEnv(options.envOverrides);
  assertPerfOptIn(env);
  const { dbName } = assertSafePerfDatabaseUrl(env.PERF_DATABASE_URL);
  const { Pool } = await loadApiDependencies();
  const pool = new Pool({ connectionString: env.PERF_DATABASE_URL });

  try {
    await verifyLiveDatabaseIdentity(pool, dbName);
    await pool.query('ANALYZE');

    const [
      orgRow,
      storeRow,
      categoryRow,
      cursorProdRow,
      customerRow,
    ] = await Promise.all([
      pool.query(
        `SELECT organization_id FROM products GROUP BY organization_id ORDER BY count(*) DESC LIMIT 1`,
      ),
      pool.query(
        `SELECT id FROM stores WHERE status = 'active' ORDER BY id DESC LIMIT 1`,
      ),
      pool.query(
        `SELECT category_id FROM products WHERE status = 'active' GROUP BY category_id ORDER BY count(*) DESC LIMIT 1`,
      ),
      pool.query(
        `SELECT id FROM products WHERE status = 'active' ORDER BY id DESC OFFSET 50 LIMIT 1`,
      ),
      pool.query(
        `SELECT customer_user_id FROM checkouts GROUP BY customer_user_id ORDER BY count(*) DESC LIMIT 1`,
      ),
    ]);

    const organizationId = orgRow.rows[0]?.organization_id;
    const storeId = storeRow.rows[0]?.id;
    const categoryId = categoryRow.rows[0]?.category_id;
    const cursorProductId = cursorProdRow.rows[0]?.id;
    const customerUserId = customerRow.rows[0]?.customer_user_id;

    const queries = [
      {
        name: 'public_products_list',
        sql: `
          SELECT p.*
          FROM products p
          INNER JOIN stores s ON p.store_id = s.id AND s.status = 'active'
          WHERE p.status = 'active'
          ORDER BY p.id DESC
          LIMIT 21
        `,
        params: [],
      },
      {
        name: 'public_products_category_page',
        sql: `
          SELECT p.*
          FROM products p
          INNER JOIN stores s ON p.store_id = s.id AND s.status = 'active'
          WHERE p.status = 'active' AND p.category_id = $1 AND p.id < $2
          ORDER BY p.id DESC
          LIMIT 11
        `,
        params: [categoryId, cursorProductId],
      },
      {
        name: 'public_products_search',
        sql: `
          SELECT p.*
          FROM products p
          INNER JOIN stores s ON p.store_id = s.id AND s.status = 'active'
          WHERE p.status = 'active'
            AND to_tsvector('simple', p.name || ' ' || p.description) @@ plainto_tsquery('simple', 'ceramic')
          ORDER BY p.id DESC
          LIMIT 11
        `,
        params: [],
      },
      {
        name: 'public_store_products_search',
        sql: `
          SELECT p.*
          FROM products p
          INNER JOIN stores s ON p.store_id = s.id AND s.status = 'active'
          WHERE p.status = 'active' AND p.store_id = $1
            AND to_tsvector('simple', p.name || ' ' || p.description) @@ plainto_tsquery('simple', 'ceramic')
          ORDER BY p.id DESC
          LIMIT 11
        `,
        params: [storeId],
      },
      {
        name: 'merchant_products_page',
        sql: `
          SELECT id, organization_id, store_id
          FROM products
          WHERE organization_id = $1
          ORDER BY id DESC
          LIMIT 21
        `,
        params: [organizationId],
      },
      {
        name: 'merchant_orders_page',
        sql: `
          SELECT so.*, c.status
          FROM store_orders so
          INNER JOIN checkouts c ON so.checkout_id = c.id
          WHERE so.organization_id = $1
          ORDER BY so.created_at DESC, so.id DESC
          LIMIT 21
        `,
        params: [organizationId],
      },
      {
        name: 'merchant_orders_page_paginated',
        sql: `
          SELECT *
          FROM store_orders
          WHERE organization_id = $1
          ORDER BY created_at DESC, id DESC
          LIMIT 21
        `,
        params: [organizationId],
      },
      {
        name: 'merchant_orders_checkouts_pk_lookup',
        sql: `
          SELECT id, status, reservation_expires_at, confirmed_at, cancelled_at, expired_at
          FROM checkouts
          WHERE id = ANY(
            ARRAY(
              SELECT checkout_id
              FROM store_orders
              WHERE organization_id = $1
              ORDER BY created_at DESC, id DESC
              LIMIT 21
            )
          )
        `,
        params: [organizationId],
      },
      {
        name: 'customer_checkouts_page',
        sql: `
          SELECT *
          FROM checkouts
          WHERE customer_user_id = $1
          ORDER BY created_at DESC, id DESC
          LIMIT 11
        `,
        params: [customerUserId],
      },
      {
        name: 'checkout_expiration_sweep',
        sql: `
          SELECT *
          FROM checkouts
          WHERE status = 'pending_payment' AND reservation_expires_at <= clock_timestamp()
          ORDER BY reservation_expires_at ASC, id ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        `,
        params: [],
        rollback: true,
      },
      {
        name: 'outbox_relay_claim',
        sql: `
          SELECT *
          FROM outbox_deliveries
          WHERE state = 'pending' AND next_attempt_at <= clock_timestamp()
          ORDER BY next_attempt_at ASC, id ASC
          LIMIT 50
          FOR UPDATE SKIP LOCKED
        `,
        params: [],
        rollback: true,
      },
      {
        name: 'outbox_observe_backlog',
        sql: `
          WITH t AS (SELECT clock_timestamp() AS now)
          SELECT
            (SELECT count(*) FROM (SELECT 1 FROM outbox_deliveries, t WHERE state = 'pending' AND next_attempt_at <= t.now LIMIT 1001) x)::text AS due,
            (SELECT count(*) FROM (SELECT 1 FROM outbox_deliveries, t WHERE state = 'pending' AND next_attempt_at > t.now LIMIT 1001) x)::text AS backoff,
            (SELECT count(*) FROM (SELECT 1 FROM outbox_deliveries, t WHERE state = 'dispatched' AND available_at > t.now AND (lease_until IS NULL OR lease_until > t.now) LIMIT 1001) x)::text AS scheduled,
            (SELECT count(*) FROM (SELECT 1 FROM outbox_deliveries, t WHERE state IN ('dispatching', 'dispatched', 'processing') AND (lease_until IS NULL OR lease_until > t.now) AND NOT (state = 'dispatched' AND available_at > t.now) LIMIT 1001) x)::text AS in_flight,
            (SELECT count(*) FROM (SELECT 1 FROM outbox_deliveries, t WHERE state IN ('dispatching', 'dispatched', 'processing') AND lease_until <= t.now LIMIT 1001) x)::text AS lease_expired,
            (SELECT count(*) FROM (SELECT 1 FROM outbox_deliveries WHERE state = 'dead_lettered' LIMIT 1001) x)::text AS dead_lettered,
            (SELECT extract(epoch FROM t.now - d.next_attempt_at) FROM outbox_deliveries d, t WHERE d.state = 'pending' AND d.next_attempt_at <= t.now ORDER BY d.next_attempt_at ASC LIMIT 1)::text AS oldest_due_s,
            (SELECT extract(epoch FROM t.now - d.lease_until) FROM outbox_deliveries d, t WHERE d.state IN ('dispatching', 'dispatched', 'processing') AND d.lease_until <= t.now ORDER BY d.lease_until ASC LIMIT 1)::text AS oldest_expired_s
        `,
        params: [],
      },
    ];

    const plans = [];
    for (const q of queries) {
      plans.push(await explainQuery(pool, q.name, q.sql, q.params, Boolean(q.rollback)));
    }

    const tableStats = await pool.query(`
      SELECT
        relname,
        seq_scan::bigint,
        seq_tup_read::bigint,
        idx_scan::bigint,
        idx_tup_fetch::bigint,
        n_live_tup::bigint,
        n_dead_tup::bigint
      FROM pg_stat_user_tables
      ORDER BY n_live_tup DESC, relname ASC
    `);

    const indexStats = await pool.query(`
      SELECT
        relname AS table_name,
        indexrelname AS index_name,
        idx_scan::bigint,
        idx_tup_read::bigint,
        idx_tup_fetch::bigint
      FROM pg_stat_user_indexes
      ORDER BY idx_scan DESC, relname ASC
      LIMIT 40
    `);

    const report = {
      schemaVersion: 1,
      capturedAt: new Date().toISOString(),
      label: options.label ?? 'before',
      sampleParams: {
        organizationId,
        storeId,
        categoryId,
        cursorProductId,
        customerUserId,
      },
      plans,
      tableStats: tableStats.rows,
      indexStats: indexStats.rows,
    };

    const outPath = resolve(
      REPO_ROOT,
      options.out ?? `.perf-results/profile-postgres-${report.label}.json`,
    );
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(report, null, 2));

    console.log(`=== PostgreSQL EXPLAIN Summary (${report.label}) ===`);
    for (const p of plans) {
      console.log(
        JSON.stringify({
          name: p.name,
          planMs: p.planningTimeMs,
          execMs: p.executionTimeMs,
          rows: p.actualRows,
          hits: p.sharedHitBlocks,
          reads: p.sharedReadBlocks,
          filtered: p.rowsRemovedByFilter,
          scans: p.scans.map((s) => `${s.type}${s.index ? `(${s.index})` : s.relation ? `(${s.relation})` : ''}`),
        }),
      );
    }
    console.log(`Full profile written to ${outPath}`);
    return report;
  } finally {
    await pool.end();
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  await runPostgresProfile(args);
}
