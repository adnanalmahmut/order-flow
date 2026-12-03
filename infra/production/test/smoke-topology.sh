#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

export ORDERFLOW_APP_IMAGE="${1:?Provide the production application image}"
export ORDERFLOW_MIGRATOR_IMAGE="${2:?Provide the production migration image}"
export ORDERFLOW_PUBLIC_HOST=api.example.test
export ORDERFLOW_PUBLIC_BIND_IP=127.0.0.1
export ORDERFLOW_TLS_ISSUER=internal
export ORDERFLOW_CLOUDFLARE_MODE=dns-only
export ORDERFLOW_PROXY_SUBNET=172.30.62.0/24
export ORDERFLOW_PROXY_DYNAMIC_RANGE=172.30.62.128/25
export ORDERFLOW_CADDY_PRIVATE_IP=172.30.62.2

umask 077
fixtures=$(mktemp -d)
project="orderflow-topology-ci-$$"
flags=(-p "$project" -f compose.yaml -f test/compose.topology.yaml --profile database)
compose=(docker compose "${flags[@]}")
cleanup() {
  "${compose[@]}" down --timeout 25 >/dev/null || true
  for file in "$fixtures"/*; do
    [[ -f $file ]] && unlink "$file"
  done
  rmdir "$fixtures"
}
trap cleanup EXIT
for name in postgres_admin_password postgres_runtime_password postgres_migrator_password \
  postgres_monitor_password postgres_backup_password app_redis_password queue_redis_password; do
  openssl rand -hex 32 > "$fixtures/$name"
done
openssl rand -hex 32 > "$fixtures/better_auth_secret"
printf 'postgresql://orderflow_runtime:%s@postgres:5432/orderflow\n' \
  "$(<"$fixtures/postgres_runtime_password")" > "$fixtures/database_url"
printf 'postgresql://orderflow_migrator:%s@postgres:5432/orderflow\n' \
  "$(<"$fixtures/postgres_migrator_password")" > "$fixtures/migration_database_url"
printf 're_%s\n' "$(openssl rand -hex 24)" > "$fixtures/resend_api_key"

# The temporary directory is mode 0700. Mounted fixtures serve different container UIDs.
chmod 0444 "$fixtures/postgres_admin_password" "$fixtures/app_redis_password" \
  "$fixtures/queue_redis_password" "$fixtures/database_url" \
  "$fixtures/migration_database_url" "$fixtures/better_auth_secret" "$fixtures/resend_api_key"

export ORDERFLOW_RUNTIME_ENV_FILE="$fixtures/runtime.env"
export ORDERFLOW_BETTER_AUTH_SECRET_FILE="$fixtures/better_auth_secret"
export ORDERFLOW_DATABASE_URL_FILE="$fixtures/database_url"
export ORDERFLOW_MIGRATION_DATABASE_URL_FILE="$fixtures/migration_database_url"
export ORDERFLOW_RESEND_API_KEY_FILE="$fixtures/resend_api_key"
export ORDERFLOW_APP_REDIS_PASSWORD_FILE="$fixtures/app_redis_password"
export ORDERFLOW_QUEUE_REDIS_PASSWORD_FILE="$fixtures/queue_redis_password"
export POSTGRES_ADMIN_PASSWORD_FILE="$fixtures/postgres_admin_password"

cat <<'ENV' > "$ORDERFLOW_RUNTIME_ENV_FILE"
NODE_ENV=production
APP_URL=https://api.example.test
BETTER_AUTH_URL=https://api.example.test
TRUSTED_ORIGINS=https://api.example.test
REDIS_URL=redis://app-redis:6379
QUEUE_REDIS_URL=redis://queue-redis:6379
PAYMENTS_PROVIDER=disabled
MAIL_TRANSPORT=resend
MAIL_FROM=mail@example.test
OTEL_SDK_DISABLED=false
OTEL_EXPORTER_OTLP_ENDPOINT=http://collector:4318
ENV

docker compose -p "$project" -f compose.yaml --profile database config --format json |
  node --input-type=module -e '
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    const rendered = readFileSync(0, "utf8");
    for (const key of ["ORDERFLOW_BETTER_AUTH_SECRET_FILE", "ORDERFLOW_DATABASE_URL_FILE",
      "ORDERFLOW_MIGRATION_DATABASE_URL_FILE", "ORDERFLOW_RESEND_API_KEY_FILE",
      "ORDERFLOW_APP_REDIS_PASSWORD_FILE", "ORDERFLOW_QUEUE_REDIS_PASSWORD_FILE"]) {
      assert.ok(!rendered.includes(readFileSync(process.env[key], "utf8").trim()),
        "Compose rendering must omit mounted secret values");
    }
    const { services } = JSON.parse(rendered);
    assert.deepEqual(Object.keys(services).filter((name) => services[name].ports?.length), ["caddy"]);
    assert.deepEqual(services.caddy.ports.map((port) => port.target).sort((a,b) => a-b), [80,443]);
  '
"${compose[@]}" config --quiet
"${compose[@]}" up --wait --wait-timeout 90 postgres app-redis queue-redis
bash database/bootstrap.sh prepare "$fixtures" -- "${flags[@]}"
"${compose[@]}" run --rm --no-deps migrate
bash database/bootstrap.sh finish "$fixtures" -- "${flags[@]}"
"${compose[@]}" up --wait --wait-timeout 90 api-1 api-2 worker-1 worker-2 caddy collector
echo 'Restricted database, Redis, collector, APIs and workers started'

"${compose[@]}" exec -T app-redis sh -ec '
  export REDISCLI_AUTH=$(cat /run/secrets/redis_password)
  test "$(redis-cli --raw ping)" = PONG
  test "$(redis-cli --raw -h queue-redis ping 2>/dev/null)" != PONG
'
for service in app-redis queue-redis; do
  "${compose[@]}" exec -T "$service" sh -ec '
    export REDISCLI_AUTH=$(cat /run/secrets/redis_password)
    test "$(redis-cli --raw config get maxmemory-policy | tail -1)" = noeviction
  '
done

"${compose[@]}" exec -T api-2 node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import pg from 'pg';
import { loadSecretFile } from './secret-files.mjs';

loadSecretFile(process.env, 'DATABASE_URL');
const db = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 2500 });
await db.connect();
try {
  const { rows: [role] } = await db.query(`
    SELECT current_user AS name, rolsuper AS superuser,
           has_schema_privilege(current_user, 'public', 'CREATE') AS create_public,
           has_schema_privilege(current_user, 'drizzle', 'USAGE') AS read_journal
    FROM pg_roles WHERE rolname = current_user`);
  assert.deepEqual(role, {
    name: 'orderflow_runtime',
    superuser: false,
    create_public: false,
    read_journal: false,
  });

  const eventId = randomUUID();
  const checkoutId = randomUUID();
  const payload = {
    checkoutId,
    customerUserId: randomUUID(),
    reservationExpiresAt: new Date().toISOString(),
    totalAmountMinor: 100,
    currency: 'USD',
  };
  // A missing checkout is a successful no-op; this exercises the real relay and consumer.
  await db.query(`
    WITH published AS (
      INSERT INTO outbox_events (id, event_type, aggregate_type, aggregate_id, payload)
      VALUES ($1, 'checkout.created.v1', 'checkout', $2, $3::jsonb) RETURNING id
    )
    INSERT INTO outbox_deliveries (id, event_id, consumer, queue_name)
    SELECT $4, id, 'checkout.expiration', 'checkout-processing' FROM published
  `, [eventId, checkoutId, payload, randomUUID()]);

  let processed = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    const { rows } = await db.query(`
      SELECT 1 FROM outbox_deliveries d JOIN inbox_messages i ON i.delivery_id = d.id
      WHERE d.event_id = $1 AND d.state = 'completed'
    `, [eventId]);
    if (rows.length === 1) {
      processed = true;
      break;
    }
    await setTimeout(1000);
  }
  assert.ok(processed, 'worker committed the outbox delivery and its inbox row');
} finally {
  await db.end();
}
JS

for attempt in {1..30}; do
  if "${compose[@]}" exec -T caddy test -s /data/caddy/pki/authorities/local/root.crt; then
    break
  fi
  [[ $attempt != 30 ]] || { echo 'Caddy local CA did not start' >&2; exit 1; }
  sleep 1
done
"${compose[@]}" exec -T caddy cat /data/caddy/pki/authorities/local/root.crt |
  "${compose[@]}" exec -T api-2 sh -c 'cat > /tmp/topology-caddy-ca.crt'
tls_client=( "${compose[@]}" exec -T -e NODE_EXTRA_CA_CERTS=/tmp/topology-caddy-ca.crt api-2 )
password=$(openssl rand -hex 24)
"${tls_client[@]}" node --input-type=module <<'JS'
import assert from 'node:assert/strict';
for (let i = 0; i < 6; i++) {
  const response = await fetch('https://api.example.test/api/v1', {
    headers: { 'x-request-id': `topology-replica-${i}` },
    signal: AbortSignal.timeout(3500),
  });
  assert.equal(response.status, 200, 'HTTPS API request');
  await response.arrayBuffer();
}
const health = await fetch('http://collector:13133', { signal: AbortSignal.timeout(1500) });
assert.equal(health.status, 200, 'private collector health');
JS
for service in api-1 api-2; do
  "${compose[@]}" logs --no-color "$service" | grep -F 'topology-replica-' >/dev/null
done

"${compose[@]}" exec -T -e NODE_EXTRA_CA_CERTS=/tmp/topology-caddy-ca.crt \
  -e "REHEARSAL_LOGIN_PASSWORD=$password" api-2 node --input-type=module <<'JS'
import assert from 'node:assert/strict';
const response = await fetch('https://api.example.test/api/auth/sign-up/email', {
  method: 'POST',
  headers: { 'content-type': 'application/json', origin: 'https://api.example.test' },
  body: JSON.stringify({
    name: 'Topology Rehearsal',
    email: 'rehearsal@example.test',
    password: process.env.REHEARSAL_LOGIN_PASSWORD,
  }),
  signal: AbortSignal.timeout(5500),
});
assert.equal(response.status, 200, 'sign-up with restricted runtime role');
JS
"${compose[@]}" exec -T --user postgres postgres psql -X -v ON_ERROR_STOP=1 -U postgres -d orderflow >/dev/null <<'SQL'
UPDATE auth."user" SET email_verified = true WHERE email = 'rehearsal@example.test';
SQL
"${compose[@]}" exec -T -e NODE_EXTRA_CA_CERTS=/tmp/topology-caddy-ca.crt \
  -e "REHEARSAL_LOGIN_PASSWORD=$password" api-2 node --input-type=module <<'JS'
import assert from 'node:assert/strict';
const response = await fetch('https://api.example.test/api/auth/sign-in/email', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    origin: 'https://api.example.test',
    'x-forwarded-proto': 'http',
    'x-forwarded-host': 'untrusted.example.test',
    'x-forwarded-for': '192.0.2.22',
  },
  body: JSON.stringify({
    email: 'rehearsal@example.test',
    password: process.env.REHEARSAL_LOGIN_PASSWORD,
  }),
  signal: AbortSignal.timeout(5500),
});
assert.equal(response.status, 200, 'sign-in through Caddy');
const cookie = response.headers.getSetCookie().find((value) => value.startsWith('__Host-'));
assert.ok(cookie, 'host-prefixed cookie');
assert.ok(/; Secure(?:;|$)/i.test(cookie), 'secure cookie');
assert.ok(/; HttpOnly(?:;|$)/i.test(cookie), 'HTTP-only cookie');
assert.ok(/; Path=\/(?:;|$)/i.test(cookie), 'root-scoped cookie');
assert.ok(!/; Domain=/i.test(cookie), 'host-only cookie');
JS

"${compose[@]}" stop api-1
"${tls_client[@]}" node --input-type=module <<'JS'
import { setTimeout } from 'node:timers/promises';
for (let attempt = 0; attempt < 20; attempt++) {
  try {
    const response = await fetch('https://api.example.test/api/health/ready', {
      signal: AbortSignal.timeout(1500),
    });
    if (response.ok) process.exit(0);
  } catch {}
  await setTimeout(500);
}
throw new Error('Caddy did not route to the healthy replica');
JS
"${compose[@]}" up --wait --wait-timeout 60 --no-deps --force-recreate api-1
for attempt in {1..20}; do
  "${tls_client[@]}" node --input-type=module <<'JS'
const response = await fetch('https://api.example.test/api/v1', {
  headers: { 'x-request-id': 'topology-rejoined-replica' },
  signal: AbortSignal.timeout(3500),
});
if (!response.ok) process.exitCode = 1;
await response.arrayBuffer();
JS
  if "${compose[@]}" logs --no-color api-1 | grep -F 'topology-rejoined-replica' >/dev/null; then
    break
  fi
  [[ $attempt != 20 ]] || { echo 'The recreated API did not rejoin Caddy routing' >&2; exit 1; }
  sleep 0.5
done
# Telemetry is best-effort: losing the Collector must not affect request serving.
"${compose[@]}" stop collector
"${tls_client[@]}" node --input-type=module <<'JS'
import assert from 'node:assert/strict';
for (let i = 0; i < 10; i++) {
  const ready = await fetch('https://api.example.test/api/health/ready', {
    signal: AbortSignal.timeout(3500),
  });
  assert.equal(ready.status, 200, 'readiness without the Collector');
  const response = await fetch('https://api.example.test/api/v1', {
    signal: AbortSignal.timeout(3500),
  });
  assert.equal(response.status, 200, 'API request without the Collector');
  await Promise.all([ready.arrayBuffer(), response.arrayBuffer()]);
}
JS
"${compose[@]}" up --wait --wait-timeout 60 --no-deps collector
echo 'Production topology passed HTTPS/auth, replica routing, separate Redis, telemetry isolation and rolling replacement checks'
