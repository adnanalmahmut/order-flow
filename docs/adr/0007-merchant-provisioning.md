# ADR 0007: Provision merchant ownership in the application review transaction

## Context

Better Auth 1.7.28 creates organizations through its configured adapter. Its organization creation endpoint accepts no caller-supplied Drizzle transaction.

## Decision

Approval locks the application and reads account eligibility under shared row locks. The authentication infrastructure inserts the organization and its owner membership using the review transaction. The Stores facade creates the draft store with that same transaction. PostgreSQL links the store to the membership including its owner role and links the approved application to its applicant's store. A partial unique index arbitrates concurrent applications.

Native organization creation and owner membership changes are forbidden. Ordinary non-owner membership operations retain their organization permissions.

## Consequences

Better Auth reads the provisioned organization and membership directly. Authentication schema changes require testing the provisioning adapter. Repeated decisions return the original review metadata, and rejected applicants can submit a new application.

The applicant's latest application remains available at `GET /merchant-applications/me`. Its `/history` subroute lists that applicant's submissions. Both history and the administrative list sort by descending creation time and UUID. The cursor is the last returned application ID. A missing or out-of-scope cursor yields an empty page. The administrative list accepts an optional `status` filter.

Approval returns the application, organization ID and a snapshot of the store as provisioned. Retries use the original review metadata, submitted profile and persisted immutable store identity. Newly generated slugs fit 120 characters including the UUID suffix. Existing store URLs retain their original values.
