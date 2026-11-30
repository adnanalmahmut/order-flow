# ADR 0005: API Contracts, Zod Validation, and RFC 9457 Errors

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

OrderFlow will power multiple clients (storefront, merchant portal, admin dashboard). Input validation, response shaping, error payloads, and OpenAPI docs must never drift apart.

## Decision

1. Use **Zod** schemas as the single validation/serialization source via NestJS `StandardSchemaValidationPipe`, `@Body({ schema })`, and `StandardSchemaSerializerInterceptor` (`@SerializeOptions({ schema })`).
2. Standardize all HTTP errors on **RFC 9457 Problem Details** (`application/problem+json`, `ProblemDetailsSchema`) via `AllExceptionsFilter`, documented at `/api/v1/problems` and registered in `problem-registry.ts`.
3. Keep the Business OpenAPI 3.0 contract (`/docs-json`, `apps/api/openapi.json`) separate from Better Auth's native OpenAPI 3.1.1 schema (`/docs-auth-json`), serving both in Scalar at `/docs` with per-response CSP nonces.
4. Export `apps/api/openapi.json` deterministically offline (`pnpm export:openapi` with stubbed DB/Redis) and enforce contract sync (`pnpm check:openapi-sync`) and breaking-change detection (`oasdiff`) in CI.

## Consequences

- Clients can rely on strongly typed, CI-verified OpenAPI schemas without running live services to export contracts.
- Unregistered or inconsistent error statuses are caught before merge.
