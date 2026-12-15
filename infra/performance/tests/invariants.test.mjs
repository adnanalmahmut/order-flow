import assert from 'node:assert/strict';
import test from 'node:test';
import { serviceFromContainerName } from '../scripts/diagnostics.mjs';
import {
  collectExpirationDiagnosticsWithPool,
  evaluateBacklogDrainWithPool,
  evaluateFinancialAuditWithPool,
  evaluateInvariantsWithPool,
  evaluateSimulatorInvariantsWithPool,
  evaluateTerminalOutcomes,
  formatBacklogDrainFailure,
} from '../scripts/verify-invariants.mjs';

function makeDrainRow(overrides = {}) {
  return {
    outbox_due: 0,
    outbox_backoff: 0,
    outbox_dispatching: 0,
    outbox_dispatched_due: 0,
    outbox_processing: 0,
    outbox_lease_expired: 0,
    outbox_scheduled: 0,
    outbox_dead_lettered: 0,
    overdue_expirations: 0,
    pending_checkouts_future: 0,
    payment_ops_pending: 0,
    payment_ops_review: 0,
    payment_ops_failed_terminal: 0,
    provider_events_pending: 0,
    provider_events_exhausted: 0,
    provider_events_review: 0,
    payments_reconcile_due: 0,
    payments_awaiting_future: 0,
    payments_review_required: 0,
    refunds_recoverable: 0,
    refunds_review_blocked: 0,
    refunds_unresolved_failed: 0,
    ...overrides,
  };
}

function makeMockPool({
  checksRow = {
    negative_or_over_reserved: 0,
    reserved_ledger_mismatches: 0,
    missing_or_mismatched_reservations: 0,
    duplicate_checkout_idempotency: 0,
    duplicate_payments_per_checkout: 0,
    duplicate_refunds_per_payment: 0,
    confirmed_without_applied_payment: 0,
    duplicate_or_missing_reservation_events: 0,
    payment_compensation_or_amount_mismatches: 0,
  },
  flashRow = null,
  drainRow = makeDrainRow(),
  simRow = {
    db_provider_intents: 0,
    captured_without_provider_id: 0,
    db_provider_refunds: 0,
    succeeded_refund_without_provider_id: 0,
  },
} = {}) {
  return {
    async query(sql) {
      if (sql.includes('negative_or_over_reserved')) {
        return { rows: [checksRow] };
      }
      if (sql.includes('FROM inventory_items ii')) {
        return { rows: flashRow ? [flashRow] : [] };
      }
      if (sql.includes('outbox_dispatching')) {
        return { rows: [drainRow] };
      }
      if (sql.includes('db_provider_intents')) {
        return { rows: [simRow] };
      }
      return {
        rows: [
          {
            confirmed_checkouts: 10,
            pending_checkouts: 0,
            cancelled_checkouts: 0,
            expired_checkouts: 0,
          },
        ],
      };
    },
  };
}

test('evaluateInvariantsWithPool passes when all invariant counts are zero', async () => {
  const result = await evaluateInvariantsWithPool(makeMockPool());
  assert.equal(result.passed, true);
  assert.deepEqual(result.failures, []);
});

test('evaluateInvariantsWithPool detects overselling, duplicates, and flash-sale mismatches', async () => {
  const result = await evaluateInvariantsWithPool(
    makeMockPool({
      checksRow: {
        negative_or_over_reserved: 1,
        reserved_ledger_mismatches: 0,
        missing_or_mismatched_reservations: 2,
        duplicate_checkout_idempotency: 0,
        duplicate_payments_per_checkout: 1,
        duplicate_refunds_per_payment: 0,
        confirmed_without_applied_payment: 0,
        duplicate_or_missing_reservation_events: 0,
      },
      flashRow: {
        on_hand: 0,
        reserved: 5,
        version: 10,
        held_reservations: 5,
        consumed_reservations: 95,
        released_reservations: 0,
        active_or_confirmed_checkouts: 100,
      },
    }),
    {
      flashProductId: 'flash-1',
      expectedFlashOnHand: 0,
      expectedFlashReserved: 0,
      expectedFlashConsumed: 100,
    },
  );

  assert.equal(result.passed, false);
  assert.ok(result.failures.includes('negative_or_over_reserved=1'));
  assert.ok(result.failures.includes('missing_or_mismatched_reservations=2'));
  assert.ok(result.failures.includes('duplicate_payments_per_checkout=1'));
  assert.ok(result.failures.some((f) => f.startsWith('flash_reserved=5')));
  assert.ok(result.failures.some((f) => f.startsWith('flash_consumed=95')));
});

