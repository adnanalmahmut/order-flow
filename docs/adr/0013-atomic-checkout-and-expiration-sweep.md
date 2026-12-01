# ADR 0013: Atomic Multi-Store Checkout and Reservation Expiration Sweep

## Context

Checkout must validate live cart contents, store eligibility, product pricing, and available stock across multiple stores in one atomic operation, protect against stale client quotes and duplicate retries, and automatically release expired 15-minute inventory holds without introducing external distributed workers in this phase.

## Decision

1. **Cart Revision & Quote Token:** `carts.revision` increments on every actual content mutation or cart clear (remaining unchanged on no-op requests). `POST /api/v1/checkout/quote` returns a canonical SHA-256 `quoteToken` binding customer identity, cart ID, cart revision, sorted store/item snapshots, unit prices, quantities, and USD totals. The token acts strictly as a stale-data detector; checkout always re-locks and recomputes authoritative values inside PostgreSQL.
2. **Single-Transaction Orchestration & Lock Order:** `POST /api/v1/checkouts` runs inside a single PostgreSQL transaction following the global lock order (`carts FOR UPDATE` -> `stores FOR SHARE ORDER BY id ASC` -> `products FOR SHARE ORDER BY id ASC` -> `inventory_items FOR UPDATE ORDER BY product_id ASC`), computing the 15-minute reservation deadline from database `clock_timestamp()` after acquiring required locks, inserting `checkouts`/`store_orders`/`order_items`, reserving stock via `InventoryFacade`, and clearing the cart atomically.
3. **Database-Backed Idempotency:** `(customer_user_id, idempotency_key)` and `(source_cart_id, source_cart_revision)` unique constraints enforce idempotency and single-checkout-per-revision guarantees. Matching replays return the original creation snapshot (`pending_payment`); mismatched payloads return `409 Conflict`.
4. **In-Process Expiration Sweep:** `CheckoutExpirationService` runs a configurable `OnApplicationBootstrap` interval (default 30s, batch 50, disabled by default in `NODE_ENV=test`) using `FOR UPDATE SKIP LOCKED` and `clock_timestamp()` per checkout transaction, so multiple API instances coordinate safely through PostgreSQL. Confirmation (`CheckoutFacade.confirmPaidCheckout`) checks `reservation_expires_at <= clock_timestamp()` after acquiring the checkout lock and revalidates `clock_timestamp()` inside a savepoint after acquiring inventory locks, rolling back inventory consumption automatically if the deadline elapsed while waiting. This in-process sweep will be replaced or extended during the Distributed Processing phase.
5. **Payment Boundary:** `CheckoutFacade.confirmPaidCheckout` accepts an explicit caller transaction, verifies exact amount/currency and non-expired `pending_payment` state, consumes reservations, and marks the checkout `confirmed`. Payment verification, payment persistence, gateways, and webhooks belong to the Payments phase; no public confirmation endpoint is exposed.

## Consequences

Checkouts are atomic, use deterministic lock ordering with bounded transaction retries to reduce deadlock risk, and remain protected against concurrent catalog edits, stock overselling, and duplicate submissions. No external scheduler or payment gateway is required while preserving clean extension boundaries for Payments and Distributed Processing.
