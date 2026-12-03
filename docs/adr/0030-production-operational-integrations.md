# ADR 0030 — Production operational integrations

## Decision

Use protected host files for runtime, migration and provider secrets. Mount
each credential only into services responsible for it. Keep release images,
repository configuration, rendered Compose diagnostics and telemetry free
of credential values.

Take encrypted logical PostgreSQL dumps and maintain encrypted physical
backups and WAL with pgBackRest. Recover into an isolated destination and
hold payment processing pending provider reconciliation and operator approval.
Use an optional S3-compatible repository for offsite backups. Enable external
telemetry through a bounded and curated Collector pipeline.

## Consequences

Routine CI can exercise provider-independent operations with ephemeral
credentials and isolated mail, telemetry and backup fixtures. Public
deployment requires provider configuration and operational verification.