test('serviceFromContainerName normalizes numbered and ephemeral compose run names', () => {
  assert.equal(serviceFromContainerName('orderflow-performance-perf-api-1'), 'perf-api');
  assert.equal(
    serviceFromContainerName('orderflow-performance-perf-k6-run-39b31b8d3ef0'),
    'perf-k6',
  );
});

test('evaluateBacklogDrainWithPool detects dispatching, expired leases, overdue expirations, payment reconcile, and failed refunds while ignoring scheduled future work', async () => {
  const futureOnly = await evaluateBacklogDrainWithPool(
    makeMockPool({
      drainRow: makeDrainRow({
        outbox_scheduled: 4,
        pending_checkouts_future: 4,
        payments_awaiting_future: 2,
      }),
    }),
  );
  assert.equal(futureOnly.remaining, 0);
  assert.deepEqual(futureOnly.terminalFailures, []);

  for (const field of [
    'outbox_due',
    'outbox_backoff',
    'outbox_dispatching',
    'outbox_dispatched_due',
    'outbox_processing',
    'outbox_lease_expired',
    'overdue_expirations',
    'payment_ops_pending',
    'provider_events_pending',
    'payments_reconcile_due',
    'refunds_recoverable',
  ]) {
    const res = await evaluateBacklogDrainWithPool(
      makeMockPool({ drainRow: makeDrainRow({ [field]: 1 }) }),
    );
    assert.equal(res.remaining, 1, `Expected remaining=1 when ${field}=1`);
  }

  let capturedSql = '';
  await evaluateBacklogDrainWithPool({
    async query(sql) {
      capturedSql = String(sql);
      return { rows: [makeDrainRow()] };
    },
  });
  assert.match(capturedSql, /interval '5 seconds'/);
  assert.match(capturedSql, /p\.reconcile_claim_until <= t\.now/);
});

test('evaluateTerminalOutcomes rejects unexpected dead letters/reviews and permits explicit expected escalation', async () => {
  const unexpected = evaluateTerminalOutcomes(
    makeDrainRow({
      outbox_dead_lettered: 1,
      payments_review_required: 1,
      refunds_unresolved_failed: 1,
      provider_events_exhausted: 1,
    }),
  );
  assert.equal(unexpected.length, 4);

  const expectedReview = evaluateTerminalOutcomes(
    makeDrainRow({
      payments_review_required: 1,
      payment_ops_review: 1,
    }),
    {
      paymentsReviewRequired: { exact: 1 },
      paymentOpsReview: { exact: 1 },
    },
  );
  assert.deepEqual(expectedReview, []);

  const missingExpected = evaluateTerminalOutcomes(
    makeDrainRow({ payments_review_required: 0 }),
    { paymentsReviewRequired: { min: 1, max: 1 } },
  );
  assert.equal(missingExpected.length, 1);
});

test('evaluateInvariantsWithPool fails when undrained work or unexpected terminal states or simulator mismatches exist', async () => {
  const res = await evaluateInvariantsWithPool(
    makeMockPool({
      drainRow: makeDrainRow({
        outbox_dispatching: 2,
        outbox_dead_lettered: 1,
      }),
      simRow: {
        db_provider_intents: 5,
        captured_without_provider_id: 0,
        db_provider_refunds: 1,
        succeeded_refund_without_provider_id: 0,
      },
    }),
    {
      requireDrained: true,
      simulatorStats: { intentsCount: 4, refundsCount: 2 },
    },
  );
  assert.equal(res.passed, false);
  assert.ok(res.failures.includes('undrained_backlog=2'));
  assert.ok(res.failures.some((f) => f.startsWith('outbox_dead_lettered=1')));
  assert.ok(res.failures.some((f) => f.startsWith('simulator_refund_count_mismatch=2')));
  assert.ok(res.failures.some((f) => f.startsWith('simulator_intent_count_underflow=4')));

  const simOk = await evaluateSimulatorInvariantsWithPool(
    makeMockPool({
      simRow: {
        db_provider_intents: 5,
        captured_without_provider_id: 0,
        db_provider_refunds: 2,
        succeeded_refund_without_provider_id: 0,
      },
    }),
    { intentsCount: 5, refundsCount: 2 },
  );
  assert.deepEqual(simOk, []);
});

