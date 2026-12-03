# Deployment secrets

Keep secret files outside the deployment checkout. Create
`/etc/orderflow/secrets` with owner `root:root` and mode 0700. Use separate
files per environment and keep `/etc/orderflow/runtime.env` for settings.
Compose binds the files into the services that need them. The application
and migrator load them before application startup and report configuration
errors by variable name.

| File                                          | Contents                                                           | Host ownership and mode   |
| --------------------------------------------- | ------------------------------------------------------------------ | ------------------------- |
| `better_auth_secret`                          | Unique authentication secret generated with `openssl rand -hex 32` | UID 1000, mode 0400       |
| `database_url`                                | Full PostgreSQL URL for `orderflow_runtime`                        | UID 1000, mode 0400       |
| `migration_database_url`                      | Full PostgreSQL URL for `orderflow_migrator`                       | UID 1000, mode 0400       |
| `app_redis_password`                          | Unique hexadecimal application Redis password                      | root, GID 1000, mode 0440 |
| `queue_redis_password`                        | Unique hexadecimal queue Redis password                            | root, GID 1000, mode 0440 |
| `resend_api_key`                              | Domain-scoped sending key                                          | UID 1000, mode 0400       |
| `stripe_test_key` and `stripe_webhook_secret` | Optional sandbox key and endpoint signing secret                   | UID 1000, mode 0400       |

UID 1000 is the application and migrator. Redis runs as UID 999 and shares
GID 1000 with the application. The enclosing directory controls host access
to both Redis files. With user namespaces, use the corresponding mapped
host IDs. Generate each Redis password independently with
`openssl rand -hex 32` and use Redis URLs with no embedded credentials in
`runtime.env`. Use the private database URLs documented in the
[database runbook](database.md).

Each application secret file contains one value and may end with a newline.
For direct image use, set its `_FILE` variable to the mounted path. See the
[Compose configuration](../../infra/production/compose.yaml) for the exact
variable names and mount paths. The production Compose example uses Resend.
The application image also supports SES when started with the corresponding
mail configuration and AWS workload identity.

Keep backup credentials, backup encryption and restore identities separate.
[Logical recovery](recovery.md) and [physical backups](physical-backup.md)
document their files and access model. Supply Grafana Cloud credentials
only when enabling [external telemetry](observability.md).
Keep GHCR read credentials in a separate root-owned Docker configuration
directory, mode 0700. Use a pull-only identity and feed its password through
`docker login --password-stdin` from a protected file. Keep Docker config
writes and registry authentication under the host operator's control.

## Rotation

Replace the relevant host file and recreate the affected containers so
they read the new mount. Coordinate credential changes with PostgreSQL,
Redis or the provider. Rotate the database runtime and migration identities
independently. Coordinate Redis server and application replacement during
a maintenance window to avoid mismatched clients.

Rotate the Better Auth secret across all replicas together. This invalidates
existing cookies and outstanding verification or reset links signed with the
old secret. Users must sign in again and request new links. For Stripe,
reattest the replacement test API key and update the signing secret for
the corresponding sandbox endpoint. Keep the old backup decryption identity
available until its backups expire and restore from the new identity is
verified.
