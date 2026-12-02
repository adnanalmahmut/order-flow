import assert from 'node:assert/strict';
import test from 'node:test';
import { serviceFromContainerName } from '../scripts/diagnostics.mjs';
import { evaluateInvariantsWithPool } from '../scripts/verify-invariants.mjs';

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
  },
  flashRow = null,
} = {}) {
  return {
    async query(sql) {
      if (sql.includes('negative_or_over_reserved')) {
        return { rows: [checksRow] };
      }
      if (sql.includes('FROM inventory_items ii')) {
        return { rows: flashRow ? [flashRow] : [] };
      }
      return {
        rows: [
          {
            outbox_inflight: 0,
            outbox_dead_lettered: 0,
            payment_ops_pending: 0,
            payment_ops_review: 0,
            provider_events_pending: 0,
            provider_events_review: 0,
            refunds_unresolved: 0,
            overdue_expirations: 0,
            confirmed_checkouts: 10,
            pending_checkouts: 0,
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