test('evaluateFinancialAuditWithPool verifies 1-to-1 PostgreSQL and simulator parity and detects drift', async () => {
  const auditPool = ({ dbPayments, dbRefunds }) => ({
    async query(sql) {
      if (sql.includes('FROM payments')) return { rows: dbPayments };
      if (sql.includes('FROM payment_refunds')) return { rows: dbRefunds };
      return { rows: [] };
    },
  });

  const aligned = await evaluateFinancialAuditWithPool(
    auditPool({
      dbPayments: [
        {
          id: 'p1',
          checkout_id: 'c1',
          provider_scope: 'sim_perf',
          provider_payment_id: 'pi_sim_1',
          expected_amount_minor: 2500,
          captured_amount_minor: 2500,
          currency: 'USD',
          collection_status: 'captured',
          application_status: 'applied',
          review_required: false,
        },
      ],
      dbRefunds: [
        {
          id: 'r1',
          payment_id: 'p1',
          provider_scope: 'sim_perf',
          provider_refund_id: 're_sim_1',
          amount_minor: 2500,
          currency: 'USD',
          status: 'succeeded',
        },
      ],
    }),
    {
      scope: 'sim_perf',
      intents: [
        {
          providerScope: 'sim_perf',
          providerPaymentId: 'pi_sim_1',
          correlationPaymentId: 'p1',
          correlationCheckoutId: 'c1',
          amountMinor: 2500,
          capturedAmountMinor: 2500,
          currency: 'usd',
          collectionStatus: 'captured',
        },
      ],
      refunds: [
        {
          providerScope: 'sim_perf',
          providerRefundId: 're_sim_1',
          providerPaymentId: 'pi_sim_1',
          correlationPaymentId: 'p1',
          correlationRefundId: 'r1',
          correlationCheckoutId: 'c1',
          amountMinor: 2500,
          currency: 'usd',
          status: 'succeeded',
        },
      ],
    },
  );
  assert.equal(aligned.passed, true);
  assert.equal(aligned.financialRecoveryStatus, 'fully_recovered');
  assert.equal(aligned.pendingReconciliationCount, 0);
  assert.deepEqual(aligned.failures, []);

  const drifted = await evaluateFinancialAuditWithPool(
    auditPool({
      dbPayments: [
        {
          id: 'p1',
          checkout_id: 'c1',
          provider_scope: 'sim_perf',
          provider_payment_id: 'pi_sim_1',
          expected_amount_minor: 2500,
          captured_amount_minor: 2500,
          currency: 'USD',
          collection_status: 'captured',
          application_status: 'applied',
          review_required: false,
        },
      ],
      dbRefunds: [],
    }),
    {
      scope: 'sim_perf',
      intents: [
        {
          providerScope: 'sim_perf',
          providerPaymentId: 'pi_sim_1',
          correlationPaymentId: 'p1',
          correlationCheckoutId: 'c1',
          amountMinor: 2500,
          capturedAmountMinor: 2500,
          currency: 'usd',
          collectionStatus: 'captured',
        },
        {
          providerScope: 'sim_perf',
          providerPaymentId: 'pi_sim_dup',
          correlationPaymentId: 'p1',
          correlationCheckoutId: 'c1',
          amountMinor: 2500,
          currency: 'usd',
          collectionStatus: 'awaiting_payment',
        },
      ],
      refunds: [
        {
          providerScope: 'sim_perf',
          providerRefundId: 're_sim_orphan',
          providerPaymentId: 'pi_sim_1',
          correlationPaymentId: 'p1',
          correlationRefundId: 'r_missing',
          amountMinor: 2500,
          currency: 'usd',
          status: 'succeeded',
        },
      ],
    },
  );
  assert.equal(drifted.passed, false);
  assert.equal(drifted.financialRecoveryStatus, 'failed');
  assert.ok(drifted.failures.some((f) => f.includes('duplicate_simulator_intent_for_payment=p1')));
  assert.ok(drifted.failures.some((f) => f.includes('orphaned_simulator_refund=re_sim_orphan')));
});

