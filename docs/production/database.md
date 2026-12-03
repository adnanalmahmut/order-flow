# Production PostgreSQL

Run PostgreSQL on the database VPS with the [database Compose file](../../infra/production/database/compose.yaml).
It pins PostgreSQL 17 by digest and persists the cluster in the
`postgres_data` volume. Retain the volume across deployments and record its
name and disk location in the host inventory.

## Private connection

| Host            | WireGuard address | Database access              |
| --------------- | ----------------- | ---------------------------- |
| Database VPS    | `10.77.0.1/32`    | TCP 5432 on this address     |
| Application VPS | `10.77.0.2/32`    | Authenticated WireGuard peer |

Configure `wg0` on both hosts with the other host's /32 in `AllowedIPs`.
Expose only WireGuard UDP (typically 51820) from the application VPS's public
address. Deny inbound public TCP 5432 in the provider firewall. Keep the
host's Docker forwarding policy for TCP 5432 restricted to `wg0` and the
application peer. Docker's published-port forwarding can bypass rules that
only filter the host's input chain. [Docker packet filtering and firewalls](https://docs.docker.com/engine/network/packet-filtering-firewalls/)

The Compose port binding and the [PostgreSQL host rules](../../infra/production/database/pg_hba.wireguard.conf)
enforce the private addresses. If the peer addresses change, update both
files and WireGuard/firewall settings together. Check `ip -4 route get 10.77.0.1`
on the application VPS and `wg show wg0 latest-handshakes` on the database
VPS. WireGuard encrypts and authenticates PostgreSQL traffic between VPSs.
PostgreSQL uses SCRAM-SHA-256 for client authentication. [PostgreSQL 17 password authentication](https://www.postgresql.org/docs/17/auth-password.html)

The single-host Compose `database` profile uses the same PostgreSQL service
definition without a published port. Services on its Compose network use
`postgres:5432` and SCRAM. Traffic in this profile stays on the application host.

## Provision and migrate

Create the secret directory with mode `0700`. Put separate random passwords
in `postgres_admin_password`, `postgres_runtime_password`,
`postgres_migrator_password`, `postgres_backup_password` and
`postgres_monitor_password` with mode `0600`. Generate each with
`openssl rand -hex 32` redirected to its file under `umask 077`.
Compose reads the admin seed from `/etc/orderflow/secrets/postgres_admin_password`
by default. Set `POSTGRES_ADMIN_PASSWORD_FILE` to override the path.

Start the service and provision the roles on the database VPS.

```bash
docker compose -f infra/production/database/compose.yaml up -d --wait postgres
bash infra/production/database/bootstrap.sh prepare /etc/orderflow/secrets -- \
  -f infra/production/database/compose.yaml
```

Set `MIGRATION_DATABASE_URL` in the migrator's protected deployment
configuration to the `orderflow` database at `10.77.0.1:5432` with
`orderflow_migrator` and its password. Run the one-shot migration service from
the application VPS. Once it finishes, apply the remaining grants on the
database VPS before starting the API or workers.

```bash
bash infra/production/database/bootstrap.sh finish /etc/orderflow/secrets -- \
  -f infra/production/database/compose.yaml
```

The first application migration creates `auth`. The finish step applies its
grants and enables backup reads of the Drizzle journal. Future migrations
automatically grant access to new objects in `public` and `auth`. Review the
schema ACLs and owner defaults when introducing another schema. For routine
deployments, run the one-shot migrator before starting the new application
version. Both bootstrap steps are repeatable. The prepare step sets all four
login passwords from the files, so plan client credential changes before
using it for rotation.

Set `DATABASE_URL` in the protected API and worker configuration to the same
database with `orderflow_runtime` and its password. Give the application
processes only that credential. Configure backup and monitoring clients
independently. For the single-host profile, use `postgres:5432` in all client
URLs and pass the application Compose options to the bootstrap helper after
`--`. For the supplied PostgreSQL configurations, use `sslmode=disable` only
on the authenticated WireGuard link or within the single-host private network.
Use `sslmode=verify-full` with the provider CA for external PostgreSQL over TLS.

| Deployment  | Runtime connection example                                                        |
| ----------- | --------------------------------------------------------------------------------- |
| WireGuard   | `postgresql://orderflow_runtime:replace@10.77.0.1:5432/orderflow?sslmode=disable` |
| Single host | `postgresql://orderflow_runtime:replace@postgres:5432/orderflow?sslmode=disable`  |

Use the matching migration identity and password for `MIGRATION_DATABASE_URL`.
For staging, use a dedicated database service or cluster and separate secrets.
The supplied single-host profile uses the database name `orderflow` in each
isolated Compose project.

| PostgreSQL role      | Purpose and grants                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `orderflow_runtime`  | Login for the API and workers. DML on application tables and sequence usage in `public` and `auth`.                                                     |
| `orderflow_migrator` | Separate deployment login. PostgreSQL sets its active role to `orderflow_owner` in the `orderflow` database.                                            |
| `orderflow_owner`    | No-login role that owns application objects and the migration journal.                                                                                  |
| `orderflow_backup`   | Read-only login for database dumps. Reads tables and sequences, including migration history. Restores use a separate administrative workflow.           |
| `orderflow_monitor`  | `pg_monitor` login for metrics, with no application schema grants.                                                                                      |
| `postgres`           | Cluster administration over a Unix socket with peer authentication. The database VPS operator uses `docker compose exec --user postgres postgres psql`. |

## Connection budget

Plan for two API replicas with `DATABASE_POOL_MAX=12` and two workers with
`WORKER_DATABASE_POOL_MAX=8`. The runtime pool budget is
`2 × 12 + 2 × 8 = 40`. Bootstrap enforces that limit on the shared runtime
login. It caps the migrator at two connections, backup at three and
monitoring at two. PostgreSQL reserves five slots for these operations and
three for the local superuser. At `max_connections=64`, nine ordinary
slots remain beyond the role caps.

Recalculate the pool sum before adjusting replica counts or per-process
limits. Set `POSTGRES_MAX_CONNECTIONS` when starting the database and
`POSTGRES_RUNTIME_CONNECTION_LIMIT` when preparing the login roles.
Bootstrap checks the running server's connection limit and leaves at least
eight ordinary slots beyond the role caps. Include any temporary overlap of
old and new replicas in the calculation.

## Database host checks

On the database VPS, check service state, the private binding and the
connection limits.

```bash
docker compose -f infra/production/database/compose.yaml ps
docker compose -f infra/production/database/compose.yaml port postgres 5432
docker compose -f infra/production/database/compose.yaml exec --user postgres postgres \
  psql -X -d orderflow -c \
  "SELECT rolname, rolconnlimit FROM pg_roles WHERE rolname LIKE 'orderflow_%' ORDER BY rolname"
```

Expect `10.77.0.1:5432` and a runtime connection limit of 40 with the
default topology. Verify that a client on the WireGuard peer can connect
with its designated login and that TCP 5432 cannot be reached over the
database VPS's public address. The database health check tests server
readiness. The API readiness check also exercises its runtime credential.
