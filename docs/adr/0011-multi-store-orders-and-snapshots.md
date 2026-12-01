# ADR 0011: Multi-Store Orders and Immutable Snapshots

## Context

A single customer checkout can span multiple stores. Each store belongs to a separate merchant organization, while payment and reservation expiration apply to the checkout as a whole. Product names, SKUs, prices, and store metadata can change after an order is placed.

## Decision

The Orders module owns three tables: `checkouts`, `store_orders`, and `order_items`.

1. **Authoritative Aggregate State:** `checkouts` owns lifecycle state (`pending_payment`, `confirmed`, `cancelled`, `expired`), reservation expiration deadline, idempotency key (`(customer_user_id, idempotency_key)`), and cart provenance (`(source_cart_id, source_cart_revision)` without a foreign key on `carts` so historical orders survive cart changes or deletion). Store orders do not maintain independent payment states.
2. **Multi-Store Splitting & Tenant Integrity:** `store_orders` enforces one store order per `(checkout_id, store_id)` and carries a composite foreign key to `stores(id, organization_id)`. `order_items` enforces one line per `(store_order_id, product_id)` and carries composite foreign keys to both `store_orders` and `products(id, organization_id, store_id)`.
3. **Money Representation:** Unit prices are 32-bit integers (`integer`), while `line_total_minor`, `subtotal_minor`, and `total_amount_minor` use PostgreSQL `bigint` bounded by `21,260,088,105,300` USD cents (`2,147,483,647 * 99 * 100`), which remains exact within JavaScript's `Number.MAX_SAFE_INTEGER`.
4. **Database Immutability & Transitions:** PostgreSQL triggers block updates and deletes on `order_items` and `store_orders`, block deletes on `checkouts`, reject mutations to `checkouts` snapshot fields, and allow only `pending_payment -> confirmed | cancelled | expired`.
5. **Transaction Boundary:** `OrdersFacade` accepts the caller's transaction executor and never opens independent transactions during aggregate writes or lifecycle transitions.

## Consequences

Historical monetary and product/store snapshots remain accurate regardless of later catalog edits or store changes. Merchant endpoints read only their organization's `store_orders` joined with parent checkout status without exposing sibling store orders or customer/idempotency metadata.
