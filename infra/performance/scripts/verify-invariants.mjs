import { fileURLToPath } from 'node:url';
import { loadApiDependencies } from '../lib/api-deps.mjs';
import { loadPerfEnv } from '../lib/env.mjs';
import {
  assertPerfOptIn,
  assertSafePerfDatabaseUrl,
  verifyLiveDatabaseIdentity,
} from '../lib/safety.mjs';

const DEFAULT_MAX_EVENT_ATTEMPTS = 10;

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

function normalizeBound(spec) {
  if (spec === undefined || spec === null) {
    return { min: 0, max: 0 };
  }
  if (typeof spec === 'number') {
    return { min: spec, max: spec };
  }
  if (spec.exact !== undefined) {
    return { min: spec.exact, max: spec.exact };
  }
  return {
    min: spec.min ?? 0,
    max: spec.max ?? Number.POSITIVE_INFINITY,
  };
}

export function evaluateTerminalOutcomes(snapshot, expectedTerminals = {}) {
  const checks = [
    ['outbox_dead_lettered', expectedTerminals.outboxDeadLettered],
    ['payment_ops_review', expectedTerminals.paymentOpsReview],
    ['provider_events_review', expectedTerminals.providerEventsReview],
    ['provider_events_exhausted', expectedTerminals.providerEventsExhausted],
    ['payments_review_required', expectedTerminals.paymentsReviewRequired],
    ['refunds_unresolved_failed', expectedTerminals.refundsUnresolvedFailed],
    ['refunds_review_blocked', expectedTerminals.refundsReviewBlocked],
  ];

  const failures = [];
  for (const [field, spec] of checks) {
    const actual = Number(snapshot?.[field] ?? 0);
    const { min, max } = normalizeBound(spec);
    if (actual < min || actual > max) {
      failures.push(`${field}=${actual} (expected ${min}..${max === Number.POSITIVE_INFINITY ? 'inf' : max})`);
    }
  }
  return failures;
}

