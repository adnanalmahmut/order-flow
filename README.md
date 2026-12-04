# OrderFlow

Multi-store e-commerce platform: a NestJS 12 modular monolith API and background worker (PostgreSQL 17, Drizzle ORM, Redis 8, Better Auth, Zod, OpenAPI/Scalar), and three Next.js applications on a shared design system and generated API client: the Storefront, the Merchant Dashboard and the Platform Admin console.

The API and companion background worker support merchant onboarding, store publishing, shared categories, merchant products, stock adjustments, persistent multi-store customer carts, inventory reservations, multi-store order snapshots, atomic multi-store checkout, distributed outbox/inbox workflow processing on BullMQ/Redis, and card payments (`disabled`, `simulated` in dev/test, or `stripe_test` with verified webhooks). Both processes emit OpenTelemetry traces, metrics and trace-correlated logs (disabled by default).

## Repository Structure

```text
.
├── apps/
│   ├── api/                   # NestJS 12 HTTP API and worker (@app/api)
│   ├── storefront/            # Next.js storefront: catalog, cart, checkout, orders, account (@app/storefront)
│   ├── merchant/              # Next.js merchant dashboard: onboarding, store, products, inventory, orders (@app/merchant)
│   └── admin/                 # Next.js platform admin: applications, stores, categories, orders, payments, users (@app/admin)
├── packages/
│   ├── authz-policy/          # Shared RBAC permission statements and roles (@repo/authz-policy)
│   ├── ui/                    # KAF-derived design system, Storybook (@repo/ui)
│   └── api-client/            # Orval-generated client, same-origin transport, Better Auth client (@repo/api-client)
├── e2e/                       # Playwright end-to-end and acceptance tests against the real local stack
├── docs/                      # Development guide, roadmap, performance evidence, observability, and ADRs
├── infra/
│   ├── compose/               # Local PostgreSQL 17 / Redis 8, observability, and isolated performance stacks
│   ├── observability/         # Grafana dashboards (01–07), alert rules, provisioning, LGTM smoke test
│   └── performance/           # k6 workloads, deterministic seeders, simulator, scaling & verification runners
├── ARCHITECTURE.md            # Layer boundaries, database ownership, and request lifecycle
├── AGENTS.md                  # AI coding assistant constraints and checklist
└── .dependency-cruiser.cjs    # Automated module boundary enforcement
```

## Prerequisites

- **Node.js:** `26.13.1` (see `.nvmrc`)
- **pnpm:** `12.16.1` (`packageManager` in `package.json`)
- **Docker & Docker Compose:** required for local infrastructure and integration/E2E Testcontainers suites

## Quickstart

1. Install dependencies:

```bash
pnpm install
```

2. Create local environment files (default credentials match):

```bash
cp infra/compose/.env.development.example infra/compose/.env.development
cp apps/api/.env.example apps/api/.env
```

3. Start PostgreSQL and Redis:

```bash
pnpm infra:dev:up
```

4. Apply database migrations:

```bash
pnpm db:migrate
```

5. Start the API server and background worker together in watch mode (or run `pnpm dev:api` / `pnpm dev:worker` separately):

```bash
pnpm dev
```

## Full-Stack Demo

Runs the whole product locally: API, worker, PostgreSQL, Redis, captured email, the sandbox payment provider, the three applications and an HTTPS edge that gives each application its own host (and therefore its own `__Host-` session cookie).

1. Complete the Quickstart above, then copy each application's environment file:

```bash
for app in storefront merchant admin; do cp apps/$app/.env.example apps/$app/.env.local; done
```

2. In `apps/api/.env`, enable the sandbox payment provider and trust the client address the applications forward from loopback:

```bash
PAYMENTS_PROVIDER=simulated
PAYMENTS_SIMULATED_URL=http://localhost:4195
HTTP_TRUSTED_PROXY_ADDRESSES=127.0.0.1,::1,::ffff:127.0.0.1
THROTTLE_LIMIT=1000   # end-to-end runs only; Better Auth's own limits stay on
```

3. Start the payment simulator, the API and worker, the HTTPS edge and the applications:

