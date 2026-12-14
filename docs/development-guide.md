# Development Guide

Practical workflow for developing, testing, and extending `@app/api`.

## 1. Local Setup & Commands

Use Node.js version pinned in `.nvmrc` and `pnpm`.

```bash
pnpm install
cp apps/api/.env.example apps/api/.env
```

Common root commands:

- `pnpm dev` — Start both `@app/api` HTTP server and background worker in watch mode
- `pnpm dev:api` — Start `@app/api` HTTP server in watch mode
- `pnpm dev:worker` — Start `@app/api` background worker (`worker.main`) in watch mode
- `pnpm start:worker` — Run compiled background worker (`node dist/worker.main`)
- `pnpm worker:status` — Print JSON status of outbox deliveries, due checkouts, and due payment work (requires `pnpm build`)
- `pnpm messaging:dlq:list` — List dead-lettered outbox deliveries and diagnostics (requires `pnpm build`)
- `pnpm messaging:dlq:replay -- --delivery-id <uuid> --reason "<text>" [--actor "<name>"]` — Replay a dead-lettered delivery with audit trail (requires `pnpm build`)
- `pnpm build` — Build `@repo/authz-policy` and `@app/api` (`main`, `worker.main`, `messaging.cli`)
- `pnpm typecheck` — Run TypeScript typechecks across packages, `src/`, and `test/`
- `pnpm lint` — Run `oxlint --type-aware` on `apps/api/src` and `apps/api/test`
- `pnpm format` / `pnpm format:check` — Format or check code with Prettier
- `pnpm architecture:check` — Validate module boundaries and circular dependencies with `dependency-cruiser`
- `pnpm test` — Run unit and architecture tests (Vitest)
- `pnpm test:integration` — Run PostgreSQL/Redis integration tests (requires Docker / Testcontainers)
- `pnpm test:e2e` — Run HTTP E2E tests (requires Docker / Testcontainers)
- `pnpm export:openapi` — Export `apps/api/openapi.json` offline using `.env.example`
- `pnpm check:openapi-sync` — Verify committed `apps/api/openapi.json` matches code
- `pnpm db:generate` / `pnpm db:migrate` / `pnpm db:check` / `pnpm db:studio` — Manage Drizzle PostgreSQL migrations

Runtime endpoints (default port `4000`):

- API root: `http://localhost:4000/api/v1`
- Interactive Scalar docs: `http://localhost:4000/docs`
- Business OpenAPI spec: `http://localhost:4000/docs-json`
- Better Auth OpenAPI spec: `http://localhost:4000/docs-auth-json`
- Problem directory: `http://localhost:4000/api/v1/problems`
- Health probes: `http://localhost:4000/api/health/live` and `http://localhost:4000/api/health/ready`

## 2. Adding a New Feature Module

Place each business domain under `apps/api/src/modules/<module-name>/`:

```text
apps/api/src/modules/orders/
├── dto/
│   ├── create-order.dto.ts         # Zod input/output schemas (.meta({ id }))
│   └── order-response.dto.ts
├── orders.controller.ts            # HTTP mapping, @Authorize(), Swagger decorators
├── orders.service.ts               # Use-case orchestration & serializable() transactions
├── orders.tables.ts                # Module-owned Drizzle PostgreSQL tables
├── orders.repository.ts            # Drizzle queries
├── orders.facade.ts                # Optional public API for other modules
└── orders.module.ts                # NestJS module wiring
```

Rules when building a module:

