# ADR 0008: Catalog pricing and public visibility

## Context

Products are sellable SKUs in merchant-owned stores. Categories are shared across stores. Store suspension must affect public catalog reads immediately.

## Decision

Store prices as positive PostgreSQL integers in USD cents, up to 2,147,483,647 cents (USD 21,474,836.47). Scope SKU and slug uniqueness to the store. Use a composite foreign key for store and organization ownership.

Public queries join the Stores facade's directory projection and require both store and product to be active. Search uses PostgreSQL full-text search with the simple dictionary. Lists order by UUID and fetch image metadata in a bounded batch. Products accept up to eight HTTPS image references.

Category archival locks the category before checking for draft or active products. Creating or reclassifying a product holds a shared lock on the target category until commit.

## Consequences

Store lifecycle changes affect browsing without cache invalidation. Archived products preserve historical references. The Catalog facade exposes scoped product identity to Inventory and bounded sale data to Cart.
