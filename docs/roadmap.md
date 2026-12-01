# OrderFlow Engineering Roadmap

## Phase 1 — Backend Foundation (PR Stages 01–12)

| Stage | Area | Status | Notes |
| --- | --- | --- | --- |
| 01 | Monorepo Foundation | Completed | pnpm workspaces, ESM, NestJS 12, TypeScript 6 |
| 02 | Code Quality & CI | Completed | Oxlint (`--type-aware`), Prettier, Vitest, GitHub Actions |
| 03 | Configuration Management | Completed | Fail-fast Zod env configs |
| 04 | HTTP Foundation | Completed | Request ID, Helmet, CORS, CSRF, Zod pipes/serializers, API versioning |
| 05 | Error Handling & Logging | Completed | RFC 9457 Problem Details, Problem Registry, Pino structured logging |
| 06 | Database Infrastructure | Completed | PostgreSQL 17, `pg` Pool, Drizzle ORM, migrations, serializable helper |
| 07 | Redis & Health Checks | Completed | Redis client, global rate limiting, `/api/health/live` & `/api/health/ready` |
| 08 | Authentication | Completed | Better Auth, `__Host-` cookies, email verification, password reset, mail transport |
| 09 | Authorization & Multi-tenancy | Completed | `@repo/authz-policy`, Global/Org RBAC, `@Authorize()`, fail-closed guard, P0 org-creation gate |
| 10 | OpenAPI & API Contracts | Completed | Scalar `/docs`, separated Business/Auth OpenAPI, offline export, drift & `oasdiff` CI |
| 11 | Architecture Enforcement | Completed | `dependency-cruiser`, architecture tests, ADRs, `AGENTS.md`, `ARCHITECTURE.md` |
| 12 | Foundation Verification | Completed | Local Compose, Redis global rate limiting, prod auth/pool/docs hardening, readiness audit |

## Phase 2 — Core Commerce Domain (Post-Foundation)

- **Merchant Onboarding:** Application submission and administrative review provision a draft store, organization, and owner membership in one transaction.
- **Store Management:** Owners publish draft stores. Organization administrators can edit profiles. Platform administrators can suspend and reactivate stores. Public browsing shows active stores.
- **Catalog:** Shared categories, tenant-owned products, USD pricing, and public browsing of active products in active stores.
- **Inventory:** Organization-scoped stock adjustments, quantity checks, operation retries, and immutable movement history.
- **Multi-Store Cart & Checkout:** Single checkout splitting sub-orders per store atomically inside serializable/transactional boundaries.
- **Payments, Fulfillment & Client Apps:** Payment gateway integration, `packages/api-client` (Orval), storefront, merchant dashboard, and admin portal.