1. **Access Control:** Annotate every route (or controller) with `@AllowAnonymous()`, `@AuthenticatedOnly()`, or `@Authorize({ scope, permissions })`. If `scope` is `'organization'`, include `:organizationId` in the route path. `route-access.spec.ts` will fail CI if any controller route is unclassified or conflicting.
2. **Input & Output Contracts:** Validate inputs with `@Body({ schema })` and serialize responses with `@SerializeOptions({ schema })`. Add `@ApiOperation`, `@ApiOkResponse`/`@ApiCreatedResponse`, and `ApiProblemResponses`.
3. **Database Ownership & Access:** Define module tables in `<module>.tables.ts`, register them in `apps/api/src/database.schema.ts`, and inject Drizzle (`getDrizzleToken()`) or `serializable()` inside repositories/services—never inside controllers.
4. **Cross-Module Calls:** Import the target module's `*.module.ts` and inject its `*.facade.ts` (or exports from `index.ts`). Never import another module's repository or internal service.
5. **Sync Contract:** Run `pnpm export:openapi` whenever endpoints, DTOs, or error responses change.

## 3. Adding Error Types

1. Subclass `ApiException` with a stable `code`, HTTP status, and slug.
2. Add the matching documentation entry to `KNOWN_PROBLEMS` in `apps/api/src/modules/problems/problem-registry.ts`.
3. Verify status and error code alignment via `problem-registry.spec.ts`.

## 4. Stripe Test Mode & Sandbox Smoke Testing

Offline unit, integration, and E2E suites run without external Stripe credentials. To verify against a live Stripe test account locally:

1. Configure `apps/api/.env`:

```bash
PAYMENTS_PROVIDER=stripe_test
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_... # from stripe listen below
STRIPE_ACCOUNT_ID=acct_...
```

2. Start PostgreSQL, Redis, migrations, and the API + worker processes (`pnpm infra:dev:up && pnpm db:migrate && pnpm dev`).
3. Forward Stripe test webhooks to the version-neutral endpoint:

```bash
stripe listen --forward-to http://localhost:4000/api/webhooks/stripe
```

4. Exercise the flow using authenticated API calls:
   - Initiate payment (`POST /api/v1/checkouts/:checkoutId/payment`) and confirm using a Stripe test card (e.g., `pm_card_visa` for capture, `pm_card_chargeDeclined` for retryable decline) or `stripe trigger payment_intent.succeeded`.
   - Reconcile manually via `POST /api/v1/admin/payments/:paymentId/reconcile` and test late-capture compensation by cancelling a checkout before confirming a provisioned PaymentIntent.

## 5. Local Distributed Simulation Workflow

When running separate API and worker processes in `development` (`pnpm dev`, `pnpm dev:api`, `pnpm dev:worker`), in-memory payment simulation is disabled because API and worker processes would otherwise maintain isolated state.

- Start a shared remote simulated gateway HTTP server (such as the test support `SimulatedGatewayServer` or a local simulator process) and set:

```bash
NODE_ENV=development
PAYMENTS_PROVIDER=simulated
PAYMENTS_SIMULATED_URL=http://127.0.0.1:4010
PAYMENTS_SIMULATED_SCOPE=sim_default
```

- `PAYMENTS_SIMULATED_URL` is required whenever `PAYMENTS_PROVIDER=simulated` in `development`, and may only be set when `PAYMENTS_PROVIDER=simulated`.
- Isolated in-memory simulation remains available only when `NODE_ENV=test` with `PAYMENTS_SIMULATED_URL` unset.
- `PAYMENTS_PROVIDER=simulated` and `PAYMENTS_SIMULATED_URL` are prohibited in `staging` and `production`.

## 6. Observability

Telemetry is disabled by default. To work with traces, metrics and logs locally:

```bash
pnpm observability:up
# apps/api/.env
OTEL_SDK_DISABLED=false
OTEL_TRACES_SAMPLER=parentbased_always_on
pnpm dev
```

Open Grafana at `http://localhost:3000` (OrderFlow folder). Details: [docs/observability/local-setup.md](./observability/local-setup.md).

When adding code:

