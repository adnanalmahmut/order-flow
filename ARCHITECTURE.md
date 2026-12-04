# OrderFlow Architecture

OrderFlow is a NestJS 12 modular monolith designed to keep multi-store commerce modules decoupled inside a single deployable backend (`@app/api`), backed by shared policy packages under `packages/`. Three independently deployed Next.js applications (storefront, merchant dashboard, platform admin) are its clients; see section 9.

## 1. Repository Layout

```text
order-flow/
├── apps/
│   └── api/                       # NestJS 12 HTTP API & Worker runtime (@app/api)
│       ├── drizzle/               # SQL migrations and snapshots
│       ├── src/
│       │   ├── common/            # Framework-level errors, filters, request-id, validation
│       │   ├── config/            # Fail-fast Zod environment configurations
│       │   ├── infrastructure/    # Database, Redis, Queue (BullMQ), Mail, Auth, Authz, Health, Logging, Observability
│       │   ├── modules/           # Business & domain modules (onboarding, stores, catalog, inventory, cart, orders, checkout, payments, messaging, problems)
│       │   ├── openapi/           # OpenAPI 3.0 builder, RFC 9457 helpers, static exporter
│       │   ├── app.module.ts      # HTTP API composition root
│       │   ├── app.setup.ts       # Global middleware, pipes, versioning, Scalar/OpenAPI setup
│       │   ├── main.ts            # HTTP API entrypoint (starts telemetry, then loads api.bootstrap)
│       │   ├── worker.module.ts   # Background worker composition root (no HTTP controllers)
│       │   ├── worker.main.ts     # Worker entrypoint (starts telemetry, then loads worker.bootstrap)
│       │   └── messaging.cli.ts   # One-shot worker:status and outbox DLQ CLI
│       └── test/                  # Integration tests, E2E tests, Testcontainers fixtures
│   ├── storefront/                # Next.js App Router storefront (@app/storefront)
│   ├── merchant/                  # Next.js App Router merchant dashboard (@app/merchant)
│   └── admin/                     # Next.js App Router platform admin (@app/admin)
├── packages/
│   ├── authz-policy/              # Shared RBAC permission statements and roles (@repo/authz-policy)
│   ├── ui/                        # KAF-derived design system and Storybook (@repo/ui)
│   └── api-client/                # Orval-generated client, same-origin proxy and transport, Better Auth client (@repo/api-client)
├── e2e/                           # Playwright suites against the real local stack
├── docs/                          # Development guide, roadmap, and ADRs
├── .dependency-cruiser.cjs        # Automated module boundary enforcement
└── .github/workflows/ci.yml       # Quality, security, contract, architecture, and test gates
```

## 2. Backend Layer Boundaries

Dependencies flow strictly downward and inward through explicit boundaries:

| Layer | Responsibility | Allowed Dependencies | Forbidden Dependencies |
| --- | --- | --- | --- |
| `packages/*` | Framework-agnostic shared logic (`authz-policy`) | External libraries (`better-auth/plugins/access`) | Any code inside `apps/*` |
| `apps/api/src/common/` | Error hierarchy, Zod validation pipe, exception filter, request ID | `@nestjs/common`, `zod`, other `common/` modules | `modules/`, `infrastructure/` |
| `apps/api/src/config/` | Typed Zod env schemas (`AppConfig`, `AuthConfig`, `DatabaseConfig`, etc.) | `@nestjs/config`, `zod` | `modules/`, `infrastructure/` |
| `apps/api/src/infrastructure/` | Postgres/Drizzle, Redis, Mail, Auth, Authorization Guard, Health, Pino logging | `common/`, `config/`, `packages/*`, `openapi/` (route decorators), `infrastructure/` | `modules/` |
| `apps/api/src/modules/<name>/` | Vertical domain capabilities (HTTP controllers, services, repositories, tables, DTOs) | `common/`, `config/`, `infrastructure/`, `openapi/`, `packages/*`, public facades/contracts/events of other modules | Private internals (`*.repository.ts`, `*.service.ts`, `*.tables.ts`, `events/*.handler.ts`, internal helpers) of another module |
| Composition Root (`app.module.ts`, `worker.module.ts`, `worker-consumers.service.ts`, `worker-runtime.service.ts`, `messaging.cli.ts`, `app.setup.ts`, `database.schema.ts`, `openapi/export-openapi.ts`) | Wiring modules, global filters/guards, worker queues/timers, Drizzle schemas/relations, OpenAPI document assembly | All application modules (`*CoreModule`) and infrastructure modules | Test files (`*.spec.ts`, `test/`) except `export-openapi.ts` testing stubs |

