#!/usr/bin/env bash
# Rehearses the host deployment controller against a disposable single-host
# topology: clean install, populated rolling upgrade, migration and deployment
# serialization, the backup gate, a failing candidate with automatic rollback,
# and a manual rollback. Images are served by digest from a local registry.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
repo_root=$(cd "$here/../.." && pwd)
candidate_app=${1:?Provide the candidate application image}
candidate_migrator=${2:?Provide the candidate migration image}
registry_image='registry:3.0.0@sha256:6c5666b861f3505b116bb9aa9b25175e71210414bd010d92035ff64018f9457e'
revision=$(git -C "$repo_root" rev-parse HEAD)
[[ "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$candidate_app")" == "$revision" ]] ||
  { echo 'Build the candidate images from the checked-out revision' >&2; exit 1; }
[[ -z "$(git -C "$repo_root" status --porcelain --untracked-files=no -- infra/production)" ]] ||
  { echo 'Commit the deployment assets before rehearsing them' >&2; exit 1; }

umask 077
work=$(mktemp -d)
project="orderflow-deploy-ci-$$"
registry="orderflow-registry-$$"
export COMPOSE_PROJECT_NAME=$project
rehearsal_compose() {
  docker compose --env-file "$work/compose.env" -f "$work/checkout/infra/production/compose.yaml" \
    -f "$work/checkout/infra/production/test/compose.topology.yaml" \
    -f "$work/checkout/infra/production/test/compose.deployment.yaml" --profile database "$@"
}
cleanup() {
  local status=$?
  if (( status != 0 )) && [[ -f "$work/compose.env" ]]; then
    echo "Rehearsal failed (exit $status); recent service state:" >&2
    rehearsal_compose ps --all >&2 || true
    rehearsal_compose logs --no-color --tail 25 >&2 || true
  fi
  if [[ "${ORDERFLOW_REHEARSAL_KEEP:-}" == 1 ]]; then
    echo "Kept rehearsal project $project and $work for inspection" >&2
    return
  fi
  [[ ! -f "$work/compose.env" ]] || rehearsal_compose down --timeout 25 >/dev/null 2>&1 || true
  docker rm -f "$registry" >/dev/null 2>&1 || true
  # Caddy writes its data as root; remove it from inside a container.
  [[ ! -d "$work/caddy" ]] || docker run --rm --entrypoint rm -v "$work/caddy:/data" \
    "$registry_image" -rf /data/caddy >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
trap 'printf "Deployment rehearsal failed at line %s\n" "$LINENO" >&2' ERR

docker run -d --name "$registry" -p 127.0.0.1::5000 "$registry_image" >/dev/null
registry_port=$(docker port "$registry" 5000/tcp | head -1 | sed 's/.*://')
repo="localhost:$registry_port/rehearsal"
for _ in {1..20}; do
  curl -fsS "http://127.0.0.1:$registry_port/v2/" >/dev/null 2>&1 && break
  sleep 0.5
done
publish() {
  # Prints the digest reference of a pushed image.
  local source=$1 target=$2
  docker tag "$source" "$target" && docker push --quiet "$target" >/dev/null
  docker image inspect --format '{{join .RepoDigests "\n"}}' "$target" | grep -F "${target%:*}@" | head -1
}
variant() {
  # A distinct digest from the same revision: stands in for an earlier release.
  local base=$1 tag=$2 extra=${3:-}
  printf 'FROM %s\nLABEL io.orderflow.rehearsal=%s\n%s\n' "$base" "$tag" "$extra" |
    docker build --quiet -t "$tag" - >/dev/null
}
variant "$candidate_app" orderflow-rehearsal-app:previous
variant "$candidate_migrator" orderflow-rehearsal-migrator:previous
variant "$candidate_app" orderflow-rehearsal-app:broken \
  'ENTRYPOINT ["/sbin/tini", "--", "node", "-e", "process.exit(1)"]'
previous_app=$(publish orderflow-rehearsal-app:previous "$repo/orderflow-application:previous")
previous_migrator=$(publish orderflow-rehearsal-migrator:previous "$repo/orderflow-migrator:previous")
next_app=$(publish "$candidate_app" "$repo/orderflow-application:candidate")
next_migrator=$(publish "$candidate_migrator" "$repo/orderflow-migrator:candidate")
broken_app=$(publish orderflow-rehearsal-app:broken "$repo/orderflow-application:broken")

# The deployment checkout: an independent clone at the release revision.
# Mounted configuration must stay readable by container users, as in /srv/orderflow.
(
  umask 022
  git clone --quiet --shared --no-checkout "$repo_root" "$work/checkout"
  git -C "$work/checkout" -c advice.detachedHead=false checkout --quiet --detach "$revision"
)
chmod 0755 "$work"

fixtures="$work/secrets"
install -d "$fixtures" "$work/state" "$work/caddy/caddy/pki/authorities/local"
for name in postgres_admin_password postgres_runtime_password postgres_migrator_password \
  postgres_monitor_password postgres_backup_password app_redis_password queue_redis_password \
  better_auth_secret; do
  openssl rand -hex 32 > "$fixtures/$name"
done
printf 'postgresql://orderflow_runtime:%s@postgres:5432/orderflow\n' "$(<"$fixtures/postgres_runtime_password")" > "$fixtures/database_url"
printf 'postgresql://orderflow_migrator:%s@postgres:5432/orderflow\n' "$(<"$fixtures/postgres_migrator_password")" > "$fixtures/migration_database_url"
printf 're_%s\n' "$(openssl rand -hex 24)" > "$fixtures/resend_api_key"
# Mounted fixtures serve containers running as different UIDs. Role passwords
# read only by the bootstrap script stay private, as it requires.
chmod 0444 "$fixtures/postgres_admin_password" "$fixtures/app_redis_password" \
  "$fixtures/queue_redis_password" "$fixtures/database_url" \
  "$fixtures/migration_database_url" "$fixtures/better_auth_secret" "$fixtures/resend_api_key"

ca="$work/caddy/caddy/pki/authorities/local"
# Caddy requires the root to outlive its seven-day intermediate.
openssl ecparam -name prime256v1 -genkey -noout -out "$ca/root.key" 2>/dev/null
openssl req -x509 -new -key "$ca/root.key" -sha256 -days 30 -subj '/CN=OrderFlow Rehearsal Root' \
  -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign \
  -out "$ca/root.crt" 2>/dev/null
# Caddy runs without DAC_OVERRIDE and must create its intermediate CA here.
find "$work/caddy" -type d -exec chmod 0777 {} +
chmod 0644 "$ca/root.key" "$ca/root.crt"

https_port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
cat > "$work/runtime.env" <<'ENV'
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
chmod 0644 "$work/runtime.env"
cat > "$work/compose.env" <<ENV
ORDERFLOW_PUBLIC_HOST=api.example.test
ORDERFLOW_PUBLIC_BIND_IP=127.0.0.1
ORDERFLOW_TLS_ISSUER=internal
ORDERFLOW_CLOUDFLARE_MODE=dns-only
ORDERFLOW_PROXY_SUBNET=172.30.64.0/24
ORDERFLOW_PROXY_DYNAMIC_RANGE=172.30.64.128/25
ORDERFLOW_CADDY_PRIVATE_IP=172.30.64.2
ORDERFLOW_RUNTIME_ENV_FILE=$work/runtime.env
ORDERFLOW_BETTER_AUTH_SECRET_FILE=$fixtures/better_auth_secret
ORDERFLOW_DATABASE_URL_FILE=$fixtures/database_url
ORDERFLOW_MIGRATION_DATABASE_URL_FILE=$fixtures/migration_database_url
ORDERFLOW_RESEND_API_KEY_FILE=$fixtures/resend_api_key
ORDERFLOW_APP_REDIS_PASSWORD_FILE=$fixtures/app_redis_password
ORDERFLOW_QUEUE_REDIS_PASSWORD_FILE=$fixtures/queue_redis_password
POSTGRES_ADMIN_PASSWORD_FILE=$fixtures/postgres_admin_password
ORDERFLOW_REHEARSAL_HTTPS_PORT=$https_port
ORDERFLOW_REHEARSAL_CADDY_DATA=$work/caddy
ENV
metrics="$work/orderflow_pgbackrest.prom"
cat > "$work/deploy.conf" <<CONF
ORDERFLOW_DEPLOY_ENVIRONMENT=rehearsal
ORDERFLOW_DEPLOY_ROOT=$work/checkout
ORDERFLOW_DEPLOY_STATE_DIR=$work/state
ORDERFLOW_COMPOSE_ENV_FILE=$work/compose.env
ORDERFLOW_COMPOSE_EXTRA_FILES="test/compose.topology.yaml test/compose.deployment.yaml"
ORDERFLOW_COMPOSE_PROFILES=database
ORDERFLOW_APP_REPOSITORY=$repo/orderflow-application
ORDERFLOW_MIGRATOR_REPOSITORY=$repo/orderflow-migrator
ORDERFLOW_DEPLOY_PUBLIC_HOST=api.example.test
ORDERFLOW_DEPLOY_PROBE_PORT=$https_port
ORDERFLOW_DEPLOY_PROBE_CA_FILE=$ca/root.crt
ORDERFLOW_DEPLOY_FETCH_SOURCE=false
ORDERFLOW_DEPLOY_BACKUP_METRICS_FILE=$metrics
ORDERFLOW_DEPLOY_WAIT_TIMEOUT_SECONDS=90
CONF
chmod 0600 "$work/deploy.conf"
export ORDERFLOW_DEPLOY_CONFIG="$work/deploy.conf"
controller=(bash "$here/deploy/deploy.sh")
# Manual Compose calls in this script see the release the controller recorded.
export ORDERFLOW_APP_IMAGE=$previous_app ORDERFLOW_MIGRATOR_IMAGE=$previous_migrator
healthy_backup() {
  printf '%s\n' 'orderflow_pgbackrest_repository_healthy{repository="1"} 1' \
    'orderflow_pgbackrest_backup_age_seconds{repository="1"} 600' \
    'orderflow_postgres_wal_archive_oldest_pending_seconds 0' \
    'orderflow_pgbackrest_metrics_collection_success 1' > "$metrics"
}
image_of() { docker inspect --format '{{.Config.Image}}' "$(rehearsal_compose ps -q "$1")"; }
expect_images() {
  local image=$1 service
  for service in api-1 api-2 worker-1 worker-2; do
    [[ "$(image_of "$service")" == "$image" ]] || { echo "$service is not on $image" >&2; exit 1; }
  done
}
psql_admin() { rehearsal_compose exec -T --user postgres postgres psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d orderflow "$@"; }
api() {
  curl -sS --max-time 5 --cacert "$ca/root.crt" --resolve "api.example.test:$https_port:127.0.0.1" \
    -H 'origin: https://api.example.test' -H 'content-type: application/json' "$@"
}
expect_status() {
  # expect_status CODE CURL_ARGS... — shows the response when the status differs.
  local expected=$1 status
  shift
  status=$(api -o "$work/response" -w '%{http_code}' "$@") || true
  [[ "$status" == "$expected" ]] && return 0
  printf 'Expected HTTP %s, got %s: %s\n' "$expected" "$status" "$(head -c 300 "$work/response" 2>/dev/null)" >&2
  return 1
}
publish_outbox_event() {
  local id=$1
  psql_admin <<SQL
WITH published AS (
  INSERT INTO outbox_events (id, event_type, aggregate_type, aggregate_id, payload)
  VALUES ('$id', 'checkout.created.v1', 'checkout', gen_random_uuid(),
    jsonb_build_object('checkoutId', gen_random_uuid(), 'customerUserId', gen_random_uuid(),
      -- The event contract expects an ISO 8601 UTC timestamp ending in Z.
      'reservationExpiresAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'totalAmountMinor', 100, 'currency', 'USD')) RETURNING id
)
INSERT INTO outbox_deliveries (id, event_id, consumer, queue_name)
SELECT gen_random_uuid(), id, 'checkout.expiration', 'checkout-processing' FROM published;
SQL
}
outbox_completed() {
  local id=$1
  for _ in {1..30}; do
    [[ "$(psql_admin -c "SELECT count(*) FROM outbox_deliveries d JOIN inbox_messages i ON i.delivery_id = d.id
      WHERE d.event_id = '$id' AND d.state = 'completed'")" == 1 ]] && return 0
    sleep 1
  done
  echo "outbox delivery $id was not processed" >&2
  return 1
}
step() { printf '\n== %s\n' "$*"; }

step 'Clean installation of the previous release'
rehearsal_compose up --detach --wait --wait-timeout 90 postgres
bash "$work/checkout/infra/production/database/bootstrap.sh" prepare "$fixtures" -- \
  --env-file "$work/compose.env" -f "$work/checkout/infra/production/compose.yaml" \
  -f "$work/checkout/infra/production/test/compose.topology.yaml" \
  -f "$work/checkout/infra/production/test/compose.deployment.yaml" --profile database
"${controller[@]}" deploy rehearsal rolling "$previous_app" "$previous_migrator"
expect_images "$previous_app"
[[ "$("${controller[@]}" status | sed -n 's/^app=//p')" == "$previous_app" ]]

step 'Populate data through the previous release'
password=$(openssl rand -hex 24)
expect_status 200 -X POST "https://api.example.test:$https_port/api/auth/sign-up/email" \
  -d "{\"name\":\"Deploy Rehearsal\",\"email\":\"deploy@example.test\",\"password\":\"$password\"}"
psql_admin -c "UPDATE auth.\"user\" SET email_verified = true WHERE email = 'deploy@example.test'"
users_before=$(psql_admin -c 'SELECT count(*) FROM auth."user"')
event_id=$(cat /proc/sys/kernel/random/uuid)
publish_outbox_event "$event_id"
outbox_completed "$event_id"

step 'Deployment preconditions fail closed'
rm -f "$metrics"
if "${controller[@]}" deploy rehearsal rolling "$next_app" "$next_migrator"; then
  echo 'deployment proceeded without backup health' >&2; exit 1
fi
healthy_backup
touch -d '10 minutes ago' "$metrics"
if "${controller[@]}" deploy rehearsal rolling "$next_app" "$next_migrator"; then
  echo 'deployment proceeded with stale backup metrics' >&2; exit 1
fi
healthy_backup
if "${controller[@]}" deploy production rolling "$next_app" "$next_migrator"; then
  echo 'deployment accepted the wrong environment identity' >&2; exit 1
fi
if "${controller[@]}" deploy rehearsal rolling "${next_app%@*}:candidate" "$next_migrator"; then
  echo 'deployment accepted a mutable tag' >&2; exit 1
fi
# Hold the host lock in this shell; closing the descriptor releases it.
exec 8> "$work/state/deploy.lock"
flock 8
if "${controller[@]}" deploy rehearsal rolling "$next_app" "$next_migrator" 8>&-; then
  echo 'concurrent deployment was not serialized' >&2; exit 1
fi
exec 8>&-
# A migrator already holding the database lock blocks a second migration.
psql_admin -c 'SELECT pg_advisory_lock(263741245, 944697), pg_sleep(25)' >/dev/null &
db_lock=$!
sleep 2
if "${controller[@]}" deploy rehearsal rolling "$next_app" "$next_migrator" 2> "$work/db-lock.log"; then
  echo 'migration ran while another migrator held the lock' >&2; exit 1
fi
cat "$work/db-lock.log" >&2
grep -q 'Another OrderFlow migrator holds the database lock' "$work/db-lock.log"
wait "$db_lock" || true
expect_images "$previous_app"
echo 'Backup gate, identity, digest, deployment lock and migration lock refused unsafe deployments'

step 'Rolling upgrade under continuous traffic'
traffic_log="$work/traffic.log"
# Paced requests to the unthrottled liveness route through Caddy. Business
# routes are rate limited per client, which would measure the limiter instead,
# and readiness deliberately fails on a draining replica.
(
  end=$((SECONDS + 600))
  while (( SECONDS < end )) && [[ ! -f "$work/stop-traffic" ]]; do
    printf '%s %s\n' "$(date +%s.%N)" \
      "$(api -o /dev/null -w '%{http_code}' "https://api.example.test:$https_port/api/health/live" 2>/dev/null || true)"
    sleep 0.1
  done
) > "$traffic_log" &
traffic=$!
started=$(date +%s)
"${controller[@]}" deploy rehearsal rolling "$next_app" "$next_migrator"
rolling_seconds=$(( $(date +%s) - started ))
touch "$work/stop-traffic"; wait "$traffic"
total=$(wc -l < "$traffic_log"); failed=$(awk '$2 != 200' "$traffic_log" | wc -l)
# Longest span from the first to the last consecutive failed request.
outage=$(awk '$2 != 200 { if (!start) start = $1; last = $1; next }
  start { if (last - start > max) max = last - start; start = 0 }
  END { if (start && last - start > max) max = last - start; printf "%.1f", max }' "$traffic_log")
expect_images "$next_app"
tail -1 "$work/state/history.log" |
  grep -Eq 'migrations=\{"applied":[1-9][0-9]*,"available":[1-9][0-9]*,"pending":0,"unknown":0\}$'
[[ "$(psql_admin -c 'SELECT count(*) FROM auth."user"')" == "$users_before" ]]
expect_status 200 -X POST "https://api.example.test:$https_port/api/auth/sign-in/email" \
  -d "{\"email\":\"deploy@example.test\",\"password\":\"$password\"}"
event_id=$(cat /proc/sys/kernel/random/uuid)
publish_outbox_event "$event_id"
outbox_completed "$event_id"
statuses=$(awk '$2 != 200 { print ($2 == "" ? "none" : $2) }' "$traffic_log" | sort | uniq -c | xargs)
echo "Rolling upgrade took ${rolling_seconds}s; ${failed} of ${total} requests did not return 200 (${statuses:-none}); longest failure window ${outage}s"

step 'Failing candidate is rolled back automatically'
if "${controller[@]}" deploy rehearsal rolling "$broken_app" "$next_migrator"; then
  echo 'the failing candidate was reported as deployed' >&2; exit 1
fi
expect_images "$next_app"
grep -q "rollback-succeeded candidate=$broken_app" "$work/state/history.log"
compgen -G "$work/state/failures/*/api-1.log" >/dev/null
[[ "$("${controller[@]}" status | sed -n 's/^app=//p')" == "$next_app" ]]
expect_status 200 "https://api.example.test:$https_port/api/v1/stores"
echo 'Failed candidate stopped at the first API replica and was restored; diagnostics preserved'

step 'Manual rollback to the previous release'
"${controller[@]}" rollback rehearsal
expect_images "$previous_app"
expect_status 200 -X POST "https://api.example.test:$https_port/api/auth/sign-in/email" \
  -d "{\"email\":\"deploy@example.test\",\"password\":\"$password\"}"

step 'Exposure and invariants'
published=$(docker ps --filter "label=com.docker.compose.project=$project" --format '{{.Names}} {{.Ports}}' |
  grep -E '(->|:)[0-9]+/tcp' | grep -v -- '-caddy-' || true)
[[ -z "$published" ]] || { echo "unexpected published ports: $published" >&2; exit 1; }
psql_admin <<'SQL'
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM inventory_items i
    LEFT JOIN (SELECT product_id, organization_id, store_id, sum(reserved_quantity) AS quantity
      FROM inventory_reservations WHERE status = 'held' GROUP BY 1, 2, 3) r
      USING (product_id, organization_id, store_id)
    WHERE i.on_hand < 0 OR i.reserved < 0 OR i.reserved > i.on_hand OR i.reserved <> coalesce(r.quantity, 0)
  ) OR EXISTS (
    SELECT FROM payments WHERE collection_status = 'captured'
      AND captured_amount_minor IS DISTINCT FROM expected_amount_minor
  ) OR EXISTS (
    SELECT FROM outbox_deliveries WHERE state = 'dead_lettered'
  ) THEN
    RAISE EXCEPTION 'post-deployment invariant failed';
  END IF;
END $$;
SQL
# Performance, chaos and simulator tooling stays outside release images.
docker run --rm --entrypoint sh "$next_app" -c \
  'test ! -e /workspace/infra && test ! -e /workspace/apps/api/test && test ! -e /workspace/apps/api/src'
printf '\nDeployment rehearsal passed: clean install, populated rolling upgrade (%ss, %s/%s non-200, longest failure window %ss), fail-closed preconditions, automatic and manual rollback.\n' \
  "$rolling_seconds" "$failed" "$total" "$outage"
