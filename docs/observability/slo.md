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

The expressions distinguish four cases:

| Case | Result |
| --- | --- |
| Healthy traffic, no 5xx series exists | error ratio 0, availability 1 (the 5xx term falls back to 0 only when request series exist) |
| Traffic with server errors | ratio > 0 |
| Insufficient traffic | no result (guard: ≥ 1 000 requests per SLO window; ≥ 0.1 req/s for alerts) |
| Missing telemetry | no result — never reported as available; `API telemetry missing` pages |

```promql
# Error ratio over window W (W = 5m for alerts; MIN = 0.1 req/s)
(
  (sum(rate(http_server_request_duration_seconds_count{job="orderflow/orderflow-api",http_response_status_code=~"5.."}[W]))
    or (sum(rate(http_server_request_duration_seconds_count{job="orderflow/orderflow-api"}[W])) * 0))
  / sum(rate(http_server_request_duration_seconds_count{job="orderflow/orderflow-api"}[W]))
) and on() (sum(rate(http_server_request_duration_seconds_count{job="orderflow/orderflow-api"}[W])) > MIN)

# 30-day availability (same shape with increase(), guard >= 1000 requests)
(1 - (<5xx increase or total*0> / <total increase>)) and on() (<total increase> >= 1000)

# Error budget remaining (fraction of the 0.5 % budget; negative = overspent)
1 - ((1 - <availability 30d>) / 0.005)

# Burn rate over W
<error ratio W with traffic guard> / 0.005
```

Alerts: `API error rate high` (5 m ratio > 1 % with ≥ 0.1 req/s, for 5 m) and
`API error budget fast burn` (1 h and 5 m burn > 14.4, for 2 m). The generated
expressions are in `infra/observability/grafana/`; their numeric behaviour for
every case above is verified with `promtool` in
`alert-rules-promql.integration.spec.ts`.

Dashboards: `01 System Overview`, `06 SLO & Reliability`.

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
