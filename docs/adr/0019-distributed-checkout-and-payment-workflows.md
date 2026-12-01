# ADR 0019: Distributed Checkout and Payment Workflows

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

Stages 01 and 02 introduced the independent NestJS worker runtime (`WorkerModule`), BullMQ queues (`commerce-events`, `checkout-processing`, `payment-processing`), transactional outbox publishing, relay/repair scheduling, and idempotent inbox consumption. Checkout expiration and payment reconciliation still executed only on API background intervals, and `SimulatedGatewayStore` existed solely in-process.

## Decision

1. **Transactional checkout lifecycle events:**
   - `CheckoutService.create` atomically publishes `checkout.created.v1` in the checkout creation transaction with `availableAt` for `checkout.expiration` set to `reservationExpiresAt`.
   - `CheckoutService.cancel` atomically publishes `checkout.cancelled.v1` or `checkout.expired.v1` inside the cancellation transaction.
   - `CheckoutService.expireCheckoutInTx` is the single shared expiration implementation used by customer inline checks, `checkout.expiration` worker delivery handling, and `CheckoutExpirationService` repair sweeps; it atomically releases inventory, transitions to `expired`, and publishes `checkout.expired.v1`.
   - If a `checkout.expiration` delivery arrives before `reservationExpiresAt`, `CheckoutExpirationService.processExpirationDelivery` returns `{ outcome: 'reschedule', availableAt }` without recording an inbox completion row.

2. **Checkout-to-payments consumer and targeted payment jobs:**
   - `PaymentsService.processCheckoutLifecycleDelivery` consumes `checkout.cancelled.v1` and `checkout.expired.v1` via `payments.checkout_lifecycle` idempotently. When no payment exists it is a no-op; when a payment exists and is neither terminal nor `reviewRequired`, it ensures any required `cancel_intent` operation and sets `nextReconcileAt` without clearing review flags, resetting retry budgets, or bypassing replay windows.
   - `PaymentReconciliationService` splits its monolithic sweep into targeted per-record handlers (`processProviderEventById`, `executeGatewayOperationById`, `reconcilePaymentById`, `reconcileRefundByPaymentId`, `verifyAdminRequestById`) and schedules due PostgreSQL work onto `payment-processing` using time-bucketed deterministic job IDs (`attempts: 1`) so PostgreSQL remains authoritative for retry limits, leases, and replay windows.

3. **Gateway circuit breaker and remote HTTP test simulator:**
   - `PaymentCircuitBreaker` and `CircuitBreakerPaymentGateway` wrap outbound gateway calls (`createPaymentIntent`, `retrievePaymentIntent`, `cancelPaymentIntent`, `createCompensatingRefund`, `retrieveRefund`) while leaving webhook HMAC verification unblocked and never counting non-retryable business responses toward breaker trips.
   - Because `payment_gateway_operations` enforces monotonic `attempt_count` and immutable non-null `first_attempt_at` at the PostgreSQL trigger layer, `PaymentOperationsService.claimInTx` evaluates retry-limit and replay-window expiration first (escalating expired operations to `review_required`), then defers `nextAttemptAt` / `nextReconcileAt` when the circuit breaker is open without incrementing `attempt_count`.
   - `RemoteSimulatedPaymentGateway` allows separate API and worker processes in non-staging/non-production environments to share one authoritative `SimulatedGatewayStore` over HTTP (`PAYMENTS_SIMULATED_URL`).

## Consequences

- Checkout expiration and payment lifecycle coordination run reliably in worker processes via durable outbox/inbox guarantees while preserving all PR #21, #25, and #26 financial safety invariants.
- Gateway transport outages shed load smoothly without burning finite operation retry budgets or weakening replay-window enforcement.
