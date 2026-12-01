# Service Level Indicators and Objectives

Initial objectives. Latency targets are hypotheses until validated under a
documented workload in the performance phase. Financial consistency
requirements are hard invariants, not error-budget objectives.

Conventions: `API = job="orderflow/orderflow-api"`,
`WORKER = job="orderflow/orderflow-worker"`. Availability uses a rolling
30-day window; alerts use multi-window burn rates (1 h/5 m fast, 6 h/30 m slow).

| Indicator | Target | Window |
| --- | --- | --- |
| API server-error availability | ≥ 99.5 % | 30 d rolling |
| Checkout creation p95 | ≤ 300 ms | 30 d (alerted at 500 ms / 10 m) |
| Eligible outbox dispatch p95 | ≤ 5 s | 30 d |
| Checkout expiration lateness p95 | ≤ 30 s | 30 d |
| Duplicate logical payments / refunds / inventory consumption | 0 | always |

## 1. API server-error availability

- **Source:** `http_server_request_duration_seconds_count`.
- **Good / valid:** valid = all measured requests; bad = `http_response_status_code=~"5.."`.
- **Included:** every routed and unrouted API request. **Excluded:** health
  probes (not measured), business rejections (4xx are not failures).
- **Insufficient traffic:** compliance is reported only when the window holds
  ≥ 1 000 requests; alerts require ≥ 0.1 req/s over the short window.
- **Missing telemetry:** no data means *unknown*, never compliant; covered by
  the `Worker/API telemetry missing` alert.

```promql
# 30-day availability
1 - (
  sum(increase(http_server_request_duration_seconds_count{job="orderflow/orderflow-api",http_response_status_code=~"5.."}[30d]))
  /
  sum(increase(http_server_request_duration_seconds_count{job="orderflow/orderflow-api"}[30d]))
)

# Error budget remaining (fraction of 0.5 %)
1 - (
  (1 - <availability>) / 0.005
)

# Fast burn (page): 14.4x over 1h and 5m
(
  sum(rate(http_server_request_duration_seconds_count{job="orderflow/orderflow-api",http_response_status_code=~"5.."}[1h]))
  / sum(rate(http_server_request_duration_seconds_count{job="orderflow/orderflow-api"}[1h]))
) > (14.4 * 0.005)
```

Dashboards: `01 System Overview`, `06 SLO & Reliability`. Alert: `API error rate high`.

## 2. Checkout creation latency p95

- **Source:** `http_server_request_duration_seconds_bucket{http_route="/api/v1/checkouts",http_request_method="POST"}`.
- **Included:** successful creations and idempotent replays (`2xx`).
  **Excluded:** rejections (`4xx`), which return before reserving.
- **Insufficient traffic:** evaluated only when ≥ 20 creations occurred in the window.

```promql
histogram_quantile(0.95,
  sum by (le) (rate(http_server_request_duration_seconds_bucket{job="orderflow/orderflow-api",http_route="/api/v1/checkouts",http_request_method="POST",http_response_status_code=~"2.."}[5m]))
)
```

Bucket boundaries include 250/300/400/500 ms so the objective and the alert
threshold fall on bucket edges. Dashboards: `02 HTTP API`, `06`. Alert: `Checkout latency high`.

## 3. Eligible outbox dispatch latency p95

- **Source:** `orderflow_outbox_dispatch_latency_seconds_bucket` (eligible → first successful enqueue).
- **Excluded:** future-scheduled deliveries before `available_at` (recorded as 0 when dispatched early), dispatch retries (counted by `dispatch_failed`).
- **Backstop:** `max(orderflow_outbox_oldest_eligible_age_seconds)` catches work that is never dispatched and therefore never enters the histogram.

```promql
histogram_quantile(0.95, sum by (le) (rate(orderflow_outbox_dispatch_latency_seconds_bucket{job="orderflow/orderflow-worker"}[5m])))
```

Dashboards: `04 Workers & Messaging`, `06`. Alert: `Outbox backlog overdue`.

## 4. Checkout expiration lateness p95

- **Source:** `orderflow_checkout_expiration_lateness_seconds_bucket` (deadline → committed expiration by worker, sweep or cancel).
- **Backstop:** `max(orderflow_checkout_expiration_oldest_overdue_age_seconds)`.

```promql
histogram_quantile(0.95, sum by (le) (rate(orderflow_checkout_expiration_lateness_seconds_bucket[5m])))
```

Dashboards: `04`, `05`, `06`. Alert: `Checkout expiration overdue`.

## 5. Financial invariants (hard)

Duplicate logical payments, refunds and inventory consumption are prevented by
validated PostgreSQL unique constraints (`payment_checkout_unique`,
`payment_refund_payment_unique`, `reservation_event_reservation_type`).
Telemetry does not count business rows (it is not exactly-once and not a
ledger); it verifies that each guard exists and is validated:

```promql
max by (orderflow_invariant) (orderflow_invariant_unguarded) > 0
```

Authoritative audit (PostgreSQL; expect zero rows):

```sql
SELECT checkout_id FROM payments GROUP BY checkout_id HAVING count(*) > 1;
SELECT payment_id FROM payment_refunds GROUP BY payment_id HAVING count(*) > 1;
SELECT reservation_id FROM inventory_reservation_events
 WHERE event_type = 'consumed' GROUP BY reservation_id HAVING count(*) > 1;
```

Any verified violation pages immediately (`Financial invariant violation`)
and is never budgeted.

## Aggregating replicated observations

Backlog gauges are global observations repeated by every worker. Always
aggregate them with `max` (or `max by (...)`), never `sum`. Counters and
histograms are per instance and are summed normally.