## 3. Database Ownership & Practical Modular Monolith Style

OrderFlow does not mandate DDD, CQRS, or Hexagonal Architecture across every module by default:

- Simple modules use a straightforward **Controller -> Service -> Repository** (or Registry) flow.
- Complex modules (such as Multi-Store Checkout, Orders, or Payments) may introduce domain helpers or internal sublayers behind the same public boundary.
- **Database Ownership:** Better Auth tables stay under `apps/api/src/infrastructure/database/schema/`. Each business module owns its own `<module>.tables.ts` file inside `apps/api/src/modules/<name>/`, while `apps/api/src/database.schema.ts` and `apps/api/drizzle.config.ts` compose schemas and relations centrally. A module's table declaration may import another module's table solely to declare a foreign key. Services and repositories access other modules through their public contracts.
- Cross-module communication goes only through explicit public entrypoints:
  - `index.ts`
  - `<module>.module.ts`
  - `<module>.facade.ts`
  - `<module>.contract.ts`
  - `public/`, `contracts/` directories, or `events/*.event.ts` contracts (handlers stay private)

All boundaries are verified statically by `.dependency-cruiser.cjs` via `pnpm architecture:check` and `src/architecture.spec.ts`.

## 4. Request Lifecycle & Runtime Invariants

```text
HTTP Request
  -> Request ID (x-request-id)
  -> Helmet Security Headers & CORS
  -> CSRF Protection (excluded only on Better Auth /api/auth/* and signed POST /api/webhooks/stripe)
  -> ThrottlerGuard (Global rate limiting; @SkipThrottle() on health probes and Stripe webhook)
  -> Better Auth Guard & AuthorizationGuard (Fail-closed RBAC + tenant scope)
  -> StandardSchemaValidationPipe (Strict Zod input validation)
  -> Controller -> Service / Facade -> Repository (Drizzle / Postgres)
  -> StandardSchemaSerializerInterceptor (Explicit response shaping)
  -> AllExceptionsFilter (RFC 9457 application/problem+json on error)
```

- Every controller route must carry exactly one compatible access classification (`@AllowAnonymous()`, `@AuthenticatedOnly()`, or `@Authorize(...)`), verified by `route-access.spec.ts` and enforced fail-closed at runtime.
- Multi-tenant organization routes derive `organizationId` exclusively from verified route parameters and membership lookup in PostgreSQL—never from request bodies or headers.

## 5. Distributed Processing Topology

- **Separate processes, shared modules:** The HTTP API (`dist/main.js`) and background worker (`dist/worker.main.js`) run as separate processes against the same modular monolith codebase. Modules expose HTTP-free `*CoreModule` providers for the worker while controllers remain restricted to `AppModule`.
- **PostgreSQL-authoritative messaging:** Outbox events/deliveries (`outbox_events`, `outbox_deliveries`, `outbox_dead_letter_audits`) and inbox deduplication (`inbox_messages`) guarantee at-least-once delivery and idempotent processing. API transactions never wait on Redis or external gateways; BullMQ/Redis (`commerce-events`, `checkout-processing`, `payment-processing`) acts strictly as the dispatch transport, and worker repair loops recover any missed relays, expired leases, past-due checkouts, or due payment work.

## 6. Observability