export async function evaluateBacklogDrainWithPool(pool, options = {}) {
  const maxEventAttempts = Number(
    options.maxEventAttempts ?? DEFAULT_MAX_EVENT_ATTEMPTS,
  );
  const includeScheduled = options.includeScheduled === true;

  const { rows } = await pool.query(
    `
    WITH t AS (SELECT clock_timestamp() AS now)
    SELECT
      (SELECT count(*)::int FROM outbox_deliveries, t
        WHERE state = 'pending' AND next_attempt_at <= t.now) AS outbox_due,
      (SELECT count(*)::int FROM outbox_deliveries, t
        WHERE state = 'pending' AND next_attempt_at > t.now) AS outbox_backoff,
      (SELECT count(*)::int FROM outbox_deliveries, t
        WHERE state = 'dispatching'
          AND (lease_until IS NULL OR lease_until > t.now)) AS outbox_dispatching,
      (SELECT count(*)::int FROM outbox_deliveries, t
        WHERE state = 'dispatched'
          AND available_at <= t.now
          AND (lease_until IS NULL OR lease_until > t.now)) AS outbox_dispatched_due,
      (SELECT count(*)::int FROM outbox_deliveries, t
        WHERE state = 'processing'
          AND (lease_until IS NULL OR lease_until > t.now)) AS outbox_processing,
      (SELECT count(*)::int FROM outbox_deliveries, t
        WHERE state IN ('dispatching', 'dispatched', 'processing')
          AND lease_until <= t.now) AS outbox_lease_expired,
      (SELECT count(*)::int FROM outbox_deliveries, t
        WHERE state = 'dispatched'
          AND available_at > t.now
          AND (lease_until IS NULL OR lease_until > t.now)) AS outbox_scheduled,
      (SELECT count(*)::int FROM outbox_deliveries
        WHERE state = 'dead_lettered') AS outbox_dead_lettered,

      (SELECT count(*)::int FROM checkouts, t
        WHERE status = 'pending_payment' AND reservation_expires_at <= t.now) AS overdue_expirations,
      (SELECT count(*)::int FROM checkouts, t
        WHERE status = 'pending_payment' AND reservation_expires_at > t.now) AS pending_checkouts_future,

      (SELECT count(*)::int FROM payment_gateway_operations
        WHERE status IN ('pending', 'in_progress', 'uncertain')) AS payment_ops_pending,
      (SELECT count(*)::int FROM payment_gateway_operations
        WHERE status = 'review_required') AS payment_ops_review,
      (SELECT count(*)::int FROM payment_gateway_operations
        WHERE status = 'failed_terminal') AS payment_ops_failed_terminal,

      (SELECT count(*)::int FROM payment_provider_events
        WHERE processing_status IN ('received', 'failed')) AS provider_events_pending,
      (SELECT count(*)::int FROM payment_provider_events
        WHERE processing_status IN ('received', 'failed')
          AND attempt_count >= $1) AS provider_events_exhausted,
      (SELECT count(*)::int FROM payment_provider_events
        WHERE processing_status = 'review_required') AS provider_events_review,

      (SELECT count(*)::int FROM payments p
        JOIN checkouts c ON c.id = p.checkout_id, t
        WHERE p.review_required = false
          AND (
            p.verification_status IN ('queued', 'running')
            OR (p.collection_status = 'captured' AND p.application_status = 'pending')
            OR (
              p.collection_status IN ('provisioning', 'requires_action', 'processing')
              AND (
                p.next_reconcile_at IS NULL
                OR p.next_reconcile_at <= t.now
                OR p.reconcile_claim_until IS NOT NULL
              )
            )
            OR (
              p.collection_status = 'awaiting_payment'
              AND (
                c.status IN ('cancelled', 'expired')
                OR c.reservation_expires_at <= t.now
              )
            )
          )) AS payments_reconcile_due,
      (SELECT count(*)::int FROM payments p
        JOIN checkouts c ON c.id = p.checkout_id, t
        WHERE p.review_required = false
          AND p.collection_status = 'awaiting_payment'
          AND c.status = 'pending_payment'
          AND c.reservation_expires_at > t.now) AS payments_awaiting_future,
      (SELECT count(*)::int FROM payments
        WHERE review_required = true) AS payments_review_required,

      (SELECT count(*)::int FROM payment_refunds pr
        JOIN payments p ON p.id = pr.payment_id
        WHERE pr.status IN ('requested', 'processing', 'failed')
          AND p.review_required = false) AS refunds_recoverable,
      (SELECT count(*)::int FROM payment_refunds pr
        JOIN payments p ON p.id = pr.payment_id
        WHERE pr.status IN ('requested', 'processing', 'failed')
          AND p.review_required = true) AS refunds_review_blocked,
      (SELECT count(*)::int FROM payment_refunds
        WHERE status = 'failed') AS refunds_unresolved_failed
    `,
    [maxEventAttempts],
  );

  const row = rows[0] ?? {};
  const n = (k) => Number(row[k] ?? 0);

  const outboxActiveOrOverdue =
    n('outbox_due') +
    n('outbox_backoff') +
    n('outbox_dispatching') +
    n('outbox_dispatched_due') +
    n('outbox_processing') +
    n('outbox_lease_expired');

  const activeRemaining =
    outboxActiveOrOverdue +
    n('overdue_expirations') +
    n('payment_ops_pending') +
    n('provider_events_pending') +
    n('payments_reconcile_due') +
    n('refunds_recoverable') +
    (includeScheduled
      ? n('outbox_scheduled') + n('pending_checkouts_future')
      : 0);

  const snapshot = {
    outbox_due: n('outbox_due'),
    outbox_backoff: n('outbox_backoff'),
    outbox_dispatching: n('outbox_dispatching'),
    outbox_dispatched_due: n('outbox_dispatched_due'),
    outbox_processing: n('outbox_processing'),
    outbox_lease_expired: n('outbox_lease_expired'),
    outbox_inflight: outboxActiveOrOverdue,
    outbox_scheduled: n('outbox_scheduled'),
    outbox_dead_lettered: n('outbox_dead_lettered'),
    overdue_expirations: n('overdue_expirations'),
    pending_checkouts_future: n('pending_checkouts_future'),
    payment_ops_pending: n('payment_ops_pending'),
    payment_ops_review: n('payment_ops_review'),
    payment_ops_failed_terminal: n('payment_ops_failed_terminal'),
    provider_events_pending: n('provider_events_pending'),
    provider_events_exhausted: n('provider_events_exhausted'),
    provider_events_review: n('provider_events_review'),
    payments_reconcile_due: n('payments_reconcile_due'),
    payments_awaiting_future: n('payments_awaiting_future'),
    payments_review_required: n('payments_review_required'),
    refunds_pending: n('refunds_recoverable'),
    refunds_recoverable: n('refunds_recoverable'),
    refunds_review_blocked: n('refunds_review_blocked'),
    refunds_unresolved_failed: n('refunds_unresolved_failed'),
  };

  const terminalFailures = evaluateTerminalOutcomes(
    snapshot,
    options.expectedTerminals,
  );

  return {
    remaining: activeRemaining,
    outboxActiveOrOverdue,
    terminalFailures,
    snapshot,
  };
}

