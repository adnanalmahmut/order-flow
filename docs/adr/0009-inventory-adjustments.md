# ADR 0009: Serialize stock adjustments and retain immutable movements

## Context

Relative stock adjustments can arrive concurrently or be retried after an uncertain response. Some products have never received stock.

## Decision

A missing inventory row represents zero stock. An adjustment locks the organization and operation ID with a transaction-scoped PostgreSQL advisory lock. It initializes the product's inventory row on conflict and locks that row before computing the new quantity. Stock updates, version increments and movement inserts share one transaction.

The organization and operation ID form a unique key. Retries must match the product, actor, direction, quantity and normalized reason. Matching retries return the original movement. Movement versions determine history order within a product.

## Consequences

Distinct operations on one product serialize at the inventory row. PostgreSQL enforces tenant references, quantity bounds and movement immutability. Available stock equals on-hand minus reserved. Current operations only change on-hand stock.
