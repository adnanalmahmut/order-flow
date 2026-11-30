# ADR 0001: Practical Modular Monolith

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

OrderFlow starts as a multi-store commerce platform (customers, merchants/stores, platform admins, multi-store checkout). Prematurely splitting domains into separate microservices adds network latency, distributed transactions, and operational overhead, while an unstructured monolith risks tangling domain logic across tables and services.

## Decision

1. Build `@app/api` as a **NestJS Modular Monolith** inside a pnpm monorepo.
2. Keep internal module architecture pragmatic: simple modules follow a direct Controller -> Service -> Repository layout; complex modules (e.g., Multi-Store Checkout) may isolate domain rules internally without forcing DDD, CQRS, or Hexagonal boilerplate everywhere.
3. Extract cross-cutting pure policies (such as `@repo/authz-policy`) into `packages/*` only when shared contracts or policies span multiple apps.

## Consequences

- Single deployment unit and ACID PostgreSQL transactions across stores during checkout.
- Zero distributed RPC overhead while maintaining clear boundaries inside `apps/api/src/modules/*`.
- Future service extraction remains feasible because cross-module boundaries are enforced continuously.
