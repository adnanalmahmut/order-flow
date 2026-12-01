# ADR 0017: Independent Worker Runtime and BullMQ Foundation

## Context

OrderFlow executes background checkout expiration and payment recovery alongside synchronous HTTP requests inside `@app/api`. Before moving durable workflows onto background workers, the repository needs an independent worker process, separate database pool sizing, and strictly validated Redis/BullMQ queue infrastructure without duplicating domain modules or exposing HTTP endpoints inside the worker.

## Decision

1. **Dual Composition Roots on Shared Core Modules:** Each business module exports a controller-free `<Name>CoreModule` containing its services, repositories, and facades, while `<Name>Module` attaches HTTP controllers and re-exports `<Name>CoreModule`. `AppModule` boots the HTTP API (`dist/main.js`, `RUNTIME_PROCESS_ROLE = 'api'`), and `WorkerModule` boots a Nest application context (`dist/worker.main.js`, `RUNTIME_PROCESS_ROLE = 'worker'`) with zero HTTP controllers, Better Auth routes, Swagger, or HTTP middleware.
2. **Separate API and Worker PostgreSQL Pools:** `DatabaseModule.forRole('api' | 'worker')` reads `DATABASE_POOL_*` for API processes and `WORKER_DATABASE_POOL_*` for worker processes while sharing one Drizzle schema (`database.schema.ts`) and migration directory (`apps/api/drizzle`).
3. **BullMQ v6 Queue Boundary:** `QueueModule` (`apps/api/src/infrastructure/queue/`) manages three queues (`commerce-events`, `checkout-processing`, `payment-processing`) under a configurable `QUEUE_PREFIX` and optional dedicated `QUEUE_REDIS_URL`. Producers use `enableOfflineQueue: false` and bounded retries to fail fast on Redis outages; each worker opens a dedicated blocking `ioredis` connection (`maxRetriesPerRequest: null`), uses exponential backoff with jitter, bounded job retention, graceful shutdown, and throws `UnrecoverableError` when strict Zod payload validation fails. Job payloads carry only identifiers and non-sensitive metadata.
4. **Transitional Runtime Guard:** `RUNTIME_PROCESS_ROLE` prevents API maintenance timers from starting inside `WorkerModule`, while `WORKER_CONSUMERS_ENABLED` defaults to `false` until the transactional messaging and workflow consumers are activated.

## Consequences

Both API and worker runtimes share one modular monolith codebase and build pipeline (`pnpm build`) with independent process scaling, strict payload boundaries, and zero changes to existing HTTP API behavior.
