# ADR 0007: Provision merchant ownership in the application review transaction

## Context

Better Auth 1.7.28 creates organizations through its configured adapter. Its organization creation endpoint accepts no caller-supplied Drizzle transaction.

## Decision

Approval locks the application and reads account eligibility under shared row locks. The authentication infrastructure inserts the organization and its owner membership using the review transaction. The Stores facade creates the draft store with that same transaction. PostgreSQL links the store to the membership including its owner role and links the approved application to its applicant's store. A partial unique index arbitrates concurrent applications.

Native organization creation and owner membership changes are forbidden. Ordinary non-owner membership operations retain their organization permissions.

## Consequences

Better Auth reads the provisioned organization and membership directly. Authentication schema changes require testing the provisioning adapter. Repeated decisions return the original review metadata, and rejected applicants can submit a new application.
