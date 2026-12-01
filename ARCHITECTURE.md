# OrderFlow Architecture

OrderFlow is a NestJS 12 modular monolith designed to keep multi-store commerce modules decoupled inside a single deployable backend (`@app/api`), backed by shared policy packages under `packages/`.

## 1. Repository Layout

```text
order-flow/
├── apps/
│   └── api/                       # NestJS 12 HTTP API (@app/api)
│       ├── drizzle/               # SQL migrations and snapshots
│       ├── src/
│       │   ├── common/            # Framework-level errors, filters, request-id, validation
│       │   ├── config/            # Fail-fast Zod environment configurations
│       │   ├── infrastructure/    # Database, Redis, Mail, Auth, Authz, Health, Logging
│       │   ├── modules/           # Business & domain modules (onboarding, stores, catalog, inventory, cart, orders, checkout, payments, problems)
│       │   ├── openapi/           # OpenAPI 3.0 builder, RFC 9457 helpers, static exporter
│       │   ├── app.module.ts      # Composition root
│       │   ├── app.setup.ts       # Global middleware, pipes, versioning, Scalar/OpenAPI setup
│       │   └── main.ts            # Runtime entrypoint
│       └── test/                  # Integration tests, E2E tests, Testcontainers fixtures
├── packages/
│   └── authz-policy/              # Shared RBAC permission statements and roles (@repo/authz-policy)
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
| Composition Root (`app.module.ts`, `app.setup.ts`, `database.schema.ts`, `openapi/export-openapi.ts`) | Wiring modules, global filters/guards, Drizzle schemas/relations, OpenAPI document assembly | All application modules and infrastructure modules | Test files (`*.spec.ts`, `test/`) except `export-openapi.ts` testing stubs |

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
