#!/usr/bin/env bash
# Rehearses the host deployment controller against a disposable single-host
# topology with real schema differences between releases: clean install,
# deployment-state and trust checks, an additive migration under traffic,
# compatible automatic and manual rollback, a breaking migration that holds the
# application after a failed candidate, a forward fix, and refusal of an unsafe
# rollback. Images are served by digest from a local registry.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
repo_root=$(cd "$here/../.." && pwd)
candidate_app=${1:?Provide the candidate application image}
candidate_migrator=${2:?Provide the candidate migration image}
registry_image='registry:3.0.0@sha256:6c5666b861f3505b116bb9aa9b25175e71210414bd010d92035ff64018f9457e'
pgbackrest_image='orderflow-postgres-pgbackrest:pg17-2.58.0'
docker image inspect "$pgbackrest_image" >/dev/null ||
  { echo "Build $pgbackrest_image from infra/production/backup/physical first" >&2; exit 1; }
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
    -f "$work/checkout/infra/production/test/compose.deployment.yaml" \
    -f "$work/checkout/infra/production/backup/physical/compose.yaml" --profile database "$@"
}
cleanup() {
  local status=$?
  if (( status != 0 )) && [[ -f "$work/compose.env" ]]; then
    echo "Rehearsal failed (exit $status); recent service state:" >&2
    rehearsal_compose ps --all >&2 || true
    rehearsal_compose logs --no-color --tail 25 >&2 || true
    # Diagnostics the controller preserved; expected refusals also leave some.
    local failure
    for failure in "$work"/state/failures/* "$work"/state.saved/failures/*; do
      [[ -d "$failure" ]] || continue
      printf '\n--- controller diagnostics %s\n' "${failure##*/}" >&2
      tail -n 15 "$failure"/worker-*.log "$failure"/api-*.log >&2 2>/dev/null || true
    done
  fi
  if [[ "${ORDERFLOW_REHEARSAL_KEEP:-}" == 1 ]]; then
    echo "Kept rehearsal project $project and $work for inspection" >&2
    return
  fi
  [[ -z "${metrics_refresher:-}" ]] || kill "$metrics_refresher" 2>/dev/null || true
  [[ ! -f "$work/compose.env" ]] || rehearsal_compose down --timeout 25 >/dev/null 2>&1 || true
  docker rm -f "$registry" >/dev/null 2>&1 || true
  # Caddy and pgBackRest write as container users; remove that data from inside a container.
  docker run --rm --entrypoint rm -v "$work:/work" "$registry_image" \
    -rf /work/caddy/caddy /work/pgbackrest >/dev/null 2>&1 || true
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
  # A distinct digest from the same revision: stands in for another release.
  local base=$1 tag=$2 extra=${3:-}
  printf 'FROM %s\nLABEL io.orderflow.rehearsal=%s\n%s\n' "$base" "$tag" "$extra" |
    docker build --quiet -t "$tag" - >/dev/null
}
variant "$candidate_app" orderflow-rehearsal-app:previous
variant "$candidate_app" orderflow-rehearsal-app:forward-fix
variant "$candidate_migrator" orderflow-rehearsal-migrator:previous
variant "$candidate_app" orderflow-rehearsal-app:broken \
  'ENTRYPOINT ["/sbin/tini", "--", "node", "-e", "process.exit(1)"]'
previous_app=$(publish orderflow-rehearsal-app:previous "$repo/orderflow-application:previous")
previous_migrator=$(publish orderflow-rehearsal-migrator:previous "$repo/orderflow-migrator:previous")
next_app=$(publish "$candidate_app" "$repo/orderflow-application:candidate")
next_migrator=$(publish "$candidate_migrator" "$repo/orderflow-migrator:candidate")
fix_app=$(publish orderflow-rehearsal-app:forward-fix "$repo/orderflow-application:forward-fix")
broken_app=$(publish orderflow-rehearsal-app:broken "$repo/orderflow-application:broken")

