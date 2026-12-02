# Runbook: Payment reconciliation, circuit breaker and financial invariants

**Alerts:** `Payment reconciliation overdue` (overdue gateway operations for 5 m), `Gateway circuit open` (2 m), `Financial invariant violation` (any).

## Identify

- Dashboard `05 — Commerce & Payments`: gateway calls by outcome, gateway latency, circuit breaker, reconciliation outcomes, review required.
- Dashboard `04`: payment operations pending / overdue.
- `pnpm worker:status` → `duePaymentWork`.

## Inspect

```promql
max(orderflow_payment_operations_overdue)
max(orderflow_payment_operations_pending)
sum by (orderflow_gateway_outcome) (rate(orderflow_gateway_calls_total[5m]))
max by (orderflow_circuit_state) (orderflow_gateway_circuit_state)
sum by (orderflow_outcome) (rate(orderflow_payment_reconciliations_total[5m]))
max by (orderflow_invariant) (orderflow_invariant_unguarded)
max by (orderflow_payment_event_state) (orderflow_payment_provider_events)
max(orderflow_payment_provider_events_exhausted)
```

Provider events whose attempt budget is exhausted (for example after a worker
crash on the final attempt) are escalated to `review_required` with
`last_error_code = PROVIDER_EVENT_ATTEMPTS_EXHAUSTED` on their next claim. The
receipt, attempt count and verified evidence are kept; no money moves.
Resolve them through operator review.

- Tempo: `{ name = "payment.gateway.execute" }` — `orderflow.gateway.outcome` (`timeout`, `failure`), `payment.gateway.circuit_rejected` events; `payment.operation.execute` and `payment.reconcile` for the worker side.
- Correlate a payment by attribute: `{ span.orderflow.payment.id = "<uuid>" }`.

Recovery deadline: an operation is overdue once it has been due for longer than two scheduler intervals (`PAYMENTS_RECONCILIATION_INTERVAL_MS`); the alert fires after a further 5 minutes. Operations in retry backoff are pending, not overdue.

## Likely causes

| Signal | Cause |
| --- | --- |
| Timeouts/failures, circuit open | provider degradation; calls are deferred without consuming attempt budgets |
| Overdue with no gateway calls | workers down or payment scheduler loop failing |
| `review_required` rising | replay window exhausted or mismatching provider data — operator review needed |
| `orderflow_invariant_unguarded` = 1 | a unique constraint was dropped or left invalid (migration error) |

## Recover safely

- Provider outage: wait; the breaker probes automatically (`closed -> open -> half_open -> closed`). Local `PROVIDER_CIRCUIT_OPEN` deferrals reschedule due timestamps without consuming `payment_gateway_operations.attemptCount` or `payment_provider_events.attemptCount` retry budgets. Do not reset the breaker or force manual retries.
- Ambiguous provider responses (`timeout_after` / socket drops after provider execution): let the worker reconcile via the stable `orderflow:<op>:<paymentId>` idempotency key within the configured replay window (`PAYMENTS_IDEMPOTENCY_REPLAY_WINDOW_MS`). Expired replay windows escalate cleanly to `review_required` rather than risking duplicate charges or refunds.
- Stuck payment: trigger the existing audited reconciliation endpoint `POST /api/v1/admin/payments/:paymentId/reconcile` (admin RBAC) — it schedules a verified provider read; it never mutates money directly.
- Invariant guard missing: stop deployments, restore the constraint via migration, then run the audit queries in [slo.md](../slo.md#5-financial-invariants-hard). Alerts never trigger automatic refunds or retries.

## Verify

- `orderflow_payment_operations_overdue` = 0, circuit `closed`, reconciliation outcomes `progressed`/`unchanged` without `failed`.
- `orderflow_invariant_unguarded` = 0 for all invariants and audit queries return no rows.
