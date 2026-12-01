# ADR 0012: Transactional Inventory Reservations and Global Lock Ordering

## Context

Multi-store checkouts must hold stock for 15 minutes before payment confirmation without overselling under concurrent requests, manual merchant stock adjustments, cancellations, or expiration sweeps.

## Decision

1. **Reservation & Ledger Tables:** `inventory_reservations` tracks one row per `order_item_id` (`held -> released | consumed`) with a composite foreign key to `order_items(id, checkout_id, product_id, organization_id, store_id, quantity)` and `inventory_items(product_id, organization_id, store_id)`. Expiration deadlines live solely on `checkouts`. `inventory_reservation_events` stores immutable before/after `on_hand`, `reserved`, and `inventory_version` transitions enforced by PostgreSQL check constraints, triggers, and a 6-column composite foreign key `(reservation_id, checkout_id, product_id, organization_id, store_id, quantity)` referencing `inventory_reservations(id, checkout_id, product_id, organization_id, store_id, reserved_quantity)`.
2. **Global Lock Ordering:** Across Cart, Checkout, Orders, Catalog, Stores, and Inventory, locks are acquired in strict acyclic order:
   1. `carts` (`FOR UPDATE` by `user_id`)
   2. `checkouts` (`FOR UPDATE` or `FOR UPDATE SKIP LOCKED`)
   3. `stores` (`FOR SHARE`, ordered by `id ASC`)
   4. `products` (`FOR SHARE`, ordered by `id ASC`)
   5. `inventory_reservations` (`FOR UPDATE`, ordered by `product_id ASC`)
   6. `inventory_items` (`FOR UPDATE`, ordered by `product_id ASC`; manual `adjust` acquires `pg_advisory_xact_lock(org:operationId)` before `inventory_items FOR UPDATE` and never locks reservation rows)
3. **Version Progression:** Both manual `inventory_movements` and `inventory_reservation_events` increment `inventory_items.version` under the `inventory_items` row lock. As a result, manual adjustment history (`inventory_movements`) can contain version number gaps whenever reservation events advance the product's inventory version.
4. **Idempotency & Atomicity:** Reservation creation rejects the entire batch if any product has insufficient stock or missing inventory. Repeated `releaseForCheckout` or `consumeForCheckout` for the same terminal state is idempotent; conflicting transitions fail with `INVENTORY_RESERVATION_CONFLICT` (409).

## Consequences

Concurrent checkouts, manual adjustments, cancellations, and expirations cannot oversell, and deterministic lock ordering reduces deadlock risk. Existing manual movement contracts remain unchanged while reservation events provide a complete audit trail.
