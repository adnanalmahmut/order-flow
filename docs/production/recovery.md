# PostgreSQL backup and recovery

Logical backups provide a daily portable recovery point for the `orderflow`
database. Use [physical backup and point-in-time recovery](physical-backup.md)
when the required recovery point falls between daily dumps. Restore on a
separate recovery host whenever possible so the drill does not compete with
production for CPU, disk, or memory.

## Daily encrypted logical backups

Install `age` on the backup host from a maintained package source. Pull the
PostgreSQL 17 client image pinned in [common.sh](../../infra/production/backup/logical/common.sh)
before enabling the timer. Keep the backup job close to the database, over the
authenticated private connection described in [database.md](database.md).
Use PostgreSQL TLS with CA and host verification for managed PostgreSQL.
[PostgreSQL custom archives](https://www.postgresql.org/docs/17/app-pgdump.html) · [age manual](https://filippo.io/age/age.1)

Generate an age identity on a trusted recovery workstation. Store it in
protected off-host recovery storage and make a separate safeguarded copy.
Deploy only the public recipient to the backup host in a root-owned `0600`
file. The ciphertext is decryptable with any configured recipient's private
key. Keep old identities
until their last backup expires.

```bash
umask 077
age-keygen -o orderflow-logical.identity 2>/dev/null
age-keygen -y orderflow-logical.identity > orderflow-logical.recipients
```

Create a root-owned `0700` backup directory, such as
`/var/backups/orderflow/logical`, and keep separate destinations and keys for
production and staging. Store a `0600` libpq password file under
`/etc/orderflow/secrets`. Write a single entry in `host:port:database:user:password`
format with the exact endpoint, `orderflow`, and `orderflow_backup`. Supply
the password from the protected store and escape `:` or `\` in it according to
libpq rules. The PostgreSQL password file and the age identity stay out of
Compose arguments, command lines, and logs. [PostgreSQL password files](https://www.postgresql.org/docs/17/libpq-pgpass.html)

Set `/etc/orderflow/logical-backup.conf` to mode `0600`. This host-network
example assumes the app host's authenticated WireGuard route to PostgreSQL.
For the single-host deployment, use the private Compose database network name
and `postgres` as the host. For managed PostgreSQL, use its private DNS name,
`verify-full`, and `ORDERFLOW_BACKUP_CA_FILE` pointing at the provider CA file.

```ini
ORDERFLOW_BACKUP_DIR=/var/backups/orderflow/logical
ORDERFLOW_BACKUP_HOST=10.77.0.1
ORDERFLOW_BACKUP_NETWORK=host
ORDERFLOW_BACKUP_SSLMODE=disable
ORDERFLOW_BACKUP_PGPASS_FILE=/etc/orderflow/secrets/orderflow-backup.pgpass
ORDERFLOW_BACKUP_RECIPIENTS_FILE=/etc/orderflow/secrets/orderflow-logical.recipients
```

If using node_exporter's textfile collector, set `ORDERFLOW_BACKUP_METRICS_DIR`
to its local directory. The job publishes `orderflow_logical_backup_last_success_timestamp_seconds`
and `orderflow_logical_backup_last_duration_seconds` only after a completed
backup. Alert on missing or older-than-26-hours success data. Install the
service and timer from the protected checkout on the backup host.

```bash
sudo install -d -o root -g root -m 0700 /var/backups/orderflow/logical
cd /srv/orderflow/infra/production/backup/logical
sudo install -m 0644 orderflow-logical-backup.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now orderflow-logical-backup.timer
sudo systemctl start orderflow-logical-backup.service
systemctl list-timers orderflow-logical-backup.timer
```

The timer runs daily at 03:15 UTC and catches up after downtime. The job uses
at most three attempts with a 20-minute dump deadline per attempt. It streams
the custom dump into age and atomically publishes a UTC-named directory with
`orderflow.dump.age` and `manifest.txt`. The manifest records the source
database, PostgreSQL major version, capture time, ciphertext size, and SHA-256
digest. After publishing a new bundle, the job expires completed bundles
older than `ORDERFLOW_BACKUP_RETENTION_DAYS` (default 14). Under the same
backup lock, it also removes interrupted work directories matching its
temporary naming pattern when the directory and each regular backup file
inside are private and older than the retention window.

Replicate completed bundles and their manifests to access-controlled off-host
storage. Copy the pair together, verify the digest after transfer, and follow
at least the same retention there. Monitor off-host copy freshness
independently. The backup role can read database data, so treat the source host
and the off-host artifact repository as trusted inputs to recovery. SHA-256
detects corruption. Age verifies ciphertext integrity and protects contents.

## Isolated logical restore

Use the intended environment's bundle from trusted storage and record the
incident start time, bundle capture time, image revision, and expected loss
window. Copy the bundle and matching offline identity onto the recovery host
with a trusted owner, directory mode `0700`, and file mode `0600`. Preserve
the bundle's UTC directory name.

```bash
sudo bash /srv/orderflow/infra/production/backup/logical/restore.sh \
  /var/backups/orderflow/logical/20261203T031500Z \
  /etc/orderflow/secrets/orderflow-logical.identity
```

The script checks the manifest and authenticates the full ciphertext before
creating a new PostgreSQL 17 container and dedicated volume. It accepts no
target endpoint. The target has `--network none`, no published ports, and a
Unix-socket listener restricted to peer-authenticated `postgres`. It checks
the fresh database identity before restoring in one transaction as
`orderflow_owner`. It replays the [database role grants](database.md) while
keeping every OrderFlow role `NOLOGIN`. It checks recovered constraints,
indexes, inventory, and representative order and payment invariants. On
failure it leaves the target stopped and retains the volume for investigation.
Use a new restore invocation for a retry. [PostgreSQL transactional restore](https://www.postgresql.org/docs/17/app-pgrestore.html)

Record the restore duration, verification results, tested bundle timestamp,
and its dedicated recovery container and volume name. When configured on the
recovery host, the textfile collector receives
`orderflow_logical_restore_last_success_timestamp_seconds` and
`orderflow_logical_restore_last_duration_seconds` after verification. Measure
recovery time through the final business and connectivity checks.

## Payment hold and controlled cutover

Keep public ingress and webhooks in maintenance, worker processes stopped,
and production Redis disconnected throughout recovery. Do not reuse pending
Redis jobs or leases from the lost environment. Keep `PAYMENTS_PROVIDER=disabled`,
`PAYMENTS_RECONCILIATION_ENABLED=false`, `CHECKOUT_EXPIRATION_SWEEP_ENABLED=false`,
and `WORKER_CONSUMERS_ENABLED=false` in any temporary application configuration.

Collect an initial inventory of unresolved work from the isolated database.
The query is read-only and returns aggregate counts.

```bash
sudo docker exec -i --user postgres "$ORDERFLOW_RECOVERY_CONTAINER" \
  psql -X --dbname=orderflow --set=ON_ERROR_STOP=1 --file=- \
  < /srv/orderflow/infra/production/backup/logical/payment-review.sql
```

Review orders, payments, refunds, gateway operations, outbox work, and inbound
event acknowledgments since the chosen recovery point. Provider actions
persist independently of database recovery. Compare unresolved records, expired
leases, and missing acknowledgments with read-only provider evidence for the
expected account. Record discrepancies and review replay safety before any
capture, cancellation, refund, or retry. Keep financial operations on hold
until the incident owner and payment operator sign off on the reconciliation.
[Payment reconciliation runbook](../observability/runbooks/payment-reconciliation.md)

After review, provision a replacement private PostgreSQL service with verified
transport, reviewed configuration, rotated login credentials, and a fresh
Redis namespace. Move the validated data using the replacement service's
approved volume handoff or database promotion procedure. Keep the recovery
container isolated. Reapply the normal role bootstrap only on the replacement,
then verify the runtime, migrator, backup, and monitoring grants. Verify the
API and read-only health checks before enabling customer traffic. Resume
consumers and scheduled financial reconciliation separately after the payment
hold is released and verify the new backups on the replacement.

## Rehearsal

On a disposable Docker host with the pinned PostgreSQL image and the commit's
built migrator, run the rehearsal. It creates an internal source network and
an isolated recovery target. It exercises the restricted backup login,
encrypted archive, restored data and grants, and rejection of a damaged
archive. It reports the measured backup and restore times. Stopped recovery
targets and dedicated volumes remain available for evidence collection.

```bash
ORDERFLOW_REHEARSAL_MIGRATOR_IMAGE=orderflow-migrator:rehearsal \
  bash infra/production/backup/logical/rehearse.sh
```

## Recovery objectives

Proposed objectives for the small single-host deployment, not yet
demonstrated at production scale:

| Objective | Target       | Basis                                                                                                                |
| --------- | ------------ | -------------------------------------------------------------------------------------------------------------------- |
| RPO       | ≤ 15 minutes | WAL archived to pgBackRest with `archive_timeout=60s`; alert when WAL waits longer than 2 minutes                    |
| RTO       | ≤ 2 hours    | Isolated PITR or logical restore, validation, payment reconciliation and cutover by an operator following this guide |

The RPO holds only while archiving succeeds and the repository survives the
incident. Loss of the host and its local repository falls back to the off-host
R2 repository or the last replicated logical bundle. The RTO excludes provider
reconciliation that needs external parties.

Measured on December 3, 2026 with the repository rehearsals on a 4-CPU
workstation and a small synthetic dataset:

| Rehearsal                                      | Measurement                                      |
| ---------------------------------------------- | ------------------------------------------------ |
| Physical PITR, retained commit to archived WAL | 59.6 s (bounded by `archive_timeout`)            |
| Physical PITR, restore start to validated data | 1.4 s                                            |
| Logical backup and isolated restore            | 1–3 s backup, 5–7 s restore including validation |

These timings show the mechanisms work. They do not predict recovery time for
a real database size, disk or network path; measure a restore of the actual
deployment's backup before relying on the RTO.
