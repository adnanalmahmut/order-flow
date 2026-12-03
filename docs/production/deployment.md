# Release, deployment and rollback

## Release publication

Pushing a `v*` tag on a commit reachable from `main` runs the
[release workflow](../../.github/workflows/release.yml). It builds the
`orderflow-application` and `orderflow-migrator` images, pushes them to GHCR
under the version tag and `sha-<revision>`, and records their digests. Each
image gets OCI labels (source, revision, version, creation time), an SPDX SBOM,
a Trivy report, and GitHub build provenance and SBOM attestations stored in
the registry. A critical vulnerability with an available fix fails the
release. The `release-<version>` artifact holds `release.json`, the two
digest references to deploy. Pull requests never run this workflow and the
job has the only `packages: write` token.

GitHub stores attestations only for public or organization-owned
repositories. In a private user-owned repository the release skips them,
records `"attested": false` in `release.json`, and the deploy workflow skips
provenance verification; the digests themselves still pin the deployed
content.

New GHCR packages are private. Either make both packages public in the
package settings or give the host a pull-only token as described in the
[secret guide](secrets.md).

## Host deployment controller

[`deploy.sh`](../../infra/production/deploy/deploy.sh) is the only
deployment path. Install it root-owned outside the checkout, because a
deployment updates the checkout:

```sh
sudo install -m 0755 -o root -g root /srv/orderflow/infra/production/deploy/deploy.sh \
  /usr/local/sbin/orderflow-deploy
sudo install -m 0755 -o root -g root /srv/orderflow/infra/production/deploy/orderflow-deploy-ssh \
  /usr/local/sbin/orderflow-deploy-ssh
sudo install -m 0600 -o root -g root /srv/orderflow/infra/production/deploy/deploy.conf.example \
  /etc/orderflow/deploy.conf
```

Edit `/etc/orderflow/deploy.conf`. `ORDERFLOW_DEPLOY_ENVIRONMENT` is the host's
identity; a request for another environment is refused. Set
`ORDERFLOW_COMPOSE_PROFILES=database` on the single-host topology. Leave it
empty when PostgreSQL runs on a separate host; that host runs
`infra/production/database/compose.yaml` and the physical backup jobs. The
controller owns image selection, so leave `ORDERFLOW_APP_IMAGE` and
`ORDERFLOW_MIGRATOR_IMAGE` out of `/etc/orderflow/compose.env`.

`deploy ENVIRONMENT rolling|maintenance APP@sha256 MIGRATOR@sha256` performs:

1. Takes a host lock (`flock`); a concurrent deployment fails after 5 s.
2. Checks the environment identity and that both references are digests
   from the configured repositories.
3. Pulls both images, confirms the pulled digest, and requires both to carry
   the same `org.opencontainers.image.revision`.
4. Fetches and checks out that revision in `/srv/orderflow` and validates the
   rendered Compose configuration.
5. Requires fresh pgBackRest metrics (under 5 minutes old) reporting a healthy
   repository, a full backup newer than `ORDERFLOW_DEPLOY_BACKUP_MAX_AGE_SECONDS`
   (default 26 h) and no WAL waiting longer than 2 minutes. A clean install
   has no data to protect and skips this gate.
6. Runs the migrator once with the dedicated migration role. `status` before
   and `apply` after report applied, available and pending counts. The
   migrator holds a PostgreSQL advisory lock, so a second migrator fails
   instead of running concurrently. A database with migrations unknown to the
   release is refused.
7. Replaces `api-1`, waits for its health check, then probes readiness, the
   API root and the public store listing through Caddy's TLS listener and
   directly on the replica. Then the same for `api-2`. On SIGTERM an API
   reports not-ready for `API_SHUTDOWN_DRAIN_MS` (6 s in production Compose,
   longer than Caddy's 5 s health interval) while still serving, then closes.
   Caddy retries only connection failures, never a request that reached a
   replica.
8. Replaces `worker-1`, then `worker-2`. Compose sends SIGTERM and allows 25 s
   for the worker to finish its jobs and release its leases before the
   replacement starts and passes its heartbeat check.
9. Verifies health of every API, worker and Redis service and the Collector
   (a Collector failure is reported but does not fail the deployment).
10. Records the release in `/var/lib/orderflow/deploy/current`, keeps the
    prior one in `previous`, and appends to `history.log`.

`maintenance` stops both workers and APIs before migrating and starts the new
release afterwards. Caddy returns errors while the APIs are down; schedule it.

### Migration compatibility

Rolling replacement runs old and new application code against the new
schema. A rolling release may only add schema (expand): new tables, nullable
or defaulted columns, new indexes built concurrently, new enum values not yet
written. Removing or renaming anything the previous release reads (contract)
ships in a later release, after no deployed code uses it. A release that
cannot meet this uses `maintenance`. Migrations are never reversed by the
tooling; a backward-incompatible schema change needs a forward fix.

## Failure and rollback

Any failure after replacement starts stops further replacement, stores
`docker compose ps` and the last 300 log lines of each application service in
`/var/lib/orderflow/deploy/failures/<UTC time>/`, and returns the replaced
services to the recorded current release, re-running the probes. The result is
written to `history.log` and the command exits non-zero. The database is not
restored: an application rollback never replaces data.

`rollback ENVIRONMENT` returns every application service to the `previous`
release. It first asks the previous release's migrator for the schema state
and refuses if that release does not know an applied migration.

Restoring PostgreSQL from backup is a separate, approved recovery procedure
([recovery](recovery.md)).

## GitHub deployment workflow

The [deploy workflow](../../.github/workflows/deploy.yml) is manually
dispatched from `main` with an environment, strategy and the two digests from
`release.json`. It runs one deployment per environment at a time without
cancelling a running one, verifies both images' GitHub provenance from this
repository's release workflow, and connects over SSH with a pinned host key.
Configure in each GitHub environment:

| Name                           | Kind     | Contents                                     |
| ------------------------------ | -------- | -------------------------------------------- |
| `ORDERFLOW_DEPLOY_HOST`        | variable | Host name or address                         |
| `ORDERFLOW_DEPLOY_KNOWN_HOSTS` | secret   | `known_hosts` line verified over the console |
| `ORDERFLOW_DEPLOY_SSH_KEY`     | secret   | Ed25519 private key for `orderflow-deploy`   |

Require reviewers on the `production` environment so its secrets are released
only to approved runs. On the host, install the public key for the
unprivileged `orderflow-deploy` user in a root-managed `AuthorizedKeysFile`
([host bootstrap](host-bootstrap.md)) with:

```text
restrict,command="/usr/local/sbin/orderflow-deploy-ssh" ssh-ed25519 AAAA... orderflow-deploy
```

and allow exactly the controller through sudo in `/etc/sudoers.d/orderflow-deploy`:

```text
orderflow-deploy ALL=(root) NOPASSWD: /usr/local/sbin/orderflow-deploy
```

The forced command accepts only `deploy`, `rollback` and `status` with
digest references and passes them as separate arguments. Restrict the key by
source address when the runner egress is stable.

## Rehearsal

```sh
bash infra/production/test/smoke-deployment.sh orderflow-application:ci orderflow-migrator:ci
```

Build both images from the checked-out commit first. The rehearsal serves
them by digest from a disposable local registry and exercises: a clean
install of a "previous" release (a relabelled image with its own digest);
populating data; refusal on missing or stale backup metrics, the wrong
environment, a mutable tag, a held deployment lock and a held migration lock;
a rolling upgrade under continuous HTTPS traffic; a candidate that crashes on
start, with automatic rollback; and a manual rollback. Both releases share
one schema, so it does not exercise a schema change between releases.
