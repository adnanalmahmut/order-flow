# ADR 0029 — Production Compose topology

## Decision

Deploy two separately named APIs and two workers with distinct application
and queue Redis instances. Publish only Caddy and trust its fixed address for
forwarded metadata. Default to direct HTTPS using Cloudflare DNS-only.
Keep the collector and both Redis instances on private container networks.

Run PostgreSQL over an explicitly encrypted private link, or use the
optional database profile on one host. Separate runtime and migration
identities. Assign the runtime role a connection budget across the replicas.

## Consequences

Each API can be replaced independently while Caddy checks upstream readiness.
Worker availability is observed through a private heartbeat. Redis refuses
writes at its memory limit to protect security state and recoverable queue
operation. Host resources and network addresses remain configurable.
