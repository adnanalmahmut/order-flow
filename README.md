# OrderFlow

OrderFlow is a multi-store e-commerce backend with three client applications for trying the full flow. Customers can browse active stores, build one cart across multiple stores, create an atomic checkout, and pay with card flows handled asynchronously by a background worker.

I built OrderFlow using AI coding agents, including backend implementation, load tests, and client applications. My focus was on keeping orders, stock, and payments consistent when users compete for limited stock, retry requests, or receive late payment confirmations.

## Main Features

- **Merchant onboarding and stores:** Merchants apply to sell, and platform admins review applications. Approval creates a draft store, an organization, and owner access in one database transaction.
- **Catalog and stock:** Merchants manage store profiles, products, and stock adjustments with an immutable movement ledger.
- **Multi-store cart and checkout:** One customer cart holds items from different stores. Checkout validates a SHA-256 quote fingerprint, splits orders by store, and supports `Idempotency-Key` replays.
- **Stock reservations:** Creating a checkout places holds on stock in deterministic `product_id` order. Confirmed payments consume holds, and cancelled or expired checkouts release them.
- **Payments:** Supports `disabled`, `simulated` (development/test), and `stripe_test` modes with signed webhooks, compensating full refunds for late captures, and admin verification.
- **Background worker:** A separate worker process handles BullMQ queues, PostgreSQL outbox/inbox delivery, checkout expiration sweeps, and payment reconciliation.
- **Observability:** Emits OpenTelemetry traces, metrics, and trace-correlated logs (disabled by default).

## Architecture

I used a modular monolith because orders, stock, and payments share the same PostgreSQL database. Keeping them in one database makes it simpler to enforce business rules in a single transaction, while module boundaries keep domain internals separate.

```text
  Clients (Storefront / Merchant / Admin / API callers)
                        │
                        ▼
               HTTP API (apps/api)
                        │
          ┌─────────────┴─────────────┐
          ▼                           ▼
   PostgreSQL 17               Payment Provider
  (orders, stock,              (Stripe / Simulator,
  payments, outbox)            outside DB transactions)
          ▲                           ▲
          │                           │
          ▼                           │
  Redis 8 (BullMQ) ◄────► Background Worker (apps/api)
```

Key design rules and the tests that verify them:

- **Module boundaries:** Controllers do not query the database directly, and modules talk only through public facades and contracts. Verified by [.dependency-cruiser.cjs](./.dependency-cruiser.cjs) and [architecture.spec.ts](./apps/api/src/architecture.spec.ts).
- **Lock ordering and deadlines:** Inventory locks always run in ascending `product_id` order, and checkout confirmation re-checks deadlines inside the transaction. Verified by [checkout-deadlines.integration.spec.ts](./apps/api/test/integration/checkout-deadlines.integration.spec.ts).
- **Concurrency and idempotency:** Concurrent checkouts for the same key or limited stock never oversell or create duplicate orders. Verified by [checkout-concurrency.integration.spec.ts](./apps/api/test/integration/checkout-concurrency.integration.spec.ts).
- **Late capture compensation:** Verified payment captures arriving after checkout cancellation or expiration trigger at most one full refund. Verified by [payment-orchestration.integration.spec.ts](./apps/api/test/integration/payment-orchestration.integration.spec.ts).
- **Worker recovery and fencing:** Crashed or slow workers cannot overwrite newer state because operations use lease fencing tokens. Verified by [payment-recovery.integration.spec.ts](./apps/api/test/integration/payment-recovery.integration.spec.ts).

## How Checkout and Inventory Work

1. A customer adds products from one or more stores to their cart and calls `POST /api/v1/checkout/quote`.
2. The API checks customer eligibility, reads live stock, calculates USD totals, and returns a SHA-256 `quoteToken` fingerprint.
3. On `POST /api/v1/checkouts`, the API locks the cart, checks `Idempotency-Key`, locks stores, products, and inventory rows in ID order, verifies the quote, creates the pending checkout, and holds stock in `inventory_reservations`.
4. The checkout receives a reservation deadline. If the customer pays in time, the holds move to `consumed`. If the customer cancels or the deadline passes, the holds move to `released` and the stock becomes available again.

## Payments and Background Processing

- **API and worker separation:** The HTTP API (`main.ts`) and background worker (`worker.main.ts`) run as separate Node.js processes against the same codebase.
- **External calls outside transactions:** Transaction A records the payment intent request and commits before calling the payment provider. Transaction B records the provider result afterward so database locks are never held across network calls.
- **Outbox and inbox:** Checkout lifecycle events (`checkout.created.v1`, `checkout.cancelled.v1`, `checkout.expired.v1`) are written to `outbox_events` in the same database transaction and delivered through BullMQ on Redis with idempotent inbox tracking.
- **Webhooks and reconciliation:** Stripe webhooks verify HMAC signatures on raw request bytes (`POST /api/webhooks/stripe`), and worker reconciliation resolves interrupted operations or late captures.