- **Telemetry first, application second:** `main.ts`, `worker.main.ts` and `messaging.cli.ts` call `startTelemetry()` from `infrastructure/observability/` and then dynamically import `api.bootstrap.ts`, `worker.bootstrap.ts` or `messaging-cli.command.ts`, so pg, Redis, ioredis and http are patched before they load. One SDK per process; disabled by default.
- **Boundaries:** `infrastructure/observability/` depends only on `config/` and libraries. Modules use `withSpan`/`@Traced`, the `Metrics` registry and `afterCommit` from infrastructure; read-only backlog diagnostics are exposed through module facades and observed by `WorkerTelemetryService` (worker composition root).
- **Durable context:** `outbox_events.traceparent`/`tracestate` carry W3C context through PostgreSQL; BullMQ job options carry it through Redis. Payloads, routing, job IDs and idempotency never depend on telemetry.
- **Safety:** attribute allowlists and redaction run in-process; exporters are bounded and asynchronous; telemetry failure never affects commits, readiness or shutdown beyond the configured deadline. See [docs/observability/](./docs/observability/overview.md) and ADR 0021.

## 7. Performance & Load Testing

- **Isolated runtime verification:** Benchmarks run against compiled API and worker containers (`infra/compose/compose.performance.yaml`), PostgreSQL 17, Redis 8, an Nginx load balancer, a dedicated simulated payment provider container, and pinned `grafana/k6:1.0.0`. Production rate limits remain preserved, with explicit opt-in gates (`ORDERFLOW_PERF_ENV=isolated`, `ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true`) preventing execution against development or production targets. See [docs/performance/](./docs/performance/README.md) and ADRs `0022`–`0023`.

## 8. Reliability & Chaos Verification

- **Fail-closed isolated chaos controls:** Chaos experiments (`infra/performance/lib/safety.mjs`, `infra/performance/lib/chaos.mjs`) additionally require `ORDERFLOW_CHAOS_ALLOW=true`, verify live container labels, PostgreSQL database comment/name, Redis key prefix, and payment simulator identity, and enforce non-overlapping execution locks.
- **Separated Redis failure domains & proxy semantics:** `infra/compose/compose.reliability.yaml` (`PERF_RELIABILITY=true`) splits queue transport (`QUEUE_REDIS_URL` / `perf-queue-redis`) from security/throttling state (`REDIS_URL` / `perf-redis`) and backs the simulated gateway with durable `SIM_STATE_FILE` state. Nginx keeps `proxy_next_upstream off`, `proxy_connect_timeout 2s`, and upstream `keepalive_timeout 50s` so unsafe mutations are never silently replayed across API backends.
- **Authoritative verification:** Recovery checks require zero remaining overdue/active PostgreSQL backlog, expected terminal-outcome parity, 1-to-1 PostgreSQL-to-simulator financial parity, and verified logical `pg_dump`/`pg_restore` drill passage. See [docs/reliability/chaos-verification-report.md](./docs/reliability/chaos-verification-report.md) and ADRs `0024`–`0027`.

## 9. Frontend Applications

- **Same-origin only:** browsers call their own application's `/api/*`, which a thin route handler proxies to the API. Each application has its own host, so its `__Host-` session cookie is host-only and never shared. The proxy strips Better Auth session tokens from JSON responses, forwards the client address only when the edge token matches, and never exposes webhook routes.
- **The API decides:** prices, totals, stock, state transitions and authorization come from the API. `@repo/authz-policy` permission checks only hide or disable controls; every action is authorized again by the API.
- **Feature modules:** each application is organized as `src/features/<name>` with a client-safe `index.ts` and a server-only `server.ts`; route files stay thin. `pnpm architecture:check` enforces application, package and feature boundaries.
- **Contracts:** business endpoints use the Orval client generated from `apps/api/openapi.json` (regenerated in the same change as the contract); users, sessions and organizations use the typed Better Auth client. Errors render through the shared RFC 9457 problem model.
- **One visual system:** every application uses `@repo/ui`, the KAF-derived design system: the same logo (one asset in `packages/ui/assets`, copied into each application at build time), the same authentication modal (`@repo/ui/auth/auth-modal`, with each application supplying its Better Auth handlers) and the same components. The storefront reproduces the KAF landing composition; the dashboards keep their operational layout.
- **Mutations:** never retried automatically. Checkout uses one `Idempotency-Key` per attempt and stock adjustments one `operationId`, reused only for an explicit retry of the same request.

Details: [docs/frontend/architecture-plan.md](./docs/frontend/architecture-plan.md), [docs/frontend/design-system.md](./docs/frontend/design-system.md), [docs/frontend/capability-gaps.md](./docs/frontend/capability-gaps.md).
