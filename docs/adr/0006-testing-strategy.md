# ADR 0006: Testing Strategy (Vitest and Testcontainers)

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

Mocking PostgreSQL or Redis in HTTP tests misses real SQL constraint errors, Better Auth session cookies, CSRF checks, and rate-limit state. At the same time, unit and architecture checks must run fast without containers.

## Decision

Split verification into three Vitest tiers configured in `apps/api/`:

1. **Unit & Structural Tests (`pnpm test`, `vitest.config.ts`):** Fast, in-memory specs under `src/**/*.spec.ts`, including route access audits (`route-access.spec.ts`), problem registry alignment (`problem-registry.spec.ts`), OpenAPI document specs, and dependency-cruiser boundary checks (`architecture.spec.ts`).
2. **Integration Tests (`pnpm test:integration`, `vitest.config.integration.ts`):** Real PostgreSQL 17 and Redis 8 containers managed via Testcontainers (`test/support/containers.ts`) testing database lifecycle, migrations, and Redis operations.
3. **End-to-End Tests (`pnpm test:e2e`, `vitest.config.e2e.ts`):** Full NestJS app booted via `createTestApp()` (using `configureApp()` identical to `main.ts` and `InMemoryMailTransport`) against ephemeral PostgreSQL + Redis containers, verifying auth flows, tenant isolation, health probes, error formats, and `/docs`.

## Consequences

- Fast local feedback for unit and boundary checks without Docker, paired with high-confidence E2E tests locally and in GitHub Actions against real PostgreSQL and Redis.
