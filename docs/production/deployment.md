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

`release.json` records the version, revision, both digests, whether GitHub
attestations were stored, and the run ID and attempt that produced it.
GitHub stores attestations only for public or organization-owned
repositories. In a private user-owned repository the release skips them and
records `"attested": false`. Deployments then rely on the release-run check
described under [GitHub deployment workflow](#github-deployment-workflow). That
check establishes which digests this repository's successful release run
published; it is not a cryptographic build attestation.

New GHCR packages are private. Either make both packages public in the
package settings or give the host a pull-only token as described in the
[secret guide](secrets.md).

## Host deployment controller

Install the [controller](../../infra/production/deploy/deploy.sh) and its helpers
as one root-owned bundle. The checkout changes during deployment and rollback.
Keep this bundle outside the checkout and update it between deployments.
Install the sample configuration only on a new host.

```sh
src=/srv/orderflow/infra/production
dst=/usr/local/lib/orderflow
sudo install -d -m 0755 -o root -g root "$dst/deploy" "$dst/database"
sudo install -m 0755 -o root -g root "$src/deploy/deploy.sh" "$src/deploy/wait-for-https.sh" "$dst/deploy/"
sudo install -m 0755 -o root -g root "$src/database/bootstrap.sh" "$dst/database/"
sudo install -m 0644 -o root -g root "$src/database/finish.sql" "$src/database/prepare.sql" "$dst/database/"
sudo ln -sfn "$dst/deploy/deploy.sh" /usr/local/sbin/orderflow-deploy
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

`deploy ENVIRONMENT rolling|maintenance APP@sha256 MIGRATOR@sha256` performs
the steps below. The strategy is always explicit: `rolling` refuses any
pending migration classified `breaking`; `maintenance` permits it.

1. Takes a host lock (`flock`); a concurrent deployment fails after 5 s.
2. Checks the environment identity and that both references are digests
   from the configured repositories.
3. Pulls both images, confirms the pulled digest, and requires both to carry
   the same `org.opencontainers.image.revision`.
4. Fetches `main` and requires the revision to be reachable from it
   (`ORDERFLOW_DEPLOY_TRUSTED_REF`, default `refs/remotes/origin/main`), then
   checks out that revision in `/srv/orderflow` and validates the rendered
   Compose configuration. The checkout must be a full clone.
5. Requires fresh pgBackRest metrics (under 5 minutes old) reporting a healthy
   repository, a full backup newer than `ORDERFLOW_DEPLOY_BACKUP_MAX_AGE_SECONDS`
   (default 26 h) and no WAL waiting longer than 2 minutes. Only a genuinely
   new installation skips this gate; see [deployment state](#deployment-state).
6. Runs the migrator once with the dedicated migration role. `status` before
   and `apply` after report applied, available, pending, unknown, breaking and
   unclassified counts. The migrator holds a PostgreSQL advisory lock, so a
   second migrator fails instead of running concurrently. A database with
   migrations unknown to the release, or pending migrations without a
   compatibility classification, is refused before anything is applied.
7. Replaces `api-1`, waits for its health check, then probes readiness, the
   API root and the public store listing through Caddy's TLS listener and
   directly on the replica. Then the same for `api-2`. Before probing, it
   waits up to `ORDERFLOW_DEPLOY_TLS_WAIT_SECONDS` (default 180) for the
   public HTTPS readiness URL with full certificate verification, so a first
   installation tolerates certificate issuance; on timeout it reports the last
   TLS or connection error and Caddy's certificate log lines. On SIGTERM an API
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

### Migration compatibility policy

Rolling replacement runs old and new application code against the new
schema. Every migration after the policy baseline must be classified in
[`apps/api/migration-compatibility.json`](../../apps/api/migration-compatibility.json),
and a repository test fails when one is missing:

- `compatible` (expand): the previous release keeps working on the result.
  New tables, nullable or defaulted columns, indexes built concurrently, enum
  values not yet written.
- `breaking` (contract): the previous release may fail. Drops, renames, type
  or constraint changes. Ship it in a later release than the code that stops
  using the object, and deploy it with `maintenance`.

Migrations up to `baseline` predate the first production release and are in
every deployable release. The migrator ships the policy and answers
`classify NAME...` without a database connection.

## Failure and rollback

Any failure after replacement starts stops further replacement and stores
`docker compose ps` and the last 300 log lines of each application service in
`/var/lib/orderflow/deploy/failures/<UTC time>/`. The controller then decides
whether the recorded release may run on the current schema:

- If the recorded release's migrator reports that every migration it does
  not know is classified `compatible` by the candidate, the replaced services
  return to the recorded release and the probes run again. This check runs
  even when the deployment applied nothing, because an earlier failed
  deployment may already have applied a breaking migration.
- Otherwise, including when the recorded release cannot report the schema,
  every API and worker is stopped and left stopped, `rollback-refused` is
  written to `history.log`, and the deployment exits non-zero. Old code,
  including payment-processing workers, is never restarted on a schema it may
  not support. Recover by deploying a forward fix with `maintenance`.

`rollback ENVIRONMENT` applies the same rule before touching anything: the
previous release's migrator lists the migrations it does not know and the
current release classifies them. Any `breaking` or unclassified migration
refuses the rollback.

Migrations are never reversed and backups are never restored by the
controller. Restoring PostgreSQL is a separate, approved recovery procedure
([recovery](recovery.md)).

## Deployment state

`/var/lib/orderflow/deploy/current` records the running release. A missing
record is not proof of an empty database. Without it, `deploy` proceeds only
when there is no other state (`previous`, `rolled-back` or history) and the
candidate migrator reports neither migration history nor application tables.
A malformed record stops the controller.

When state is lost on a populated host, for example after rebuilding the
host's disks from a backup, adopt the release that is actually running:

1. Identify the application and migrator digests from the release manifest
   and confirm `docker compose ps` shows the APIs and workers on that
   application digest.
2. Move any remaining state files aside for investigation.
3. Run, as the operator (the SSH forced command does not offer it):

   ```sh
   sudo /usr/local/sbin/orderflow-deploy adopt production APP@sha256 MIGRATOR@sha256
   ```

`adopt` verifies the release pair, trusted history and checkout, that the
database is exactly at that release's schema (nothing pending or unknown), a
healthy recent backup, and that every API and worker is running that
application digest and healthy. It records the release without changing any
service or data. If the services run something else, restore them to a
verified release manually first.

Restoring PostgreSQL from backup is a separate, approved recovery procedure
([recovery](recovery.md)).

## GitHub deployment workflow

The [deploy workflow](../../.github/workflows/deploy.yml) is manually
dispatched from `main` with an environment, strategy, the two digests from
`release.json`, and the ID of the release run that produced it. It runs one
deployment per environment at a time without cancelling a running one and,
before connecting over SSH with a pinned host key:

- reads the run through the GitHub API and requires the release workflow,
  this repository (not a fork), a `push` or `workflow_dispatch` event and a
  successful conclusion;
- downloads the run's `release.json` and requires its run ID, attempt and
  revision to match the run and both requested digests to equal its pair
  ([verify-release.mjs](../../infra/production/deploy/verify-release.mjs));
- requires the revision to be in `main` history;
- when the repository supports attestations, also verifies both images'
  GitHub provenance.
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
them by digest from a disposable local registry and builds migrator releases
with real schema differences: M1 adds a nullable column (`compatible`), M2 adds
a defaulted column (`compatible`) and M3 drops M1's column (`breaking`). It
exercises:

- clean installation and populated data;
- refusal on missing or stale backup metrics, the wrong environment, a
  mutable tag, a revision outside trusted main, a mixed image pair, a held
  deployment lock and a held migration lock;
- refusal on missing, partial or malformed deployment state, refused and
  successful adoption;
- a rolling upgrade applying M1 under continuous HTTPS traffic;
- a compatible manual rollback that keeps M1;
- a crashing candidate applying M2, rolled back automatically;
- M3 refused under `rolling`; under `maintenance` with a crashing candidate,
  rollback refused and every API and worker left stopped;
- two further failing deployments (rolling, then maintenance) with nothing
  pending, both refusing rollback and keeping every API and worker stopped;
- a forward fix with `maintenance`, then refusal of a manual rollback across M3.