- **Spans:** add `@Traced(SPAN.x, (...args) => attributes)` or `withSpan` only at orchestration boundaries; add new names to `SPAN` in `telemetry.tracing.ts`. Never put identifiers in span names.
- **Metrics:** add instruments to `telemetry.metrics.ts` with bounded attribute values and document them in `docs/observability/metrics-catalog.md` (the provisioning test fails for undocumented metrics used in dashboards). Count committed transitions with `afterCommit(() => Metrics.x(...))` inside `transactionWithRetry`.
- **Attributes:** use semantic-convention keys or `orderflow.*`; extend the allowlist in `telemetry.sanitizer.ts` deliberately and follow [telemetry-security.md](./observability/telemetry-security.md).
- **Dashboards/alerts:** edit `infra/observability/grafana/generate.mjs`, run `pnpm observability:generate`, and aggregate global backlog gauges with `max`.

## 7. Performance & Load Testing

Run performance benchmarks exclusively against the isolated Compose stack (`ORDERFLOW_PERF_ENV=isolated`):

```bash
pnpm perf:build
pnpm observability:up   # Optional: streams OTLP + k6 Prometheus RW into Grafana Dashboard 07
ORDERFLOW_PERF_ENV=isolated pnpm perf:up
ORDERFLOW_PERF_ENV=isolated ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true pnpm perf:smoke
ORDERFLOW_PERF_ENV=isolated ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true pnpm perf:clean
```

See [docs/performance/README.md](./performance/README.md) for dataset seeding, baseline/scaling runners, and invariant checks (`pnpm perf:verify-invariants`).
- **Chaos & reliability verification:** Require `ORDERFLOW_CHAOS_ALLOW=true` alongside `ORDERFLOW_PERF_ENV=isolated` and `ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true`. Run `pnpm chaos:smoke`, `pnpm chaos:infra`, `pnpm chaos:payments`, `pnpm chaos:verify`, `pnpm chaos:endurance`, or `pnpm chaos:backup-drill` exclusively against the isolated Compose stack (see [docs/reliability/chaos-verification-report.md](./reliability/chaos-verification-report.md)).
- **Tests:** use `test/support/in-memory-tracing.ts`, `in-memory-metrics.ts` or `otlp-receiver.ts`; keep telemetry assertions deterministic.


## 8. Frontend Applications

Three Next.js applications share the KAF-derived design system (`packages/ui`) and the generated API client (`packages/api-client`). Architecture overview: [ARCHITECTURE.md](../ARCHITECTURE.md); design system: [docs/frontend/design-system.md](./frontend/design-system.md); capability gaps: [docs/frontend/capability-gaps.md](./frontend/capability-gaps.md).

| Application | Package | Local port | Local HTTPS origin |
|---|---|---|---|
| Storefront | `@app/storefront` | 3101 | https://shop.orderflow.localhost:8443 |
| Merchant Dashboard | `@app/merchant` | 3102 | https://merchant.orderflow.localhost:8443 |
| Platform Admin | `@app/admin` | 3103 | https://admin.orderflow.localhost:8443 |

Each application has its own hostname so that it gets its own host-only `__Host-` session cookie, as in production; different `localhost` ports would share cookies. `*.localhost` names resolve to the loopback address in current browsers, curl and Node.js.

```bash
pnpm infra:dev:up && pnpm dev:api   # PostgreSQL, Redis and the API on :4000
pnpm web:dev                       # the three applications on 3101-3103
pnpm web:edge                      # Caddy HTTPS edge on :8443 (local CA)
```

Copy each `apps/<app>/.env.example` to `.env.local`. The edge uses Caddy's own certificate authority; trust it once with `docker compose -f infra/compose/compose.web.yaml exec edge caddy trust`, or accept the warning. Grafana's local port 3000 stays free.

**Demo data.** `pnpm dev:seed` creates, through the real API, a platform administrator, two merchants with active stores, eight products with stock and a customer (password `OrderFlow-Demo-2026`; accounts `admin@`, `north@`, `harbor@`, `customer@orderflow.test`). Accounts are verified through the captured email links in `apps/api/var/mail`; the only direct database statement promotes the first administrator, which the API cannot do. Re-running it is safe.

