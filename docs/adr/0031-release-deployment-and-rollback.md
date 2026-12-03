# ADR 0031 — Release publication, deployment and rollback

## Decision

Publish application and migration images to GHCR only from tags or `main`,
with OCI labels, SBOMs, a critical-vulnerability gate and GitHub provenance
attestations. Deploy by digest only, never by tag.

Deploy through one root-owned host controller reached by a manually dispatched
workflow over SSH with a pinned host key and a forced command. The controller
serializes deployments with a host lock, refuses mismatched environments and
releases, requires recent healthy backups, runs migrations once under the
migrator's database lock, and replaces API replicas and then workers one at a
time behind health and business probes. Rolling releases follow
expand-and-contract migrations; otherwise the release uses maintenance mode.

On failure the controller stops, keeps diagnostics and returns replaced
services to the recorded release. It never reverses migrations or restores
data.

## Consequences

The controller is provider-independent shell over Docker Compose and works for
the single-host and separate-database topologies. A failed candidate costs one
replica's capacity until rollback. Schema changes that break the previous
release need a maintenance window and a forward fix. Deployment requires a
configured GitHub environment and host; none is provisioned by the repository.