## Technology Stack

- **Backend:** Node.js `26.13.1`, NestJS 12, TypeScript ESM, Drizzle ORM, PostgreSQL 17, Redis 8, BullMQ
- **Auth and API Contracts:** Better Auth, `@repo/authz-policy`, Zod, OpenAPI / Scalar, RFC 9457 Problem Details
- **Frontends and Tooling:** Next.js App Router, React 19, Tailwind CSS v4, Orval (`@repo/api-client`), `@repo/ui`, Vitest, Playwright, k6

## Getting Started

Prerequisites: Node.js `26.13.1` (`.nvmrc`), pnpm `12.16.1`, and Docker with Docker Compose.

1. Install dependencies and copy environment files:

```bash
pnpm install
cp infra/compose/.env.development.example infra/compose/.env.development
cp apps/api/.env.example apps/api/.env
```

2. Start PostgreSQL and Redis, run migrations, and start the API and worker:

```bash
pnpm infra:dev:up
pnpm db:migrate
pnpm dev
```

Useful local endpoints (default port `4000`):

- API status: `http://localhost:4000/api/v1`
- Interactive API docs: `http://localhost:4000/docs`
- Business OpenAPI spec: `http://localhost:4000/docs-json`
- Better Auth OpenAPI spec: `http://localhost:4000/docs-auth-json`
- Health probes: `http://localhost:4000/api/health/live` and `http://localhost:4000/api/health/ready`

## Testing and Performance

Core verification commands:

```bash
pnpm format:check
pnpm typecheck
pnpm lint
pnpm architecture:check
pnpm check:openapi-sync
pnpm test
pnpm test:integration
pnpm test:e2e
pnpm perf:test
```

Isolated load tests (`infra/performance/`) require `ORDERFLOW_PERF_ENV=isolated` (and `ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true` for reset/seed scripts) so benchmarks never target development or production databases. See [docs/performance/README.md](./docs/performance/README.md) for workload profiles and benchmark commands.

Working with AI coding agents also required verifying the test tools themselves. When I reviewed the k6 purchase and replay scripts with an agent, we found that an HTTP `202` pending payment, missing response IDs, or per-VU replay checks could leave a test passing without proving the checkout confirmed or matched across virtual users. I separated checkout creation from confirmed purchases, added cross-VU idempotency checks and negative harness tests (`pnpm perf:test`), and re-verified the flows against an isolated local stack.

## Client Applications

Three Next.js applications let you try the full user flow in a browser: Storefront (`@app/storefront`), Merchant Dashboard (`@app/merchant`), and Platform Admin (`@app/admin`). Each app runs on its own local HTTPS host behind Caddy (`:8443`) so session cookies remain host-only and proxies forward requests to `/api/*` on the same origin.

To run the full local demo stack and browser end-to-end suite:

```bash
pnpm e2e:stack:up
pnpm test:web-e2e
pnpm e2e:stack:down
```

Seeded demo accounts (password `OrderFlow-Demo-2026`):

| Application | URL | Demo accounts |
| --- | --- | --- |
| Storefront | `https://shop.orderflow.localhost:8443` | `customer@orderflow.test` |
| Merchant Dashboard | `https://merchant.orderflow.localhost:8443` | `north@orderflow.test`, `harbor@orderflow.test` |
| Platform Admin | `https://admin.orderflow.localhost:8443` | `admin@orderflow.test` |

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md) — Layer rules, database ownership, and request lifecycle
- [AGENTS.md](./AGENTS.md) — Engineering and security constraints
- [docs/development-guide.md](./docs/development-guide.md) — Local workflows, module rules, and worker/demo setup
- [docs/performance/README.md](./docs/performance/README.md) — k6 workloads and historical profiling/scaling reports
- [docs/observability/overview.md](./docs/observability/overview.md) — OpenTelemetry traces, metrics, alerts, and runbooks
- [docs/reliability/chaos-verification-report.md](./docs/reliability/chaos-verification-report.md) — Fault injection and recovery verification
- [docs/production/deployment.md](./docs/production/deployment.md) — Container release, deployment controller, and rollback guide
- [docs/frontend/design-system.md](./docs/frontend/design-system.md) — Shared UI tokens, components, and accessibility checks
- [docs/frontend/capability-gaps.md](./docs/frontend/capability-gaps.md) — Capabilities intentionally omitted from the client apps
- [docs/adr/](./docs/adr/) — Architecture Decision Records