test('evaluateFinancialAuditWithPool detects equal-count identity, scope, currency, amount, terminal state, and refund parent mismatches', async () => {
  const auditPool = ({ dbPayments, dbRefunds }) => ({
    async query(sql) {
      if (sql.includes('FROM payments')) return { rows: dbPayments };
      if (sql.includes('FROM payment_refunds')) return { rows: dbRefunds };
      return { rows: [] };
    },
  });

  // Equal counts: 1 DB payment vs 1 sim intent, 1 DB refund vs 1 sim refund, all corrupted fields.
  const mismatchAudit = await evaluateFinancialAuditWithPool(
    auditPool({
      dbPayments: [
        {
          id: 'p1',
          checkout_id: 'c1',
          provider_scope: 'sim_perf',
          provider_payment_id: 'pi_sim_1',
          expected_amount_minor: 2500,
          captured_amount_minor: 2400,
          currency: 'USD',
          collection_status: 'captured',
          application_status: 'applied',
          review_required: false,
        },
      ],
      dbRefunds: [
        {
          id: 'r1',
          payment_id: 'p1',
          provider_scope: 'sim_perf',
          provider_refund_id: 're_sim_1',
          amount_minor: 2500,
          currency: 'USD',
          status: 'succeeded',
        },
      ],
    }),
    {
      scope: 'sim_perf',
      intents: [
        {
          providerScope: 'sim_wrong_scope',
          providerPaymentId: 'pi_sim_1',
          correlationPaymentId: 'p_other',
          correlationCheckoutId: 'c_other',
          amountMinor: 2500,
          capturedAmountMinor: 2500,
          currency: 'eur',
          collectionStatus: 'cancelled',
        },
      ],
      refunds: [
        {
          providerScope: 'sim_wrong_scope',
          providerRefundId: 're_sim_1',
          providerPaymentId: 'pi_sim_wrong_parent',
          correlationPaymentId: 'p1',
          correlationRefundId: 'r_other',
          correlationCheckoutId: 'c_wrong',
          amountMinor: 2400,
          currency: 'eur',
          status: 'failed',
        },
      ],
    },
  );
  assert.equal(mismatchAudit.passed, false);
  for (const needle of [
    'payment_correlation_id_mismatch=',
    'payment_checkout_id_mismatch=',
    'payment_provider_scope_mismatch=',
    'payment_currency_mismatch=',
    'cancelled_simulator_vs_captured_db=',
    'db_captured_mismatch_in_simulator=',
    'refund_correlation_id_mismatch=',
    'refund_parent_provider_payment_mismatch=',
    'refund_checkout_id_mismatch=',
    'refund_provider_scope_mismatch=',
    'refund_currency_mismatch=',
    'refund_amount_mismatch=',
    'db_succeeded_refund_mismatch_in_simulator=',
  ]) {
    assert.ok(
      mismatchAudit.failures.some((f) => f.includes(needle)),
      `Expected failure including "${needle}", got: ${mismatchAudit.failures.join(', ')}`,
    );
  }

  // Equal count: missing locally referenced simulator objects & cancelled DB mismatch
  const missingLocal = await evaluateFinancialAuditWithPool(
    auditPool({
      dbPayments: [
        {
          id: 'p2',
          checkout_id: 'c2',
          provider_scope: 'sim_perf',
          provider_payment_id: 'pi_sim_missing',
          expected_amount_minor: 1500,
          captured_amount_minor: null,
          currency: 'USD',
          collection_status: 'cancelled',
          application_status: 'pending',
          review_required: false,
        },
      ],
      dbRefunds: [
        {
          id: 'r2',
          payment_id: 'p2',
          provider_scope: 'sim_perf',
          provider_refund_id: 're_sim_missing',
          amount_minor: 1500,
          currency: 'USD',
          status: 'succeeded',
        },
      ],
    }),
    { scope: 'sim_perf', intents: [], refunds: [] },
  );
  assert.equal(missingLocal.passed, false);
  assert.ok(missingLocal.failures.some((f) => f.includes('missing_simulator_intent_for_db_payment=p2')));
  assert.ok(missingLocal.failures.some((f) => f.includes('missing_simulator_refund_for_db_refund=r2')));

  // Future-scheduled reconciliation vs strict final checkpoint, and review_required preservation
  const nowMs = Date.now();
  const futureAudit = await evaluateFinancialAuditWithPool(
    auditPool({
      dbPayments: [
        {
          id: 'p_future',
          checkout_id: 'c_future',
          provider_scope: 'sim_perf',
          provider_payment_id: 'pi_sim_future',
          expected_amount_minor: 3000,
          captured_amount_minor: null,
          currency: 'USD',
          collection_status: 'awaiting_payment',
          application_status: 'pending',
          review_required: false,
          next_reconcile_at: new Date(nowMs + 10_000).toISOString(),
          db_now: new Date(nowMs).toISOString(),
        },
        {
          id: 'p_review',
          checkout_id: 'c_review',
          provider_scope: 'sim_perf',
          provider_payment_id: 'pi_sim_review',
          expected_amount_minor: 2000,
          captured_amount_minor: null,
          currency: 'USD',
          collection_status: 'awaiting_payment',
          application_status: 'pending',
          review_required: true,
        },
      ],
      dbRefunds: [],
    }),
    {
      scope: 'sim_perf',
      intents: [
        {
          providerScope: 'sim_perf',
          providerPaymentId: 'pi_sim_future',
          correlationPaymentId: 'p_future',
          correlationCheckoutId: 'c_future',
          amountMinor: 3000,
          capturedAmountMinor: 3000,
          currency: 'usd',
          collectionStatus: 'captured',
        },
        {
          providerScope: 'sim_perf',
          providerPaymentId: 'pi_sim_review',
          correlationPaymentId: 'p_review',
          correlationCheckoutId: 'c_review',
          amountMinor: 2000,
          capturedAmountMinor: 2000,
          currency: 'usd',
          collectionStatus: 'captured',
        },
      ],
      refunds: [],
    },
    { allowFutureReconcile: true },
  );
  assert.equal(futureAudit.passed, true);
  assert.equal(futureAudit.financialRecoveryStatus, 'pending_reconciliation');
  assert.equal(futureAudit.pendingReconciliationCount, 1);
  assert.equal(futureAudit.reviewRequiredCount, 1);

  // Strict final checkpoint rejects future-scheduled pending reconciliation.
  const strictReject = await evaluateFinancialAuditWithPool(
    auditPool({
      dbPayments: [
        {
          id: 'p_future',
          checkout_id: 'c_future',
          provider_scope: 'sim_perf',
          provider_payment_id: 'pi_sim_future',
          expected_amount_minor: 3000,
          captured_amount_minor: null,
          currency: 'USD',
          collection_status: 'awaiting_payment',
          application_status: 'pending',
          review_required: false,
          next_reconcile_at: new Date(nowMs + 10_000).toISOString(),
          db_now: new Date(nowMs).toISOString(),
        },
      ],
      dbRefunds: [],
    }),
    {
      scope: 'sim_perf',
      intents: [
        {
          providerScope: 'sim_perf',
          providerPaymentId: 'pi_sim_future',
          correlationPaymentId: 'p_future',
          correlationCheckoutId: 'c_future',
          amountMinor: 3000,
          capturedAmountMinor: 3000,
          currency: 'usd',
          collectionStatus: 'captured',
        },
      ],
      refunds: [],
    },
    { allowFutureReconcile: false },
  );
  assert.equal(strictReject.passed, false);
  assert.ok(strictReject.failures.some((f) => f.includes('captured_intent_not_captured_in_db=p_future')));
});

