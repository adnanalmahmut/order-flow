# ADR 0004: Authentication and Multi-Tenant Authorization

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

OrderFlow serves customers, store staff (`owner`, `admin`, `member`), and platform operators (`super_admin`, `admin`). Tenant isolation bugs, privilege escalation, or unauthenticated routes must be prevented systematically.

## Decision

1. Use **Better Auth** (`createAuth`) backed by PostgreSQL (Drizzle adapter) and Redis-backed auth rate limiting (`authRateLimitStorage`), issuing `__Host-`-prefixed secure HTTP-only cookies by default.
2. Centralize RBAC permission statements and role definitions (`global` and `organization`) in `@repo/authz-policy` (`packages/authz-policy/`), shared cleanly between Better Auth plugins and NestJS authorization guards.
3. Require every controller route to declare one explicit access policy: `@AllowAnonymous()`, `@AuthenticatedOnly()`, or `@Authorize({ scope, permissions })`, audited statically in CI by `route-access.spec.ts`.
4. Enforce **fail-closed** runtime checks in `AuthorizationGuard`: reject conflicting `@AllowAnonymous()` + `@Authorize()` policies, verify organization membership from PostgreSQL against the `:organizationId` route parameter (never request bodies), and restrict Better Auth direct organization creation via `canCreateOrganization` (`organization:create`).

## Consequences

- Unclassified routes and tenant scope mismatches fail cleanly (`403`/`500`) without leaking internal details.
- Self-service merchant onboarding will go through an explicit approval workflow rather than toggling Better Auth public org creation.
