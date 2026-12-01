# ADR 0014: Payment Domain, Monetary Bounds, and Provider-Neutral Boundary

## Context

OrderFlow needs a persistent financial domain attached to multi-store `checkouts` that tracks provider execution and webhook observations independently of order confirmation, supports USD card payments with automatic capture, recovers safely from network uncertainty, and isolates external gateway SDKs from business modules.

## Decision

1. **Three-Dimensional Payment State Model:** `payments` separates collection progress (`provisioning -> awaiting_payment | requires_action | processing -> captured | cancelled`), checkout application (`pending -> applied | rejected`), and full compensating refunds (`payment_refunds`: `requested -> processing | failed -> succeeded`). A verified capture that arrives after checkout expiration or cancellation remains recorded as `captured` while moving `application_status` to `rejected` and creating a compensating refund record rather than erasing the capture or confirming the checkout.
2. **Checkout Consistency & Financial Immutability:** `payments` enforces one row per `checkout_id` and references `checkouts(id, customer_user_id, total_amount_minor, currency)` with `ON DELETE RESTRICT` and `ON UPDATE RESTRICT`. Database `CHECK` constraints and PostgreSQL `BEFORE UPDATE OR DELETE` triggers enforce USD currency, supported card-charge minor-unit bounds (`50` to `99,999,999`), immutable financial snapshots and `provider_scope`, non-decreasing fence tokens, and monotonic terminal states.
3. **Gateway Operations & Event Receipts:** `payment_gateway_operations` persists one durable record per `(payment_id, operation_type)` (`create_intent`, `cancel_intent`, `create_compensating_refund`) and unique `idempotency_key` prior to external network calls. `payment_provider_events` persists verified webhook receipts deduplicated by `(provider, provider_scope, provider_event_id)` with nullable `payment_id` and correlation hints so early arrivals are retained without storing raw webhook payloads.
4. **Provider-Neutral Boundary & Authorization:** `PaymentGateway` (`PAYMENT_GATEWAY` token) exposes provider-agnostic intent, capture/status observation, cancellation, and compensating refund methods without leaking provider SDK types or credentials. Platform RBAC adds `payment: ['list', 'read', 'reconcile']` for `admin` and `super_admin` while customer reads are restricted to checkout ownership and organization roles receive no financial permissions.

## Consequences

Financial state, durable operations, and provider deduplication invariants are enforced by PostgreSQL constraints regardless of application retries or out-of-order deliveries, while keeping orchestration (`Stage 02`) and Stripe Test Mode (`Stage 03`) decoupled behind `PaymentGateway`.