test('formatBacklogDrainFailure distinguishes drain timeout from unexpected terminal outcomes', () => {
  const terminalDrain = {
    drained: false,
    reason: 'unexpected_terminal_outcomes',
    drainMs: 1200,
    remaining: 0,
    terminalFailures: ['outbox_dead_lettered=5 (expected 0..0)'],
    snapshot: { outbox_dead_lettered: 5 },
  };
  const msgTerminal = formatBacklogDrainFailure(terminalDrain, 60_000);
  assert.match(msgTerminal, /reached zero active work/);
  assert.match(msgTerminal, /deadLettered=5/);
  assert.match(msgTerminal, /outbox_dead_lettered=5/);

  const timeoutDrain = {
    drained: false,
    reason: 'drain_timeout',
    drainMs: 60_050,
    remaining: 9,
    outboxActiveOrOverdue: 9,
    snapshot: { outbox_dead_lettered: 0 },
  };
  const msgTimeout = formatBacklogDrainFailure(timeoutDrain, 60_000);
  assert.match(msgTimeout, /did not drain within 60000ms/);
  assert.match(msgTimeout, /remaining=9/);
});

test('collectExpirationDiagnosticsWithPool reports active, dead-lettered, consumer, checkout, reservation, and inventory data', async () => {
  const pool = {
    async query(sql) {
      if (sql.includes('GROUP BY consumer, state')) {
        return {
          rows: [
            {
              consumer: 'checkout.expiration',
              state: 'processing',
              count: 2,
              max_process_attempts: 3,
              max_dispatch_attempts: 4,
            },
          ],
        };
      }
      if (sql.includes("WHERE d.state IN ('pending', 'dispatching', 'dispatched', 'processing')")) {
        return {
          rows: [
            {
              delivery_id: 'del-active-1',
              event_id: 'evt-1',
              event_type: 'checkout.created.v1',
              aggregate_id: 'chk-1',
              consumer: 'checkout.expiration',
              state: 'processing',
              process_attempts: 3,
              dispatch_attempts: 4,
              generation: 6,
              last_error_code: 'ConflictException',
            },
          ],
        };
      }
      if (sql.includes("WHERE d.state = 'dead_lettered'")) {
        return {
          rows: [
            {
              delivery_id: 'del-dlq-1',
              event_id: 'evt-2',
              event_type: 'checkout.created.v1',
              aggregate_id: 'chk-2',
              consumer: 'checkout.expiration',
              process_attempts: 5,
              dispatch_attempts: 5,
              generation: 10,
              last_error_code: 'ConflictException',
              dead_lettered_at: '2026-12-15T00:00:00.000Z',
            },
          ],
        };
      }
      if (sql.includes('GROUP BY consumer')) {
        return {
          rows: [
            {
              consumer: 'checkout.expiration',
              total: 60,
              completed: 57,
              dead_lettered: 1,
              active: 2,
              total_process_attempts: 14,
              max_process_attempts: 5,
              max_dispatch_attempts: 5,
              error_codes: ['ConflictException'],
            },
          ],
        };
      }
      if (sql.includes('expired_checkouts') && sql.includes('pending_checkouts')) {
        return {
          rows: [
            {
              expired_checkouts: 59,
              pending_checkouts: 1,
              confirmed_checkouts: 0,
              cancelled_checkouts: 0,
            },
          ],
        };
      }
      if (sql.includes('released_reservations')) {
        return {
          rows: [
            {
              released_reservations: 59,
              held_reservations: 1,
              consumed_reservations: 0,
            },
          ],
        };
      }
      if (sql.includes('negative_or_over_reserved')) {
        return {
          rows: [
            {
              negative_or_over_reserved: 0,
              reserved_ledger_mismatches: 0,
              missing_or_mismatched_reservations: 0,
              duplicate_checkout_idempotency: 0,
              duplicate_payments_per_checkout: 0,
              duplicate_refunds_per_payment: 0,
              confirmed_without_applied_payment: 0,
              duplicate_or_missing_reservation_events: 0,
              payment_compensation_or_amount_mismatches: 0,
            },
          ],
        };
      }
      if (sql.includes('outbox_dispatching')) {
        return { rows: [makeDrainRow({ outbox_processing: 2, outbox_dead_lettered: 1 })] };
      }
      return {
        rows: [
          {
            confirmed_checkouts: 0,
            pending_checkouts: 1,
            cancelled_checkouts: 0,
            expired_checkouts: 59,
          },
        ],
      };
    },
  };

  const diag = await collectExpirationDiagnosticsWithPool(pool, { windowMinutes: 10 });
  assert.equal(diag.remainingActiveDeliveries.count, 2);
  assert.equal(diag.deadLetteredDeliveries.count, 1);
  assert.equal(diag.deadLetteredDeliveries.items[0].last_error_code, 'ConflictException');
  assert.equal(diag.consumerSummary[0].consumer, 'checkout.expiration');
  assert.equal(diag.consumerSummary[0].maxProcessAttempts, 5);
  assert.deepEqual(diag.consumerSummary[0].errorCodes, ['ConflictException']);
  assert.equal(diag.expiredCheckoutCount, 59);
  assert.equal(diag.releasedReservationCount, 59);
  assert.equal(diag.inventoryConsistency.checks.negative_or_over_reserved, 0);
  assert.equal(diag.inventoryConsistency.checks.reserved_ledger_mismatches, 0);
  assert.equal(diag.inventoryConsistency.passed, false);
  assert.ok(diag.inventoryConsistency.failures.some((f) => f.includes('outbox_dead_lettered=1')));
});
