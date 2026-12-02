import assert from 'node:assert/strict';
import test from 'node:test';
import { serviceFromContainerName } from '../scripts/diagnostics.mjs';
import {
  evaluateBacklogDrainWithPool,
  evaluateFinancialAuditWithPool,
  evaluateInvariantsWithPool,
  evaluateSimulatorInvariantsWithPool,
  evaluateTerminalOutcomes,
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
          provider_payment_id: 'pi_sim_1',
          provider_refund_id: 're_sim_1',
          amount_minor: 2500,
          currency: 'USD',
          status: 'succeeded',
        },
      ],
    }),
    {
      intents: [
        {
          providerPaymentId: 'pi_sim_1',
          correlationPaymentId: 'p1',
          correlationCheckoutId: 'c1',
          amountMinor: 2500,
          currency: 'usd',
          collectionStatus: 'captured',
        },
      ],
      refunds: [
        {
          providerRefundId: 're_sim_1',
          providerPaymentId: 'pi_sim_1',
          correlationPaymentId: 'p1',
          correlationRefundId: 'r1',
          amountMinor: 2500,
          currency: 'usd',
          status: 'succeeded',
        },
      ],
    },
  );
  assert.equal(aligned.passed, true);
  assert.deepEqual(aligned.failures, []);

  const drifted = await evaluateFinancialAuditWithPool(
    auditPool({
      dbPayments: [
        {
          id: 'p1',
          checkout_id: 'c1',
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
      intents: [
        {
          providerPaymentId: 'pi_sim_1',
          correlationPaymentId: 'p1',
          amountMinor: 2500,
          currency: 'usd',
          collectionStatus: 'captured',
        },
        {
          providerPaymentId: 'pi_sim_dup',
          correlationPaymentId: 'p1',
          amountMinor: 2500,
          currency: 'usd',
          collectionStatus: 'awaiting_payment',
        },
      ],
      refunds: [
        {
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
  assert.ok(drifted.failures.some((f) => f.includes('duplicate_simulator_intent_for_payment=p1')));
  assert.ok(drifted.failures.some((f) => f.includes('orphaned_simulator_refund=re_sim_orphan')));
});