# Real schema differences between releases. The candidate migrator plus:
# M1 adds a nullable column (compatible), M2 adds a defaulted column
# (compatible), M3 drops M1's column (breaking: a release using it would fail).
m1=20991231000001_rehearsal_add_store_note
m2=20991231000002_rehearsal_add_store_flag
m3=20991231000003_rehearsal_drop_store_note
declare -A rehearsal_sql=(
  [$m1]='ALTER TABLE "stores" ADD COLUMN "rehearsal_note" text;'
  [$m2]='ALTER TABLE "stores" ADD COLUMN "rehearsal_flag" boolean DEFAULT false NOT NULL;'
  [$m3]='ALTER TABLE "stores" DROP COLUMN "rehearsal_note";'
)
schema_variant() {
  # schema_variant TAG NAME=CLASS... builds a migrator release with those migrations.
  local tag=$1 context="$work/variants/$1" spec
  shift
  (
    umask 022
    mkdir -p "$context/drizzle"
    for spec in "$@"; do
      mkdir -p "$context/drizzle/${spec%%=*}"
      printf '%s\n' "${rehearsal_sql[${spec%%=*}]}" > "$context/drizzle/${spec%%=*}/migration.sql"
    done
    node -e '
      const [file, ...specs] = process.argv.slice(1);
      const policy = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
      for (const spec of specs) {
        const [name, compatibility] = spec.split("=");
        policy.migrations[name] = compatibility;
      }
      process.stdout.write(`${JSON.stringify(policy, null, 2)}\n`);
    ' "$repo_root/apps/api/migration-compatibility.json" "$@" > "$context/migration-compatibility.json"
    printf 'FROM %s\nLABEL io.orderflow.rehearsal=%s\nCOPY drizzle/ ./drizzle/\nCOPY migration-compatibility.json ./\n' \
      "$candidate_migrator" "$tag" > "$context/Dockerfile"
  )
  docker build --quiet -t "orderflow-rehearsal-migrator:$tag" "$context" >/dev/null
  publish "orderflow-rehearsal-migrator:$tag" "$repo/orderflow-migrator:$tag"
}
migrator_m1=$(schema_variant m1 "$m1=compatible")
migrator_m12=$(schema_variant m12 "$m1=compatible" "$m2=compatible")
migrator_m123=$(schema_variant m123 "$m1=compatible" "$m2=compatible" "$m3=breaking")

# The deployment checkout: an independent clone at the release revision.
# Mounted configuration must stay readable by container users, as in /srv/orderflow.
(
  umask 022
  git clone --quiet --shared --no-checkout "$repo_root" "$work/checkout"
  git -C "$work/checkout" -c advice.detachedHead=false checkout --quiet --detach "$revision"
)
chmod 0755 "$work"
# The rehearsal's trusted main ends at the release revision. A child commit
# outside it stands in for an unmerged branch.
git -C "$work/checkout" update-ref refs/remotes/origin/main "$revision"
untrusted=$(GIT_AUTHOR_NAME=rehearsal GIT_AUTHOR_EMAIL=rehearsal@example.invalid \
  GIT_COMMITTER_NAME=rehearsal GIT_COMMITTER_EMAIL=rehearsal@example.invalid \
  git -C "$work/checkout" commit-tree "$revision^{tree}" -p "$revision" -m 'untrusted rehearsal commit')
for image in app migrator; do
  base=$candidate_app; [[ $image == migrator ]] && base=$candidate_migrator
  printf 'FROM %s\nLABEL org.opencontainers.image.revision=%s\n' "$base" "$untrusted" |
    docker build --quiet -t "orderflow-rehearsal-$image:untrusted" - >/dev/null
done
untrusted_app=$(publish orderflow-rehearsal-app:untrusted "$repo/orderflow-application:untrusted")
untrusted_migrator=$(publish orderflow-rehearsal-migrator:untrusted "$repo/orderflow-migrator:untrusted")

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
openssl rand -hex 32 > "$fixtures/pgbackrest_repo1_cipher_pass"
# Mounted fixtures serve containers running as different UIDs. Role passwords
# read only by the bootstrap script stay private, as it requires.
chmod 0444 "$fixtures/postgres_admin_password" "$fixtures/app_redis_password" \
  "$fixtures/queue_redis_password" "$fixtures/database_url" \
  "$fixtures/migration_database_url" "$fixtures/better_auth_secret" "$fixtures/resend_api_key" \
  "$fixtures/pgbackrest_repo1_cipher_pass"
