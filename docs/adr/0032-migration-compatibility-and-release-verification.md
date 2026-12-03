# ADR 0032 — Migration compatibility and release verification

## Decision

Classify every migration after a fixed baseline as `compatible` or `breaking`
in a policy file shipped with the migrator. Rolling deployments refuse
breaking migrations; maintenance deployments permit them. Before any rollback,
automatic or manual, the earlier release's migrator lists the migrations it
does not know and the newer release classifies them. Only an all-compatible
result allows old code to start again. Otherwise every API and worker stays
stopped until a forward fix is deployed. Migrations are never reversed and
backups are never restored by the controller.

Treat missing deployment state as unknown, not empty: skip the backup gate only
when the database has no migration history and no application tables, and
offer an operator-only adoption command that records an already-running,
verified release.

Require release revisions to be reachable from `main`. Where GitHub supports
attestations, verify them. Otherwise, verify the requested digest pair against
the manifest of a successful release run in this repository.

## Consequences

Each new migration needs a deliberate compatibility decision, enforced by a
repository test. A failed maintenance deployment after a breaking migration
leaves the application down until an operator deploys a fix. The release-run
check proves which digests this repository's workflow published, not how they
were built; it is weaker than a signed attestation and depends on GitHub's API
and artifact retention (90 days).
