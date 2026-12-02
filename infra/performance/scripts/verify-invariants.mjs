import { fileURLToPath } from 'node:url';
import { loadApiDependencies } from '../lib/api-deps.mjs';
import { loadPerfEnv } from '../lib/env.mjs';
import {
  assertPerfOptIn,
  assertSafePerfDatabaseUrl,
  verifyLiveDatabaseIdentity,
} from '../lib/safety.mjs';

function parseArgs(argv) {
  const opts = {
    flashProductId: null,
    expectedFlashReserved: null,
    expectedFlashConsumed: null,
    expectedFlashOnHand: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--flash-product-id' && next) {
      opts.flashProductId = next;
      i += 1;
    } else if (arg === '--expected-flash-reserved' && next) {
      opts.expectedFlashReserved = Number(next);
      i += 1;
    } else if (arg === '--expected-flash-consumed' && next) {
      opts.expectedFlashConsumed = Number(next);
      i += 1;
    } else if (arg === '--expected-flash-on-hand' && next) {
      opts.expectedFlashOnHand = Number(next);
      i += 1;
    }
  }
  return opts;
}

export async function evaluateInvariantsWithPool(pool, options = {}) {
  const checksRes = await pool.query(`
    SELECT
      (SELECT count(*)::int
       FROM inventory_items
       WHERE on_hand < 0 OR reserved < 0 OR reserved > on_hand) AS negative_or_over_reserved,

      (SELECT count(*)::int
       FROM inventory_items ii
       LEFT JOIN (
         SELECT product_id, COALESCE(SUM(reserved_quantity), 0)::int AS held_qty
         FROM inventory_reservations
         WHERE status = 'held'
         GROUP BY product_id
       ) r ON r.product_id = ii.product_id
       WHERE ii.reserved <> COALESCE(r.held_qty, 0)) AS reserved_ledger_mismatches,

      (SELECT count(*)::int
       FROM order_items oi
       JOIN checkouts c ON c.id = oi.checkout_id
       LEFT JOIN inventory_reservations ir ON ir.order_item_id = oi.id
       WHERE ir.id IS NULL
          OR ir.reserved_quantity <> oi.quantity
          OR (c.status = 'pending_payment' AND ir.status <> 'held')
          OR (c.status = 'confirmed' AND ir.status <> 'consumed')
          OR (c.status IN ('cancelled', 'expired') AND ir.status <> 'released')) AS missing_or_mismatched_reservations,

      (SELECT count(*)::int
       FROM (
         SELECT customer_user_id, idempotency_key
         FROM checkouts
         GROUP BY 1, 2
         HAVING count(*) > 1
       ) dup_chk) AS duplicate_checkout_idempotency,

      (SELECT count(*)::int
       FROM (
         SELECT checkout_id
         FROM payments
         GROUP BY 1
         HAVING count(*) > 1
       ) dup_pay) AS duplicate_payments_per_checkout,

      (SELECT count(*)::int
       FROM (
         SELECT payment_id
         FROM payment_refunds
         GROUP BY 1
         HAVING count(*) > 1
       ) dup_ref) AS duplicate_refunds_per_payment,

      (SELECT count(*)::int
       FROM checkouts c
       LEFT JOIN payments p ON p.checkout_id = c.id
       WHERE c.status = 'confirmed'
         AND (
           p.id IS NULL
           OR p.collection_status <> 'captured'
           OR p.application_status <> 'applied'
           OR p.captured_amount_minor <> c.total_amount_minor
         )) AS confirmed_without_applied_payment,

      (SELECT count(*)::int
       FROM inventory_reservations ir
       LEFT JOIN (
         SELECT
           reservation_id,
           count(*) FILTER (WHERE event_type = 'reserved')::int AS reserved_events,
           count(*) FILTER (WHERE event_type = 'consumed')::int AS consumed_events,
           count(*) FILTER (WHERE event_type = 'released')::int AS released_events
         FROM inventory_reservation_events
         GROUP BY reservation_id
       ) ev ON ev.reservation_id = ir.id
       WHERE COALESCE(ev.reserved_events, 0) <> 1
          OR (ir.status = 'consumed' AND (COALESCE(ev.consumed_events, 0) <> 1 OR COALESCE(ev.released_events, 0) <> 0))
          OR (ir.status = 'released' AND (COALESCE(ev.released_events, 0) <> 1 OR COALESCE(ev.consumed_events, 0) <> 0))
          OR (ir.status = 'held' AND (COALESCE(ev.consumed_events, 0) <> 0 OR COALESCE(ev.released_events, 0) <> 0))) AS duplicate_or_missing_reservation_events
  `);

  const counts = checksRes.rows[0];
  const failures = [];
  for (const [key, value] of Object.entries(counts)) {
    if (Number(value) !== 0) {
      failures.push(`${key}=${value}`);
    }
  }

  let flashSummary = null;
  if (options.flashProductId) {
    const flashRes = await pool.query(
      `
      SELECT
        ii.on_hand::int AS on_hand,
        ii.reserved::int AS reserved,
        ii.version::int AS version,
        (SELECT count(*)::int FROM inventory_reservations ir WHERE ir.product_id = $1 AND ir.status = 'held') AS held_reservations,
        (SELECT count(*)::int FROM inventory_reservations ir WHERE ir.product_id = $1 AND ir.status = 'consumed') AS consumed_reservations,
        (SELECT count(*)::int FROM inventory_reservations ir WHERE ir.product_id = $1 AND ir.status = 'released') AS released_reservations,
        (SELECT count(DISTINCT ir.checkout_id)::int FROM inventory_reservations ir WHERE ir.product_id = $1 AND ir.status IN ('held', 'consumed')) AS active_or_confirmed_checkouts
      FROM inventory_items ii
      WHERE ii.product_id = $1
      `,
      [options.flashProductId],
    );
    flashSummary = flashRes.rows[0] ?? null;
    if (!flashSummary) {
      failures.push(`flash_product_missing=${options.flashProductId}`);
    } else {
      if (
        options.expectedFlashReserved !== undefined &&
        options.expectedFlashReserved !== null &&
        flashSummary.reserved !== options.expectedFlashReserved
      ) {
        failures.push(
          `flash_reserved=${flashSummary.reserved} (expected ${options.expectedFlashReserved})`,
        );
      }
      if (
        options.expectedFlashConsumed !== undefined &&
        options.expectedFlashConsumed !== null &&
        flashSummary.consumed_reservations !== options.expectedFlashConsumed
      ) {
        failures.push(
          `flash_consumed=${flashSummary.consumed_reservations} (expected ${options.expectedFlashConsumed})`,
        );
      }
      if (
        options.expectedFlashOnHand !== undefined &&
        options.expectedFlashOnHand !== null &&
        flashSummary.on_hand !== options.expectedFlashOnHand
      ) {
        failures.push(
          `flash_on_hand=${flashSummary.on_hand} (expected ${options.expectedFlashOnHand})`,
        );
      }
    }
  }

  const backlogRes = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM outbox_deliveries WHERE state IN ('pending', 'dispatched', 'processing')) AS outbox_inflight,
      (SELECT count(*)::int FROM outbox_deliveries WHERE state = 'dead_lettered') AS outbox_dead_lettered,
      (SELECT count(*)::int FROM payment_gateway_operations WHERE status IN ('pending', 'in_progress', 'uncertain')) AS payment_ops_pending,
      (SELECT count(*)::int FROM payment_gateway_operations WHERE status = 'review_required') AS payment_ops_review,
      (SELECT count(*)::int FROM payment_provider_events WHERE processing_status IN ('received', 'failed')) AS provider_events_pending,
      (SELECT count(*)::int FROM payment_provider_events WHERE processing_status = 'review_required') AS provider_events_review,
      (SELECT count(*)::int FROM payment_refunds WHERE status IN ('requested', 'processing', 'failed')) AS refunds_unresolved,
      (SELECT count(*)::int FROM checkouts WHERE status = 'pending_payment' AND reservation_expires_at <= now()) AS overdue_expirations,
      (SELECT count(*)::int FROM checkouts WHERE status = 'confirmed') AS confirmed_checkouts,
      (SELECT count(*)::int FROM checkouts WHERE status = 'pending_payment') AS pending_checkouts,
      (SELECT count(*)::int FROM checkouts WHERE status = 'expired') AS expired_checkouts
  `);

  return {
    passed: failures.length === 0,
    failures,
    checks: counts,
    flashSummary,
    backlog: backlogRes.rows[0],
  };
}

export async function verifyDatabaseInvariants(options = {}) {
  const env = loadPerfEnv(options.envOverrides);
  assertPerfOptIn(env);
  const { dbName } = assertSafePerfDatabaseUrl(env.PERF_DATABASE_URL);
  const { Pool } = await loadApiDependencies();
  const pool = new Pool({ connectionString: env.PERF_DATABASE_URL });

  try {
    await verifyLiveDatabaseIdentity(pool, dbName);
    const result = await evaluateInvariantsWithPool(pool, options);
    if (!result.passed && !options.allowFailure) {
      throw new Error(
        `Database invariant verification failed: ${result.failures.join(', ')}`,
      );
    }
    return result;
  } finally {
    await pool.end();
  }
}

export async function waitForBacklogDrain(options = {}) {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const pollMs = options.pollMs ?? 500;
  const env = loadPerfEnv(options.envOverrides);
  assertPerfOptIn(env);
  const { dbName } = assertSafePerfDatabaseUrl(env.PERF_DATABASE_URL);
  const { Pool } = await loadApiDependencies();
  const pool = new Pool({ connectionString: env.PERF_DATABASE_URL });

  try {
    await verifyLiveDatabaseIdentity(pool, dbName);
    const startedMs = Date.now();
    const deadline = startedMs + timeoutMs;
    while (true) {
      const { rows } = await pool.query(`
        SELECT
          (SELECT count(*)::int FROM outbox_deliveries
            WHERE state = 'processing'
               OR (state IN ('pending', 'dispatched') AND available_at <= clock_timestamp())) AS outbox_inflight,
          (SELECT count(*)::int FROM payment_gateway_operations WHERE status IN ('pending', 'in_progress', 'uncertain')) AS payment_ops_pending,
          (SELECT count(*)::int FROM payment_provider_events WHERE processing_status IN ('received', 'failed')) AS provider_events_pending,
          (SELECT count(*)::int FROM payment_refunds WHERE status IN ('requested', 'processing')) AS refunds_pending
      `);
      const row = rows[0];
      const remaining =
        row.outbox_inflight +
        row.payment_ops_pending +
        row.provider_events_pending +
        row.refunds_pending;
      if (remaining === 0) {
        return { drained: true, drainMs: Date.now() - startedMs, remaining: 0, snapshot: row };
      }
      if (Date.now() >= deadline) {
        return { drained: false, drainMs: Date.now() - startedMs, remaining, snapshot: row };
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  } finally {
    await pool.end();
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const result = await verifyDatabaseInvariants(args);
  console.log(JSON.stringify({ event: 'perf_invariants_verified', ...result }, null, 2));
}