# The encrypted physical repository belongs to PostgreSQL's container user.
install -d "$work/pgbackrest"
docker run --rm --pull=never --network none --entrypoint sh \
  --mount "type=bind,src=$work/pgbackrest,dst=/var/lib/pgbackrest" "$pgbackrest_image" \
  -ec 'chown postgres:postgres /var/lib/pgbackrest; chmod 0700 /var/lib/pgbackrest'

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
ORDERFLOW_PGBACKREST_REPO_DIR=$work/pgbackrest
ORDERFLOW_PGBACKREST_REPO1_CIPHER_FILE=$fixtures/pgbackrest_repo1_cipher_pass
ENV
metrics="$work/orderflow_pgbackrest.prom"
cat > "$work/deploy.conf" <<CONF
ORDERFLOW_DEPLOY_ENVIRONMENT=rehearsal
ORDERFLOW_DEPLOY_ROOT=$work/checkout
ORDERFLOW_DEPLOY_STATE_DIR=$work/state
ORDERFLOW_COMPOSE_ENV_FILE=$work/compose.env
ORDERFLOW_COMPOSE_EXTRA_FILES="test/compose.topology.yaml test/compose.deployment.yaml backup/physical/compose.yaml"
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
backup_job() {
  # The same entry point the systemd timers run, against this single-host project.
  ORDERFLOW_POSTGRES_COMPOSE_PROJECT=$project ORDERFLOW_BACKUP_TEXTFILE_DIRECTORY=$work \
    bash "$here/backup/physical/run-job.sh" "$@"
}
# Genuine metrics from the live repository and WAL archiver.
healthy_backup() { backup_job metrics; }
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
column_exists() {
  psql_admin -c "SELECT EXISTS (SELECT FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'stores' AND column_name = '$1')"
}
refuse() {
  # refuse DESCRIPTION EXPECTED_MESSAGE CONTROLLER_ARGS... requires a refusal for that reason.
  local description=$1 expected=$2
  shift 2
  if "${controller[@]}" "$@" 2> "$work/refusal.log"; then
    cat "$work/refusal.log" >&2
    echo "accepted unsafe request: $description" >&2
    return 1
  fi
  grep -qF -- "$expected" "$work/refusal.log" ||
    { cat "$work/refusal.log" >&2; echo "refused for another reason: $description" >&2; return 1; }
  echo "refused: $description -> $(grep -F -- "$expected" "$work/refusal.log" | head -1)"
}
app_stopped() {
  local service id
  for service in api-1 api-2 worker-1 worker-2; do
    id=$(rehearsal_compose ps --all -q "$service")
    [[ -z "$id" || "$(docker inspect --format '{{.State.Running}}' "$id")" == false ]] ||
      { echo "$service is running" >&2; return 1; }
  done
}
step() { printf '\n== %s\n' "$*"; }

step 'Clean installation of the previous release'
rehearsal_compose up --detach --wait --wait-timeout 90 postgres
bash "$work/checkout/infra/production/database/bootstrap.sh" prepare "$fixtures" -- \
  --env-file "$work/compose.env" -f "$work/checkout/infra/production/compose.yaml" \
  -f "$work/checkout/infra/production/test/compose.topology.yaml" \
  -f "$work/checkout/infra/production/test/compose.deployment.yaml" \
  -f "$work/checkout/infra/production/backup/physical/compose.yaml" --profile database
# The stanza check forces a WAL switch and waits for it to reach the repository.
backup_job stanza
"${controller[@]}" deploy rehearsal rolling "$previous_app" "$previous_migrator"
expect_images "$previous_app"
[[ "$("${controller[@]}" status | sed -n 's/^app=//p')" == "$previous_app" ]]
backup_job full
backup_job metrics
grep -Fx 'orderflow_pgbackrest_repository_healthy{repository="1"} 1' "$metrics"
grep -Fx 'orderflow_pgbackrest_metrics_collection_success 1' "$metrics"
grep -Ex 'orderflow_pgbackrest_backup_age_seconds\{repository="1"\} [0-9]+' "$metrics"
echo 'Single-host WAL archiving, full physical backup and backup metrics are healthy'

step 'Deployment waits, bounded and strictly verified, for delayed HTTPS'
# Caddy returns ~20 s into the deployment, as when a certificate is still being issued.
rehearsal_compose stop caddy
( sleep 20; rehearsal_compose start caddy >/dev/null 2>&1 ) &
caddy_restart=$!
started=$(date +%s)
"${controller[@]}" deploy rehearsal rolling "$previous_app" "$previous_migrator" 2> "$work/tls-wait.log" ||
  { cat "$work/tls-wait.log" >&2; exit 1; }
