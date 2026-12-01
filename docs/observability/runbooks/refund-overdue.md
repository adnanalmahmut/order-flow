# Runbook: Refund overdue

**Alert:** `Refund overdue` — a compensating refund `requested`, `processing` or `failed` (unresolved) for more than 15 minutes (compensation deadline), sustained 5 minutes.

## Identify

- Dashboard `05 — Commerce & Payments`: pending refunds / oldest age, refund transitions, gateway outcomes, circuit breaker.

## Inspect

```promql
max(orderflow_refund_oldest_unresolved_age_seconds)
max by (orderflow_refund_state) (orderflow_refunds)
sum by (orderflow_transition) (rate(orderflow_refund_transitions_total[15m]))
sum by (orderflow_gateway_outcome) (rate(orderflow_gateway_calls_total[5m]))
```

- Tempo: `{ name = "refund.request" }` (why compensation started: `orderflow.refund.reason` = `checkout_expired` / `checkout_cancelled`), `refund.execute`, `refund.reconcile`, and `payment.gateway.execute` children.
- Refunds are created only for verified late captures on expired/cancelled checkouts; exactly one refund per payment is enforced by `payment_refund_payment_unique`.

## Likely causes

| Signal | Cause |
| --- | --- |
| Gateway timeouts/circuit open | provider degradation; refund retries are deferred |
| Refund `processing` at provider | provider-side delay; reconciliation polls it |
| No `refund.execute` spans | workers or payment scheduler down |
| Payment `review_required` | refund replay window exhausted; operator review |

## Recover safely

- Restore workers/provider connectivity; the scheduler re-enqueues `create_compensating_refund` operations and refund reconciliation.
- Use `POST /api/v1/admin/payments/:paymentId/reconcile` for a specific payment.
- Never create refunds manually in the provider dashboard while a local refund is pending: the next reconciliation would see an unexpected external refund and flag the payment for review.

## Verify

- `orderflow_refund_oldest_unresolved_age_seconds` under 900 s; `refund_transitions{succeeded}` increased.