```bash
docker compose --env-file infra/compose/.env.development -f infra/compose/compose.yaml --profile payments up -d payment-sim
pnpm dev                 # API on :4000 and worker
pnpm web:edge            # Caddy HTTPS edge on :8443
pnpm web:dev             # applications in development mode, or:
pnpm frontend:build && pnpm web:start   # production builds
```

4. Seed demo data through the real API (re-running is safe):

```bash
pnpm dev:seed
```

| Application | URL | Demo account (password `OrderFlow-Demo-2026`) |
|---|---|---|
| Storefront | https://shop.orderflow.localhost:8443 | `customer@orderflow.test` |
| Merchant Dashboard | https://merchant.orderflow.localhost:8443 | `north@orderflow.test`, `harbor@orderflow.test` |
| Platform Admin | https://admin.orderflow.localhost:8443 | `admin@orderflow.test` (super admin) |

Emails (verification, password reset) are written to `apps/api/var/mail/*.eml`. Payments stay pending until the provider confirms them; capture a sandbox payment with `curl -X POST http://localhost:4195/control/intents/capture-by-correlation -H 'content-type: application/json' -d '{"checkoutId":"<order id>"}'`.

**One command.** `pnpm e2e:stack:up` performs steps 1-4 from a clean checkout (production builds, logs in `.e2e-stack/`), `pnpm test:web-e2e` runs every browser suite against it, and `pnpm e2e:stack:down` stops it.

**Walkthrough.** Create an account on the merchant site and apply to sell; approve the application in the admin console; open the new workspace, publish the store, create and publish a product and add stock; as a new shopper, find the product, add it with an item from another store, check out and pay; capture the payment; see the confirmed order, the payment and the consumed stock in the merchant and admin views. `pnpm test:web-e2e` runs this flow (`e2e/acceptance.spec.ts`) and the other end-to-end suites against the running stack.

## Local Endpoints

- API status (`v1`): `http://localhost:4000/api/v1`
- Interactive Scalar docs (enabled by default in `development`/`test`; gated by `DOCS_ENABLED` in `staging`/`production`): `http://localhost:4000/docs`
- Business OpenAPI 3.0 JSON: `http://localhost:4000/docs-json`
- Better Auth OpenAPI 3.1.1 JSON: `http://localhost:4000/docs-auth-json`
- RFC 9457 Problem Directory: `http://localhost:4000/api/v1/problems`
- Health probes: `http://localhost:4000/api/health/live` and `http://localhost:4000/api/health/ready`

## Root Scripts

### Development & Build

- `pnpm dev` — Start `@app/api` HTTP server and background worker together in watch mode
- `pnpm dev:api` — Start `@app/api` HTTP server in watch mode
- `pnpm dev:worker` — Start `@app/api` background worker (`worker.main`) in watch mode
- `pnpm start:worker` — Run compiled background worker (`node dist/worker.main`)
- `pnpm build` — Build every workspace package and application
- `pnpm web:dev` / `pnpm web:start` — Run the three applications in development mode, or from production builds (`pnpm frontend:build`)
- `pnpm web:edge` / `pnpm web:edge:down` — Start or stop the local HTTPS edge for the applications
- `pnpm dev:seed` — Create demo accounts, stores, products and stock through the API
- `pnpm e2e:stack:up` / `pnpm e2e:stack:down` — Start or stop the full stack used by the browser suites

### Worker Operations & Dead-Letter Tooling

- `pnpm worker:status` — Print JSON summary of outbox state counts, oldest undelivered age, due checkouts, and due payment work
- `pnpm messaging:dlq:list` — List dead-lettered outbox deliveries and diagnostics
- `pnpm messaging:dlq:replay -- --delivery-id <uuid> --reason "<text>" [--actor "<name>"]` — Audit and replay a dead-lettered delivery (requires `pnpm build` first)

### Quality, Architecture & Contracts