**Sandbox payments.** Start the payment simulator with `docker compose --env-file infra/compose/.env.development -f infra/compose/compose.yaml --profile payments up -d payment-sim` and set `PAYMENTS_PROVIDER=simulated` and `PAYMENTS_SIMULATED_URL=http://localhost:4195` in `apps/api/.env`. Payments stay pending until captured through the simulator's control API (`POST /control/intents/capture-by-correlation` with `{ "checkoutId": "…" }`), exactly as a provider would confirm them.

**Client addresses.** The applications forward the browser's address to the API only when the edge token matches, and the API trusts forwarded addresses only from `HTTP_TRUSTED_PROXY_ADDRESSES`. Locally the applications run on the host, so set `HTTP_TRUSTED_PROXY_ADDRESSES=127.0.0.1,::1,::ffff:127.0.0.1`; otherwise every browser shares the loopback address for rate limiting. A spoofed `X-Forwarded-For` from a browser is discarded by the edge either way (tested).

**Production builds.** `pnpm frontend:build && pnpm web:start` serves the three applications from production builds on the same ports, behind the same edge. Use it for acceptance runs: development servers compile routes on first visit and hot-reload the page, which interferes with interaction timing and performance measurements.

**End-to-end tests.** With the API, worker, three apps, edge, seed and simulator running: `pnpm test:web-e2e`. A fast run renders many pages from one address; for local runs set `THROTTLE_LIMIT=1000` in `apps/api/.env` (Better Auth's own limits stay on and are tested). `e2e/acceptance.spec.ts` is the full-stack acceptance flow (merchant onboarding, admin approval, store and product setup, a new customer's cross-store checkout and sandbox payment, and the resulting order, payment and stock in every role's view). It also covers session isolation across hosts, cache isolation when switching accounts, and keyboard use. Tests that publish stores or products archive or suspend them afterwards, so repeated runs keep the seeded catalog visible.

**Backend suites next to the demo.** `pnpm test:integration` and `pnpm test:e2e` set `ORDERFLOW_IGNORE_ENV_FILE=true`, which the API, worker and CLI processes they start inherit, so they never read `apps/api/.env` (`apps/api/src/config/env-files.ts`). They run unchanged next to the demo settings. `pnpm check:openapi-sync` rebuilds `apps/api/dist`; run `pnpm build` again before the multi-process integration tests or restarting the API.

**Full-stack end-to-end runs.** `pnpm e2e:stack:up` starts everything the Playwright suites need from a clean checkout: PostgreSQL, Redis and the payment simulator (Compose), migrations, a full build, the API and worker, the three applications from production builds, the HTTPS edge and the seed data. Missing environment files are copied from the examples, and the demo settings are passed as environment variables, so existing files are not edited. Then run `pnpm test:web-e2e`, and stop everything with `pnpm e2e:stack:down`. Logs go to `.e2e-stack/`; `E2E_SKIP_BUILD=1` reuses existing builds. CI runs the same commands in the `Full-Stack E2E` job.

**Rate limits in browser tests.** Every browser in a run shares one client address, and Better Auth allows three sign-in, sign-up or password-change requests per path until ten seconds pass without one. `e2e/support/auth-pacing.ts` spaces these requests to stay within that budget instead of tripping it; the limits themselves are unchanged and tested (`auth.spec.ts`). Tests that assert no console errors therefore see no 429 responses.

**Brand assets.** The logo lives once in `packages/ui/assets/logo.png`. `scripts/sync-brand-assets.mjs` copies it to `apps/*/public/brand/` as part of each application's `dev` and `build`; do not edit or commit the copies.

Checks: `pnpm test:scripts`, `pnpm frontend:check`, `pnpm architecture:check` (see AGENTS.md).