wait "$caddy_restart"
grep -E 'wait-for-https: api.example.test ready after [0-9]+s' "$work/tls-wait.log"
echo "Deployment waited for HTTPS and completed in $(( $(date +%s) - started ))s"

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
refuse 'missing backup metrics' 'backup metrics are missing' deploy rehearsal rolling "$next_app" "$migrator_m1"
healthy_backup
touch -d '10 minutes ago' "$metrics"
refuse 'stale backup metrics' 'backup metrics are stale' deploy rehearsal rolling "$next_app" "$migrator_m1"
healthy_backup
refuse 'wrong environment' 'this host is rehearsal, not production' deploy production rolling "$next_app" "$migrator_m1"
refuse 'mutable tag' 'approved repository digest' deploy rehearsal rolling "${next_app%@*}:candidate" "$migrator_m1"
refuse 'revision outside trusted main' 'not in trusted main history' \
  deploy rehearsal rolling "$untrusted_app" "$untrusted_migrator"
refuse 'mixed release pair' 'not from the same release revision' deploy rehearsal rolling "$next_app" "$untrusted_migrator"
# Hold the host lock in this shell; closing the descriptor releases it.
exec 8> "$work/state/deploy.lock"
flock 8
refuse 'concurrent deployment' 'another deployment holds the lock' deploy rehearsal rolling "$next_app" "$migrator_m1"
exec 8>&-
# A migrator already holding the database lock blocks a second migration.
psql_admin -c 'SELECT pg_advisory_lock(263741245, 944697), pg_sleep(25)' >/dev/null &
db_lock=$!
sleep 2
refuse 'held migration lock' 'Another OrderFlow migrator holds the database lock' \
  deploy rehearsal rolling "$next_app" "$migrator_m1"
wait "$db_lock" || true
expect_images "$previous_app"
# From here on, refresh genuine metrics every 30 s as the metrics timer does.
( while true; do backup_job metrics >/dev/null 2>&1 || true; sleep 30; done ) &
metrics_refresher=$!
[[ "$(column_exists rehearsal_note)" == f ]]

step 'Missing or malformed deployment state is not a clean installation'
mv "$work/state/current" "$work/current.saved"
refuse 'missing release record with history' 'deployment state is incomplete' \
  deploy rehearsal rolling "$next_app" "$migrator_m1"
mv "$work/state" "$work/state.saved"
install -d -m 0700 "$work/state"
refuse 'lost state on a populated database' 'has migrations or data but no deployment record' \
  deploy rehearsal rolling "$previous_app" "$previous_migrator"
printf 'APP=unexpected\n' > "$work/state/current"
refuse 'malformed release record' 'invalid release record' deploy rehearsal rolling "$next_app" "$migrator_m1"
rm -f "$work/state/current"
refuse 'adopting a release that is not running' 'is not running' adopt rehearsal "$next_app" "$next_migrator"
refuse 'adopting a release ahead of the schema' 'the database is behind this release' \
  adopt rehearsal "$previous_app" "$migrator_m1"
"${controller[@]}" adopt rehearsal "$previous_app" "$previous_migrator"
[[ "$("${controller[@]}" status | sed -n 's/^app=//p')" == "$previous_app" ]]
grep -q "adopted app=$previous_app" "$work/state/history.log"
expect_images "$previous_app"

