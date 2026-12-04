# AGENTS.md

Instructions for AI coding assistants working in the `order-flow` repository.

## Project Context

- **Product:** OrderFlow — multi-store e-commerce backend (`apps/api`, NestJS 12 API + independent background worker runtime, TypeScript ESM, PostgreSQL 17 + Drizzle ORM, Redis 8 + BullMQ, Better Auth, Zod, OpenAPI/Scalar).
- **Stage:** Full-stack product. Backend: `apps/api`. Frontends (Next.js App Router, React 19, Tailwind CSS v4): `apps/storefront`, `apps/merchant`, `apps/admin`, each deployed independently. Shared packages: `packages/authz-policy`, `packages/ui` (KAF-derived design system), `packages/api-client` (Orval-generated client, transport, Better Auth client). Do not add further shared packages without a documented need. Plan and progress: `docs/frontend/`.
- **Architectural style:** Practical modular monolith. Keep simple modules simple (Controller -> Service -> Repository). Do not impose heavy DDD/CQRS boilerplate unless a module's complexity requires it.

## Non-Negotiable Architecture & Security Rules

1. **Enforce Module Boundaries:**
   - Controllers must never import repositories (`*.repository.ts`), `drizzle-orm`, `pg`, or `src/infrastructure/database/` directly.
   - Modules access other modules via `index.ts`, `*.module.ts`, `*.facade.ts`, `*.contract.ts`, `public/`, `contracts/`, or `events/*.event.ts`. The sole exception is a table declaration importing another module's table for a foreign key.
   - `src/common/`, `src/config/`, and `src/infrastructure/` must never import from `src/modules/` (and `common/` and `config/` must never import from `src/infrastructure/`).
   - Keep Better Auth tables under `src/infrastructure/database/schema/` and module domain tables in `src/modules/<name>/<name>.tables.ts`, composed into Drizzle in `src/database.schema.ts`.
   - `packages/*` must never import from `apps/*`.
   - Production files must never import test files or testing libraries (except `src/openapi/export-openapi.ts` for offline DI overrides).
   - Never introduce circular dependencies.
2. **Fail-Closed Route Security:**
   - Every controller route must declare `@AllowAnonymous()`, `@AuthenticatedOnly()`, or `@Authorize(...)`.
   - Keep `POST /api/webhooks/stripe` excluded narrowly from CSRF only because it authenticates raw request bytes via Stripe HMAC signature verification.
   - Never combine `@AllowAnonymous()` with `@AuthenticatedOnly()` or `@Authorize()`.
   - Organization-scoped endpoints must validate membership against the route `:organizationId` parameter (`AuthorizationGuard`), never trust an `organizationId` from the request body.
   - Merchant approval is the only organization provisioning path. Preserve the Better Auth `canCreateOrganization` permission gate and the hook denying native creation for every platform role.
3. **API Contract Discipline:**
   - Validate request inputs with Zod (`@Body({ schema })`) and serialize outputs with `@SerializeOptions({ schema })` + `@ApiOkResponse` / `@ApiCreatedResponse` / `ApiProblemResponses`.
   - Every error type must map to an RFC 9457 entry in `apps/api/src/modules/problems/problem-registry.ts`.
   - If HTTP routes, schemas, or auth metadata change, regenerate `apps/api/openapi.json` via `pnpm export:openapi`.
4. **Frontend Architecture:**
   - Applications never import each other. `packages/ui` never imports `api-client`, `authz-policy`, Next.js, TanStack Query or Better Auth; `packages/api-client` never imports `ui`. Enforced by `pnpm architecture:check`.
   - Organize each app by business feature: `src/features/<name>/{views,components,hooks,api,schemas,utils}` plus `index.ts`. Create only the folders a feature needs. Outside a feature, import it only through `index.ts` (client-safe) or `server.ts` (server-only reads); app-wide `src/components` and `src/lib` never import features.
   - Route files under `src/app/` stay thin: params, metadata, layouts, loading/error boundaries and server-side orchestration. Feature rendering lives in feature views.
   - Prefer Server Components; add `'use client'` only where interaction needs it. Avoid god components, giant files, duplicated API calls, global state without need, effect-driven data flow and `any`.
5. **Frontend Security & Data Rules:**
   - The API is the only authority for authentication, authorization, prices, totals, stock and state transitions. Client permission checks (`hasGlobalPermission`, `hasOrganizationPermission`) only hide or disable controls.
   - Browsers call only their own origin (`/api/*` proxy); never the API origin directly. No tokens in `localStorage`, `sessionStorage` or readable cookies. Never forward untrusted `X-Forwarded-*` headers.
   - Mutations never retry automatically. Checkout uses one `Idempotency-Key` per attempt and inventory adjustments one `operationId`, reused only for an explicit retry of the same request.
   - Render API errors through the shared RFC 9457 problem model; never show server text for 5xx responses.
   - Never edit generated client code; regenerate it (`pnpm api-client:generate`) in the same PR as `openapi.json` changes.
   - Unsupported capabilities stay out of the UI and are recorded in `docs/frontend/capability-gaps.md`; no placeholder buttons or simulated success.
6. **Design System & Accessibility:**
   - Style everything through the KAF-derived tokens in `packages/ui`; no hard-coded colors, radii, shadows or spacing in app code.
   - English and LTR only; use logical utilities (`ms`/`me`, `ps`/`pe`, `start`/`end`, `text-start`). `pnpm frontend:direction` rejects physical left/right styles.
   - Target WCAG 2.2 AA: visible focus, keyboard operation, labelled controls, reduced-motion support and AA contrast in light and dark themes.
   - Every shared component has Storybook stories for its variants and states; authentication is modal-based (no standalone auth page designs).
7. **Documentation & PR Style:**
   - Keep code comments focused on non-obvious invariants ("why", not "what").
   - Keep PR descriptions and docs direct, factual, and free of filler.

## Verification Checklist Before Finishing Any Task

Run from the repository root:

```bash
pnpm format:check
pnpm typecheck
pnpm lint
pnpm architecture:check
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm db:check
pnpm build
pnpm test
pnpm test:integration
pnpm test:e2e
pnpm check:openapi-sync
pnpm audit --prod
```

If code or formatting changed, run `pnpm format` and `pnpm export:openapi` before committing.

Frontend changes (apps `admin`, `merchant`, `storefront` and packages `ui`, `api-client`) additionally require:

```bash
pnpm test:scripts
pnpm frontend:check        # format, direction, typecheck, lint, unit tests, builds
pnpm architecture:check
```

Run `pnpm frontend:format` before committing frontend changes.