- `pnpm typecheck` — Typecheck workspace packages, API source, and tests
- `pnpm lint` — Run `oxlint --type-aware` on `apps/api/src` and `apps/api/test`
- `pnpm format` / `pnpm format:check` — Format or check TypeScript files with Prettier
- `pnpm architecture:check` — Verify module boundaries and zero circular dependencies via `dependency-cruiser`
- `pnpm export:openapi` — Export static `apps/api/openapi.json` without running PostgreSQL or Redis
- `pnpm check:openapi-sync` — Verify `apps/api/openapi.json` is up to date

### Testing

- `pnpm test` — Unit tests, route access audit, OpenAPI document tests, problem registry checks, and architecture tests
- `pnpm test:integration` — PostgreSQL and Redis integration tests (Testcontainers)
- `pnpm test:e2e` — End-to-end HTTP, auth, tenant isolation, rate-limit, health, and docs tests (Testcontainers)
- `pnpm test:web-e2e` — Playwright suites for the three applications and the full-stack acceptance flow (requires the running demo stack)
- `pnpm frontend:check` — Frontend format, direction, typecheck, lint, unit tests and builds; `pnpm test:scripts` tests the repository scripts

### Observability & Performance

- `pnpm observability:up` / `pnpm observability:down` / `pnpm observability:logs` — Start, stop, or follow the local Grafana LGTM stack (Grafana `http://localhost:3000`, OTLP `4317`/`4318`)
- `pnpm observability:smoke` — Verify ingestion and backend queries against the real stack (requires `pnpm build`, migrated database, and the stack)
- `pnpm observability:generate` / `pnpm observability:config` — Regenerate dashboards/alerts or validate the Compose file
- `pnpm perf:build` / `pnpm perf:up` / `pnpm perf:smoke` / `pnpm perf:clean` — Isolated performance benchmark environment, deterministic seeding, k6 workloads, scaling matrix (`perf:scaling`), verification campaign (`perf:verify-campaign`), and harness tests (`perf:test`)
- `pnpm chaos:smoke` / `pnpm chaos:infra` / `pnpm chaos:payments` / `pnpm chaos:verify` / `pnpm chaos:endurance` / `pnpm chaos:backup-drill` — Isolated chaos & recovery verification across infrastructure, dual Redis domains, simulated payment provider faults, combined faults under load, and logical PostgreSQL backup/restore

Telemetry is off by default; set `OTEL_SDK_DISABLED=false` (see `apps/api/.env.example` and [docs/observability/local-setup.md](./docs/observability/local-setup.md)). Performance runs require explicit `ORDERFLOW_PERF_ENV=isolated` opt-in (see [docs/performance/README.md](./docs/performance/README.md)); destructive chaos runs additionally require `ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true` and `ORDERFLOW_CHAOS_ALLOW=true` (see [docs/reliability/chaos-verification-report.md](./docs/reliability/chaos-verification-report.md)).

### Infrastructure & Database

- `pnpm infra:dev:up` / `pnpm infra:dev:down` / `pnpm infra:dev:reset` — Start, stop, or reset local Compose services
- `pnpm db:generate` / `pnpm db:migrate` / `pnpm db:check` / `pnpm db:studio` — Manage Drizzle migrations
- `pnpm db:dev:ready` / `pnpm db:dev:shell` / `pnpm db:dev:logs` — Inspect local PostgreSQL container

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md) — System boundaries, layer rules, database ownership, and runtime pipeline
- [AGENTS.md](./AGENTS.md) — Repository engineering and security rules
- [docs/development-guide.md](./docs/development-guide.md) — Guide for adding modules and error types, and running the applications
- [docs/frontend/](./docs/frontend/architecture-plan.md) — Frontend architecture, design system, capability gaps and progress
- [docs/roadmap.md](./docs/roadmap.md) — Foundation & product delivery stages
- [docs/observability/](./docs/observability/overview.md) — Telemetry, metrics catalog, tracing, SLOs, and runbooks
- [docs/performance/](./docs/performance/README.md) — Reproducible k6 benchmarks, Stage 03 optimizations, scaling matrix, and soak verification
- [docs/reliability/](./docs/reliability/chaos-verification-report.md) — Chaos experiments, combined failure recovery, backup/restore drill, and recovery objectives evaluation
- [docs/adr/](./docs/adr/) — Architecture Decision Records (`0001`–`0027`)