step 'Additive migration in a rolling upgrade under continuous traffic'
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
"${controller[@]}" deploy rehearsal rolling "$next_app" "$migrator_m1"
rolling_seconds=$(( $(date +%s) - started ))
touch "$work/stop-traffic"; wait "$traffic"
total=$(wc -l < "$traffic_log"); failed=$(awk '$2 != 200' "$traffic_log" | wc -l)
# Longest span from the first to the last consecutive failed request.
outage=$(awk '$2 != 200 { if (!start) start = $1; last = $1; next }
  start { if (last - start > max) max = last - start; start = 0 }
  END { if (start && last - start > max) max = last - start; printf "%.1f", max }' "$traffic_log")
expect_images "$next_app"
tail -1 "$work/state/history.log" | grep -q '"pending":0,"unknown":0,"breaking":0,"unclassified":0'
[[ "$(column_exists rehearsal_note)" == t ]]
[[ "$(psql_admin -c 'SELECT count(*) FROM auth."user"')" == "$users_before" ]]
expect_status 200 -X POST "https://api.example.test:$https_port/api/auth/sign-in/email" \
  -d "{\"email\":\"deploy@example.test\",\"password\":\"$password\"}"
event_id=$(cat /proc/sys/kernel/random/uuid)
publish_outbox_event "$event_id"
outbox_completed "$event_id"
statuses=$(awk '$2 != 200 { print ($2 == "" ? "none" : $2) }' "$traffic_log" | sort | uniq -c | xargs)
echo "Rolling upgrade with $m1 took ${rolling_seconds}s; ${failed} of ${total} requests did not return 200 (${statuses:-none}); longest failure window ${outage}s"

step 'Compatible manual rollback keeps the additive migration'
"${controller[@]}" rollback rehearsal
expect_images "$previous_app"
[[ "$(column_exists rehearsal_note)" == t ]]
expect_status 200 -X POST "https://api.example.test:$https_port/api/auth/sign-in/email" \
  -d "{\"email\":\"deploy@example.test\",\"password\":\"$password\"}"
"${controller[@]}" deploy rehearsal rolling "$next_app" "$migrator_m1"
expect_images "$next_app"

step 'Failed candidate with a compatible migration is rolled back'
refuse 'failing candidate with a compatible migration' 'migrations were not reversed' \
  deploy rehearsal rolling "$broken_app" "$migrator_m12"
expect_images "$next_app"
[[ "$(column_exists rehearsal_flag)" == t ]]
grep -q "rollback-succeeded candidate=$broken_app" "$work/state/history.log"
compgen -G "$work/state/failures/*/api-1.log" >/dev/null
[[ "$("${controller[@]}" status | sed -n 's/^app=//p')" == "$next_app" ]]
expect_status 200 "https://api.example.test:$https_port/api/v1/stores"

step 'Breaking migration is refused in a rolling deployment'
refuse 'breaking migration with the rolling strategy' 'deploy it with the maintenance strategy' \
  deploy rehearsal rolling "$fix_app" "$migrator_m123"
[[ "$(column_exists rehearsal_note)" == t ]]
expect_images "$next_app"

step 'Failed candidate after a breaking migration holds the application'
refuse 'automatic rollback across a breaking migration' 'ROLLBACK REFUSED' \
  deploy rehearsal maintenance "$broken_app" "$migrator_m123"
[[ "$(column_exists rehearsal_note)" == f ]]
app_stopped
grep -q "rollback-refused candidate=$broken_app" "$work/state/history.log"
[[ "$("${controller[@]}" status | sed -n 's/^app=//p')" == "$next_app" ]]
[[ "$(api -o /dev/null -w '%{http_code}' "https://api.example.test:$https_port/api/health/live" || true)" != 200 ]]
echo 'APIs and workers stayed stopped; the earlier release was not restarted on the breaking schema'

step 'Consecutive failed deployments keep the application held'
# M3 is already applied, so nothing is pending: the rollback guard must still
# refuse to restart the recorded release on the breaking schema.
refuse 'second failed rolling deployment after a breaking migration' 'ROLLBACK REFUSED' \
  deploy rehearsal rolling "$broken_app" "$migrator_m123"
app_stopped
refuse 'third failed maintenance deployment after a breaking migration' 'ROLLBACK REFUSED' \
  deploy rehearsal maintenance "$broken_app" "$migrator_m123"
app_stopped
[[ "$(grep -c "rollback-refused candidate=$broken_app" "$work/state/history.log")" == 3 ]]
[[ "$("${controller[@]}" status | sed -n 's/^app=//p')" == "$next_app" ]]
echo 'APIs and workers stayed stopped after consecutive failed deployments on the breaking schema'

step 'Forward fix with the maintenance strategy'
"${controller[@]}" deploy rehearsal maintenance "$fix_app" "$migrator_m123"
expect_images "$fix_app"
expect_status 200 -X POST "https://api.example.test:$https_port/api/auth/sign-in/email" \
  -d "{\"email\":\"deploy@example.test\",\"password\":\"$password\"}"
event_id=$(cat /proc/sys/kernel/random/uuid)
publish_outbox_event "$event_id"
outbox_completed "$event_id"

step 'Unsafe manual rollback is refused'
refuse 'manual rollback across a breaking migration' 'previous release cannot run on the current schema' \
  rollback rehearsal
grep -q "manual-rollback-refused app=$next_app" "$work/state/history.log"
expect_images "$fix_app"
expect_status 200 "https://api.example.test:$https_port/api/v1/stores"

step 'Isolated point-in-time recovery from the live single-host repository'
psql_admin -c 'CREATE TABLE rehearsal_recovery_marker (label text PRIMARY KEY)'
psql_admin -c "INSERT INTO rehearsal_recovery_marker VALUES ('before-target')"
target=$(psql_admin -c "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'")
psql_admin -c "INSERT INTO rehearsal_recovery_marker VALUES ('after-target')"
segment=$(psql_admin -c 'SELECT pg_walfile_name(pg_current_wal_lsn())')
[[ "$segment" =~ ^[A-F0-9]{24}$ ]]
# Wait for the ordinary archive timeout rather than forcing a WAL switch.
deadline=$((SECONDS + 100))
until [[ "$(psql_admin -c "SELECT COALESCE(last_archived_wal >= '$segment', false)::int FROM pg_stat_archiver")" == 1 ]]; do
  (( SECONDS < deadline )) || { echo 'WAL segment was not archived' >&2; exit 1; }
  sleep 2
done
backup_job verify
label=$(rehearsal_compose exec -T --user postgres postgres sh -ec \
  'orderflow-pgbackrest --repo=1 --output=json info | jq -er ".[0].backup[-1] | select(.error != true) | .label"')
recovery=$(docker run -d --rm --pull=never --network none \
  --tmpfs /var/lib/postgresql/data:nosuid,nodev,uid=70,gid=70,mode=0700 \
  --tmpfs /var/run/postgresql:nosuid,nodev,uid=70,gid=70,mode=0775 \
  --mount "type=bind,src=$work/pgbackrest,dst=/var/lib/pgbackrest,readonly" \
  --mount "type=bind,src=$fixtures/pgbackrest_repo1_cipher_pass,dst=/run/secrets/pgbackrest_repo1_cipher_pass,readonly" \
  --entrypoint sh "$pgbackrest_image" -ec 'exec sleep 600')
recover() { docker exec --user postgres "$recovery" "$@"; }
recover orderflow-pgbackrest --repo=1 --set="$label" --type=time --target="$target" \
  --target-timeline=current --target-action=promote --archive-mode=off \
  --recovery-option='restore_command=timeout -k 5 45 /usr/local/bin/orderflow-pgbackrest --repo=1 archive-get %f "%p"' \
  restore
recover pg_ctl -w -t 90 -l /tmp/recovery.log -o "-c listen_addresses='' -c archive_mode=off" start
# pg_ctl returns once read-only connections are accepted; replay continues
# until the target is reached and the server promotes.
deadline=$((SECONDS + 180))
until [[ "$(recover psql -XqAt -U postgres -d postgres -c 'SELECT pg_is_in_recovery()' 2>/dev/null)" == f ]]; do
  (( SECONDS < deadline )) || { echo 'recovery did not reach its target' >&2; recover tail -n 25 /tmp/recovery.log >&2; exit 1; }
  sleep 1
done
recovered=$(recover psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d orderflow -c \
  "SELECT pg_is_in_recovery()::int, string_agg(label, ',' ORDER BY label), (SELECT count(*) FROM auth.\"user\") FROM rehearsal_recovery_marker" || true)
if [[ "$recovered" != "0|before-target|$users_before" ]]; then
  echo "PITR target $target from backup $label; recovered: ${recovered:-none}" >&2
  recover psql -XqAt -U postgres -d orderflow -c \
    "SELECT 'last replay', pg_last_xact_replay_timestamp(), 'timeline', timeline_id FROM pg_control_checkpoint()" >&2 || true
  recover tail -n 25 /tmp/recovery.log >&2 || true
fi
docker stop -t 10 "$recovery" >/dev/null
[[ "$recovered" == "0|before-target|$users_before" ]] ||
  { echo "unexpected recovered state: $recovered" >&2; exit 1; }
echo "Isolated PITR from backup $label to $target recovered only the pre-target marker and all users"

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
printf '\nDeployment rehearsal passed: clean install, state and trust refusals, additive rolling upgrade (%ss, %s/%s non-200, longest failure window %ss), compatible automatic and manual rollback, breaking-migration hold, forward fix, unsafe-rollback refusal, genuine backup gate and isolated PITR.\n' \
  "$rolling_seconds" "$failed" "$total" "$outage"
