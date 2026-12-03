# PostgreSQL physical backup and point-in-time recovery

Use pgBackRest when recovery needs to replay WAL up to a time between
logical dumps. The database VPS overlay adds pgBackRest 2.58.0 to the same
pinned PostgreSQL 17 image used by the [production database](database.md).
It preserves the database VPS's WireGuard-only binding.

## Encrypted local repository

Mount a separate disk at `/srv/orderflow/pgbackrest` before launching the
overlay. Use a directory with mode `0700` owned by UID/GID `70:70` (the
container's `postgres` account). Verify the mount with
`mountpoint /srv/orderflow/pgbackrest`. Set `ORDERFLOW_PGBACKREST_REPO_DIR` if
the mount is elsewhere.

Generate the repository passphrase with `openssl rand -base64 48`.
Store it as `/etc/orderflow/secrets/pgbackrest_repo1_cipher_pass` with
mode `0400` and UID/GID `70:70`. Generate it under `umask 077`; set
`ORDERFLOW_PGBACKREST_REPO1_CIPHER_FILE` for a different location. Keep a
copy in the project's secret manager independently of the database VPS.
The wrapper reads the mounted file without passing its value as a process
argument. pgBackRest encrypts the repository before writing backups and
WAL. [pgBackRest repository encryption](https://pgbackrest.org/user-guide.html#repo-encryption)

On the database VPS, schedule a PostgreSQL restart to add the backup
overlay. Build the image explicitly (the overlay has no build path, so it
behaves the same in both Compose projects), then launch it from a checkout of
this repository.

```bash
docker build -t orderflow-postgres-pgbackrest:pg17-2.58.0 infra/production/backup/physical
db=(docker compose -f infra/production/database/compose.yaml \
   -f infra/production/backup/physical/compose.yaml)
"${db[@]}" up -d --no-build --wait postgres
pgbr=("${db[@]}" exec -T --user postgres postgres orderflow-pgbackrest)
"${pgbr[@]}" stanza-create
"${pgbr[@]}" check
"${pgbr[@]}" --repo=1 --type=full backup
"${pgbr[@]}" --repo=1 --output=json info
"${pgbr[@]}" --repo=1 --output=text verify
```

`check` forces a WAL switch and waits up to 120 seconds for the archive.
`info` lists completed backups and archive ranges. `verify` reads the
repository to check backup and WAL integrity. Make the first full backup
and check successful before relying on PITR. Each `archive-push` attempt
has a 45-second deadline, with 5 seconds to terminate. PostgreSQL retains
WAL and retries failures. Monitor `pg_wal` free space during repository
outages. The archive timeout requests a WAL switch after 60 seconds when
there has been WAL activity. [pgBackRest archive and retention settings](https://pgbackrest.org/configuration.html)

The daily job takes a full backup. Each repository keeps a time-based
full backup window, 14 days by default. Set
`ORDERFLOW_PGBACKREST_RETENTION_DAYS` for the local repository and
`ORDERFLOW_PGBACKREST_OFFSITE_RETENTION_DAYS` for R2 in the Compose
environment. Each repository also keeps the WAL needed since the oldest
retained full backup. The restore window grows as backups accumulate.
The local repository covers database-volume loss. Plan for database
VPS loss with an independent off-host repository.

## Single-host topology

When PostgreSQL runs in the application project (`--profile database`), add
the overlay to the deployment controller so every deployment keeps WAL
archiving, and point the backup jobs at that project:

```ini
# /etc/orderflow/deploy.conf
ORDERFLOW_COMPOSE_EXTRA_FILES="backup/physical/compose.yaml"
# /etc/orderflow/compose.env
ORDERFLOW_PGBACKREST_REPO_DIR=/var/lib/orderflow/pgbackrest
# /etc/orderflow/pgbackrest.env (the Compose project name; "production" by default)
ORDERFLOW_POSTGRES_COMPOSE_PROJECT=production
```

On a new host, start PostgreSQL with the overlay, run the
[database role setup](database.md) `prepare` step, then create the stanza
before the first deployment:

```bash
sudo /srv/orderflow/infra/production/backup/physical/run-job.sh stanza
```

After the first deployment, run the `full` and `metrics` jobs once. Later
deployments require their metrics through the controller's backup gate.

## Optional Cloudflare R2 repository

Create a private bucket for this database cluster and give the database
host bucket-scoped S3 Object Read & Write credentials. Set
`ORDERFLOW_PGBACKREST_R2_BUCKET` to its name and
`ORDERFLOW_PGBACKREST_R2_ENDPOINT` to the account's R2 S3 endpoint hostname,
such as `ACCOUNT_ID.r2.cloudflarestorage.com`. The overlay uses region
`auto`, path-style addressing, and TLS verification. [Cloudflare R2 S3 configuration](https://developers.cloudflare.com/r2/get-started/s3/)

Create protected files owned by UID/GID `70:70` with mode `0400` under
`/etc/orderflow/secrets/`. Use a different encryption passphrase from the
local repository.

| File                             | Content                                           |
| -------------------------------- | ------------------------------------------------- |
| `pgbackrest_repo2_cipher_pass`   | A second randomly generated pgBackRest passphrase |
| `pgbackrest_repo2_s3_key`        | The R2 S3 Access Key ID                           |
| `pgbackrest_repo2_s3_key_secret` | The R2 S3 Secret Access Key                       |

Append `-f infra/production/backup/physical/compose.r2.yaml` to the
`db` array (or to `ORDERFLOW_COMPOSE_EXTRA_FILES` on a single host) and
recreate PostgreSQL. The R2 repository settings are part of the image and
apply only when the overlay sets `ORDERFLOW_PGBACKREST_R2=1`.
Run `stanza-create` and `check` again, followed by
`--repo=2 --type=full backup`, `--repo=2 --output=json info` and
`--repo=2 verify`. Check both repositories after enabling the overlay.
pgBackRest manages both repositories' expiry. Avoid setting independent
object expiry rules on database backup prefixes. R2 network and
credentials require verification on the actual deployment.

## Scheduled checks and monitoring

The [timer units](../../infra/production/backup/physical/systemd) assume
the checkout lives at `/srv/orderflow`. Adjust `ExecStart` for a different
location. The jobs find the one running PostgreSQL container by its Compose
labels and run inside it, so they use exactly the volumes, secrets and
repositories it was started with. They refuse to run unless that container
uses the pgBackRest image. The project defaults to `orderflow-database` (the
database VPS); on a single host set `ORDERFLOW_POSTGRES_COMPOSE_PROJECT` in
the root-readable `/etc/orderflow/pgbackrest.env`. `run-job.sh` accepts
`stanza`, `full`, `verify` and `metrics`.

Create the node exporter's textfile directory before enabling the jobs.
Install the template service and three timers in `/etc/systemd/system`,
then run `systemctl daemon-reload` and enable these timers with
`systemctl enable --now`.

| Timer                                | Schedule            |
| ------------------------------------ | ------------------- |
| `orderflow-pgbackrest-full.timer`    | Daily at 01:00 UTC  |
| `orderflow-pgbackrest-verify.timer`  | Sunday at 04:00 UTC |
| `orderflow-pgbackrest-metrics.timer` | Every minute        |

The metrics job writes
`/var/lib/node_exporter/textfile_collector/orderflow_pgbackrest.prom`
atomically. The [monitoring setup](observability.md) keeps the exporter on the
private network. Alert when collection fails or the textfile ages past
three minutes. Also alert when repository health is zero, backup age
exceeds 26 hours, or pending WAL exceeds two minutes of age. A last
archive failure newer than its last success identifies an active archive
error. The last-success time alone can be stale during idle periods.

| Metric                                                          | Meaning                                                          |
| --------------------------------------------------------------- | ---------------------------------------------------------------- |
| `orderflow_pgbackrest_metrics_collection_success`               | The metadata and WAL check ran successfully                      |
| `orderflow_pgbackrest_repository_healthy{repository}`           | The repository reports healthy metadata and a completed backup   |
| `orderflow_pgbackrest_backup_age_seconds{repository}`           | Age of the latest completed backup                               |
| `orderflow_postgres_wal_archive_pending_segments`               | Count of archive status files waiting to be pushed               |
| `orderflow_postgres_wal_archive_oldest_pending_seconds`         | Age of the oldest waiting status file                            |
| `orderflow_postgres_wal_archive_last_success_timestamp_seconds` | Timestamp of the last successful archive push                    |
| `orderflow_postgres_wal_archive_last_failure_timestamp_seconds` | Timestamp of the last failed archive push                        |
| `orderflow_postgres_wal_archive_failed_total`                   | Number of archive failures since PostgreSQL reset its statistics |

## Restore to an isolated recovery instance

Choose an explicit UTC target, timeline and a completed backup whose end
precedes the target. Confirm the selected repository contains WAL after the
target. Mount a fresh, empty PostgreSQL data directory owned by UID/GID
`70:70` with mode `0700`. Use a separate recovery host or a Docker
container without published ports. For a local archive, mount the
repository read-only and use `--network none`. For an off-host restore,
use read-only credentials for the recovery bucket and restrict egress to
its S3 endpoint. The recovery instance must have no route to the live
API, workers or database. Store the recovery data on a different path
from the source's PostgreSQL data.

Mount the repo 1 cipher file at `/run/secrets/pgbackrest_repo1_cipher_pass`.
For R2 recovery, also mount the repo 2 configuration and the
`pgbackrest_repo2_cipher_pass`, `pgbackrest_repo2_s3_key` and
`pgbackrest_repo2_s3_key_secret` files under `/run/secrets`. Use a read-only
R2 recovery identity and set `ORDERFLOW_PGBACKREST_R2=1` in the recovery
container. These mounts are required by the wrapper used for both restore
and WAL retrieval.

Run the following as `postgres`. Set `archive_repo` to the repository
number, `label` to the selected backup's label and `target` to the UTC
cutoff. The command follows the selected backup's timeline.

```bash
orderflow-pgbackrest --repo="$archive_repo" --set="$label" \
  --type=time --target="$target" --target-timeline=current \
  --target-action=promote --archive-mode=off \
  --recovery-option="restore_command=timeout -k 5 45 /usr/local/bin/orderflow-pgbackrest --repo=$archive_repo archive-get %f \"%p\"" \
  restore
```

Start PostgreSQL privately with `archive_mode=off` and an empty
`listen_addresses` to expose only a local Unix socket. Confirm
`pg_is_in_recovery()` returns false and verify the expected database state
at the cutoff, including payment, order and outbox invariants. Preserve
the live source during validation. Recovery timing ends when the restored
data has been checked, before any separate cutover.

## Isolated rehearsal

Build the pinned image with the default tag and run the included local
rehearsal.

```bash
docker build -t orderflow-postgres-pgbackrest:pg17-2.58.0 \
  infra/production/backup/physical
bash infra/production/backup/physical/rehearse.sh
```

The rehearsal requires a local Docker Unix socket. It generates a fresh
encrypted repository and two networkless PostgreSQL instances with
independent data directories. It places one committed marker on either
side of the chosen recovery time, confirms archival, restores into the
fresh target and checks that only the first marker remains. The script
reports time from the retained commit to verified WAL archival and time
from starting recovery to validating the restored data. See
[recovery objectives](recovery.md#recovery-objectives) for measured results.
