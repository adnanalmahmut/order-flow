# AGENTS.md

Instructions for AI coding assistants working in the `order-flow` repository.

## Project Context

- **Product:** OrderFlow — multi-store e-commerce backend (`apps/api`, NestJS 12 API + independent background worker runtime, TypeScript ESM, PostgreSQL 17 + Drizzle ORM, Redis 8 + BullMQ, Better Auth, Zod, OpenAPI/Scalar).
- **Stage:** Core commerce backend. Do not introduce `apps/web`, `packages/ui`, `packages/api-client`, or Orval unless explicitly requested.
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
4. **Documentation & PR Style:**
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
