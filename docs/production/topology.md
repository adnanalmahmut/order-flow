# Production topology

Caddy listens on TCP 80 and 443 and distributes traffic to `api-1` and
`api-2`. No application, data or management port is published by the
application Compose project. The API replicas trust the fixed Caddy address
on the proxy bridge. Keep that address outside the bridge's dynamic allocation
range and choose a subnet compatible with the host's routing. See [proxy and Cloudflare setup](proxy.md).

The API replicas and both workers share PostgreSQL and use separate Redis
instances for application state and BullMQ. Deploy PostgreSQL on an encrypted
private link to a [separate database VPS](database.md), or start the
`database` profile for a private single-host database. Prepare database
roles, run the one-shot migrator, then finish schema grants before starting
the API or workers. The migration service uses a dedicated env file.

The defaults use 12 database connections per API and 8 per worker. At two
replicas each, the total runtime limit is 40. Adjust the application pools
and PostgreSQL role limit together and preserve the operations reserve.
Resource settings in [Compose](../../infra/production/compose.yaml) are
initial values. Measure saturation and disk use with representative traffic.

Both Redis instances enforce `noeviction`, use separate hexadecimal
passwords, and persist an AOF on separate volumes. A capacity error must
fail the request or job instead of silently clearing security state.
Recover queue transport from PostgreSQL outbox, inbox and lease state.
Allow resident-memory headroom for AOF rewrite and reserve disk for
durable Redis and PostgreSQL data.

Mount the Redis password files from `/etc/orderflow/secrets`. Set each file's
owner to UID 999 and mode to 0400. Keep the enclosing directory root-owned
with mode 0700. If Docker remaps container UIDs, use the host UID mapped to 999. Create unique passwords with `openssl rand -hex 32` and set
the matching application Redis and queue Redis URLs in the runtime env file.
Keep `runtime.env` and `migrator.env` mode 0600. Use
`docker compose config --quiet` to validate deployment configuration
because full config rendering includes env-file values.

The private collector accepts OTLP over HTTP and checks its memory budget.
The initial configuration discards received signals. External export needs
an explicit destination and credentials.

## First start

Use the [host instructions](host-bootstrap.md) and complete the
[database role setup](database.md). Copy
[the Compose template](../../infra/production/.env.compose.example) into
a protected environment file and specify both image digests from the same
release. Configure [runtime and migration inputs](runtime.md).
From the deployment directory, validate and start the application.

```bash
docker compose --env-file /etc/orderflow/compose.env config --quiet
docker compose --env-file /etc/orderflow/compose.env up --wait --wait-timeout 120
```

To run PostgreSQL on the same host, pass `--profile database` to Compose
and use `postgres` as the private hostname in the database URLs. Start that
service before bootstrapping roles and running the migrator. The local
database profile publishes no host port.