export async function evaluateSimulatorInvariantsWithPool(
  pool,
  simulatorStats,
  options = {},
) {
  if (!simulatorStats) {
    return [];
  }
  const { rows } = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM payments WHERE provider = 'simulated' AND provider_payment_id IS NOT NULL AND provider_payment_id NOT LIKE 'pi_sim_seed_%') AS db_provider_intents,
      (SELECT count(*)::int FROM payments WHERE provider = 'simulated' AND collection_status = 'captured' AND provider_payment_id IS NULL) AS captured_without_provider_id,
      (SELECT count(*)::int FROM payment_refunds WHERE provider = 'simulated' AND provider_refund_id IS NOT NULL AND provider_refund_id NOT LIKE 're_sim_seed_%') AS db_provider_refunds,
      (SELECT count(*)::int FROM payment_refunds WHERE provider = 'simulated' AND status = 'succeeded' AND provider_refund_id IS NULL) AS succeeded_refund_without_provider_id
  `);
  const row = rows[0] ?? {};
  const failures = [];

  if (Number(row.captured_without_provider_id ?? 0) > 0) {
    failures.push(
      `captured_without_provider_id=${row.captured_without_provider_id}`,
    );
  }
  if (Number(row.succeeded_refund_without_provider_id ?? 0) > 0) {
    failures.push(
      `succeeded_refund_without_provider_id=${row.succeeded_refund_without_provider_id}`,
    );
  }
  if (
    !options.allowOrphanedSimulatorObjects &&
    Number(simulatorStats.refundsCount ?? 0) !== Number(row.db_provider_refunds ?? 0)
  ) {
    failures.push(
      `simulator_refund_count_mismatch=${simulatorStats.refundsCount} (db=${row.db_provider_refunds})`,
    );
  }
  if (
    Number(simulatorStats.intentsCount ?? 0) <
    Number(row.db_provider_intents ?? 0)
  ) {
    failures.push(
      `simulator_intent_count_underflow=${simulatorStats.intentsCount} (db=${row.db_provider_intents})`,
    );
  }
  return failures;
}

export async function evaluateFinancialAuditWithPool(
  pool,
  simulatorState,
  options = {},
) {
  const failures = [];
  const simIntents = (simulatorState?.intents ?? []).filter(
    (intent) => !String(intent.providerPaymentId ?? '').startsWith('pi_sim_seed_'),
  );
  const simRefunds = (simulatorState?.refunds ?? []).filter(
    (refund) => !String(refund.providerRefundId ?? '').startsWith('re_sim_seed_'),
  );

  const { rows: dbPayments } = await pool.query(`
    SELECT
      id,
      checkout_id,
      provider_payment_id,
      expected_amount_minor,
      captured_amount_minor,
      currency,
      collection_status,
      application_status,
      review_required,
      next_reconcile_at,
      NOW() AS db_now
    FROM payments
    WHERE provider = 'simulated'
      AND (provider_payment_id IS NULL OR provider_payment_id NOT LIKE 'pi_sim_seed_%')
  `);
  const { rows: dbRefunds } = await pool.query(`
    SELECT
      id,
      payment_id,
      provider_refund_id,
      amount_minor,
      currency,
      status
    FROM payment_refunds
    WHERE provider = 'simulated'
      AND (provider_refund_id IS NULL OR provider_refund_id NOT LIKE 're_sim_seed_%')
  `);

  const dbPaymentByProviderId = new Map();
  const dbPaymentById = new Map();
  for (const row of dbPayments) {
    dbPaymentById.set(row.id, row);
    if (row.provider_payment_id) {
      dbPaymentByProviderId.set(row.provider_payment_id, row);
    }
  }

  const seenCorrelationPaymentIds = new Set();
  for (const intent of simIntents) {
    if (intent.correlationPaymentId) {
      if (seenCorrelationPaymentIds.has(intent.correlationPaymentId)) {
        failures.push(
          `duplicate_simulator_intent_for_payment=${intent.correlationPaymentId}`,
        );
      }
      seenCorrelationPaymentIds.add(intent.correlationPaymentId);
    }

    const dbRow =
      dbPaymentByProviderId.get(intent.providerPaymentId) ??
      (intent.correlationPaymentId
        ? dbPaymentById.get(intent.correlationPaymentId)
        : undefined);
    if (!dbRow) {
      if (!options.allowOrphanedSimulatorObjects) {
        failures.push(`orphaned_simulator_intent=${intent.providerPaymentId}`);
      }
      continue;
    }

    if (
      dbRow.provider_payment_id &&
      dbRow.provider_payment_id !== intent.providerPaymentId
    ) {
      failures.push(
        `payment_provider_id_mismatch=${dbRow.id}:${dbRow.provider_payment_id}!=${intent.providerPaymentId}`,
      );
    }
    if (Number(dbRow.expected_amount_minor) !== Number(intent.amountMinor)) {
      failures.push(
        `payment_amount_mismatch=${dbRow.id}:db=${dbRow.expected_amount_minor}:sim=${intent.amountMinor}`,
      );
    }
    if (
      String(dbRow.currency ?? '').toUpperCase() !==
      String(intent.currency ?? '').toUpperCase()
    ) {
      failures.push(
        `payment_currency_mismatch=${dbRow.id}:db=${dbRow.currency}:sim=${intent.currency}`,
      );
    }
    if (
      intent.collectionStatus === 'captured' &&
      dbRow.collection_status !== 'captured' &&
      !dbRow.review_required
    ) {
      const hasFutureReconcile =
        options.allowFutureReconcile === true &&
        dbRow.next_reconcile_at &&
        new Date(dbRow.next_reconcile_at) > new Date(dbRow.db_now ?? Date.now());
      if (!hasFutureReconcile) {
        failures.push(
          `captured_intent_not_captured_in_db=${dbRow.id}:db=${dbRow.collection_status}`,
        );
      }
    }
  }

  for (const dbRow of dbPayments) {
    if (
      dbRow.collection_status === 'captured' &&
      (!dbRow.provider_payment_id ||
        !simIntents.some(
          (i) =>
            i.providerPaymentId === dbRow.provider_payment_id &&
            i.collectionStatus === 'captured',
        ))
    ) {
      failures.push(`db_captured_missing_from_simulator=${dbRow.id}`);
    }
  }

  const dbRefundByProviderId = new Map();
  const dbRefundById = new Map();
  for (const row of dbRefunds) {
    dbRefundById.set(row.id, row);
    if (row.provider_refund_id) {
      dbRefundByProviderId.set(row.provider_refund_id, row);
    }
  }

  const seenRefundPaymentIds = new Set();
  for (const refund of simRefunds) {
    if (refund.correlationPaymentId) {
      if (seenRefundPaymentIds.has(refund.correlationPaymentId)) {
        failures.push(
          `duplicate_simulator_refund_for_payment=${refund.correlationPaymentId}`,
        );
      }
      seenRefundPaymentIds.add(refund.correlationPaymentId);
    }
    const dbRow =
      dbRefundByProviderId.get(refund.providerRefundId) ??
      (refund.correlationRefundId
        ? dbRefundById.get(refund.correlationRefundId)
        : undefined);
    if (!dbRow) {
      if (!options.allowOrphanedSimulatorObjects) {
        failures.push(`orphaned_simulator_refund=${refund.providerRefundId}`);
      }
      continue;
    }
    if (Number(dbRow.amount_minor) !== Number(refund.amountMinor)) {
      failures.push(
        `refund_amount_mismatch=${dbRow.id}:db=${dbRow.amount_minor}:sim=${refund.amountMinor}`,
      );
    }
    if (refund.status === 'succeeded' && dbRow.status !== 'succeeded') {
      failures.push(`refund_status_mismatch=${dbRow.id}:db=${dbRow.status}:sim=succeeded`);
    }
  }

  return {
    passed: failures.length === 0,
    failures,
    summary: {
      dbPaymentsCount: dbPayments.length,
      simIntentsCount: simIntents.length,
      dbRefundsCount: dbRefunds.length,
      simRefundsCount: simRefunds.length,
    },
  };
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
          OR (ir.status = 'held' AND (COALESCE(ev.consumed_events, 0) <> 0 OR COALESCE(ev.released_events, 0) <> 0))) AS duplicate_or_missing_reservation_events,

      (SELECT count(*)::int
       FROM payments p
       JOIN checkouts c ON c.id = p.checkout_id
       LEFT JOIN payment_refunds pr ON pr.payment_id = p.id
       WHERE p.currency <> c.currency
          OR (p.collection_status = 'captured' AND p.captured_amount_minor <> p.expected_amount_minor)
          OR (pr.id IS NOT NULL AND (pr.amount_minor <> p.expected_amount_minor OR pr.currency <> p.currency))
          OR (c.status IN ('cancelled', 'expired') AND p.collection_status = 'captured' AND p.application_status = 'rejected' AND p.review_required = false AND pr.id IS NULL)) AS payment_compensation_or_amount_mismatches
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

  const drainEval = await evaluateBacklogDrainWithPool(pool, options);
  if (options.requireDrained && drainEval.remaining > 0) {
    failures.push(`undrained_backlog=${drainEval.remaining}`);
  }
  failures.push(...drainEval.terminalFailures);

  if (options.simulatorStats) {
    const simFailures = await evaluateSimulatorInvariantsWithPool(
      pool,
      options.simulatorStats,
      options,
    );
    failures.push(...simFailures);
  }

  let financialAudit = null;
  if (options.simulatorState) {
    financialAudit = await evaluateFinancialAuditWithPool(
      pool,
      options.simulatorState,
      options,
    );
    failures.push(...financialAudit.failures);
  }

  const summaryRes = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM checkouts WHERE status = 'confirmed') AS confirmed_checkouts,
      (SELECT count(*)::int FROM checkouts WHERE status = 'pending_payment') AS pending_checkouts,
      (SELECT count(*)::int FROM checkouts WHERE status = 'cancelled') AS cancelled_checkouts,
      (SELECT count(*)::int FROM checkouts WHERE status = 'expired') AS expired_checkouts
  `);

  const backlog = {
    ...drainEval.snapshot,
    confirmed_checkouts: Number(summaryRes.rows[0]?.confirmed_checkouts ?? 0),
    pending_checkouts: Number(summaryRes.rows[0]?.pending_checkouts ?? 0),
    cancelled_checkouts: Number(summaryRes.rows[0]?.cancelled_checkouts ?? 0),
    expired_checkouts: Number(summaryRes.rows[0]?.expired_checkouts ?? 0),
  };

  return {
    passed: failures.length === 0,
    failures,
    checks: counts,
    flashSummary,
    backlog,
    financialAudit,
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
    const maxObserved = {
      totalActive: 0,
      outboxActiveOrOverdue: 0,
      outboxLeaseExpired: 0,
      overdueExpirations: 0,
      paymentOpsPending: 0,
      providerEventsPending: 0,
      paymentsReconcileDue: 0,
      refundsRecoverable: 0,
    };

    while (true) {
      const evaluation = await evaluateBacklogDrainWithPool(pool, options);
      const { remaining, outboxActiveOrOverdue, terminalFailures, snapshot } =
        evaluation;

      maxObserved.totalActive = Math.max(maxObserved.totalActive, remaining);
      maxObserved.outboxActiveOrOverdue = Math.max(
        maxObserved.outboxActiveOrOverdue,
        outboxActiveOrOverdue,
      );
      maxObserved.outboxLeaseExpired = Math.max(
        maxObserved.outboxLeaseExpired,
        snapshot.outbox_lease_expired,
      );
      maxObserved.overdueExpirations = Math.max(
        maxObserved.overdueExpirations,
        snapshot.overdue_expirations,
      );
      maxObserved.paymentOpsPending = Math.max(
        maxObserved.paymentOpsPending,
        snapshot.payment_ops_pending,
      );
      maxObserved.providerEventsPending = Math.max(
        maxObserved.providerEventsPending,
        snapshot.provider_events_pending,
      );
      maxObserved.paymentsReconcileDue = Math.max(
        maxObserved.paymentsReconcileDue,
        snapshot.payments_reconcile_due,
      );
      maxObserved.refundsRecoverable = Math.max(
        maxObserved.refundsRecoverable,
        snapshot.refunds_recoverable,
      );

      if (remaining === 0) {
        if (terminalFailures.length > 0 && !options.ignoreTerminalFailures) {
          return {
            drained: false,
            reason: 'unexpected_terminal_outcomes',
            terminalFailures,
            drainMs: Date.now() - startedMs,
            remaining: 0,
            maxObserved,
            snapshot,
          };
        }
        return {
          drained: true,
          drainMs: Date.now() - startedMs,
          remaining: 0,
          maxObserved,
          snapshot,
        };
      }
      if (Date.now() >= deadline) {
        return {
          drained: false,
          reason: 'drain_timeout',
          terminalFailures,
          drainMs: Date.now() - startedMs,
          remaining,
          maxObserved,
          snapshot,
        };
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  } finally {
    await pool.end();
  }
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const result = await verifyDatabaseInvariants(args);
  console.log(
    JSON.stringify({ event: 'perf_invariants_verified', ...result }, null, 2),
  );
}
