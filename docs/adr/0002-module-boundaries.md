# ADR 0002: Module Boundaries and Automated Enforcement

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

As business modules grow, direct imports of repositories, database pools, or internal services across modules erode encapsulation and create circular dependencies. Documentation alone does not prevent drift under fast iteration.

## Decision

Enforce structural boundaries automatically via `.dependency-cruiser.cjs`, `pnpm architecture:check`, Vitest (`apps/api/src/architecture.spec.ts`), and GitHub Actions CI:

1. **No circular dependencies** anywhere in `apps/api/src` or `packages`.
2. **Controllers** must not import `*.repository.ts`, `src/infrastructure/database/`, `drizzle-orm`, `pg`, or `@nestjs/drizzle`.
3. **Cross-module isolation:** A module under `apps/api/src/modules/<name>/` may only depend on another module's explicit public surface (`index.ts`, `*.module.ts`, `*.facade.ts`, `*.contract.ts`, `public/`, `contracts/`, `events/*.event.ts`)—never its repositories, `*.tables.ts`, event handlers (`events/*.handler.ts`), or internal services.
   A table declaration may reference another module's table solely to declare a foreign key.
4. **Layer direction:** `common/` and `config/` must not import `modules/` or `infrastructure/`; `infrastructure/` must not import `modules/`; `packages/*` must not import `apps/*`.
5. **Production-to-test isolation:** Production source files cannot import test files or test libraries (with `src/openapi/export-openapi.ts` explicitly allowed to use `@nestjs/testing` for offline stub overrides).

## Consequences

- Architectural violations fail fast in both local `pnpm test` / `pnpm architecture:check` and CI.
- Any module exposing data or behavior to peers must intentionally define a public facade or contract.
