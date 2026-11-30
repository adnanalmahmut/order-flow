# ADR 0003: PostgreSQL, Drizzle ORM, and Serializable Transactions

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

E-commerce inventory reservation, multi-store order splitting, and wallet/payment state transitions require strong relational integrity, predictable SQL, and protection against concurrent write anomalies.

## Decision

1. Use **PostgreSQL 17** via a configurable `pg` connection pool (`POSTGRES_POOL` using `DATABASE_POOL_*` env vars) managed by `DatabaseModule` and drained gracefully via `DatabaseLifecycle`.
2. Use **Drizzle ORM** with infrastructure auth tables under `apps/api/src/infrastructure/database/schema/` and module-owned domain tables under `apps/api/src/modules/<name>/<name>.tables.ts`, composed in `apps/api/src/database.schema.ts` and discovered by `apps/api/drizzle.config.ts` with SQL migrations under `apps/api/drizzle/`.
3. Provide `serializable()` (`apps/api/src/infrastructure/database/serializable.ts`) with bounded retry handling for PostgreSQL serialization failures (`40001` / `40P01`) in concurrency-sensitive write flows.
4. Map PostgreSQL constraint/query failures through `database-errors.ts` rather than leaking raw SQL driver details to HTTP clients.

## Consequences

- Full control over SQL queries, indexes, and transactional boundaries for multi-store checkout.
- Repositories encapsulate Drizzle queries while keeping controllers free of direct database coupling.
