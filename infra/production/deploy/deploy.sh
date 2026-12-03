#!/usr/bin/env bash
# OrderFlow host deployment controller.
#   deploy.sh deploy ENVIRONMENT rolling|maintenance APP_IMAGE@sha256 MIGRATOR_IMAGE@sha256
#   deploy.sh rollback ENVIRONMENT
#   deploy.sh status
# Runs as root from a root-owned copy outside the checkout, because a deployment
# may update the checkout it reads Compose files from.
set -Eeuo pipefail
set +x
umask 077
export LC_ALL=C

config=${ORDERFLOW_DEPLOY_CONFIG:-/etc/orderflow/deploy.conf}
fail() {
  printf 'deploy: %s\n' "$*" >&2
  exit 1
}
log() { printf 'deploy: %s\n' "$*" >&2; }

[[ -f "$config" && ! -L "$config" ]] || fail "missing configuration $config"
[[ $(stat -c '%u %a' -- "$config") =~ ^(0|$(id -u))\ [0-7]00$ ]] ||
  fail 'configuration must be owned by the deploying user and private'
# shellcheck source=/dev/null
source "$config"

environment=${ORDERFLOW_DEPLOY_ENVIRONMENT:?Set the host environment identity}
root=${ORDERFLOW_DEPLOY_ROOT:-/srv/orderflow}
state=${ORDERFLOW_DEPLOY_STATE_DIR:-/var/lib/orderflow/deploy}
compose_env=${ORDERFLOW_COMPOSE_ENV_FILE:-/etc/orderflow/compose.env}
app_repository=${ORDERFLOW_APP_REPOSITORY:?Set the application image repository}
migrator_repository=${ORDERFLOW_MIGRATOR_REPOSITORY:?Set the migration image repository}
public_host=${ORDERFLOW_DEPLOY_PUBLIC_HOST:?Set the public API hostname}
probe_address=${ORDERFLOW_DEPLOY_PROBE_ADDRESS:-127.0.0.1}
probe_port=${ORDERFLOW_DEPLOY_PROBE_PORT:-443}
probe_ca=${ORDERFLOW_DEPLOY_PROBE_CA_FILE:-}
fetch_source=${ORDERFLOW_DEPLOY_FETCH_SOURCE:-true}
backup_metrics=${ORDERFLOW_DEPLOY_BACKUP_METRICS_FILE:-/var/lib/node_exporter/textfile_collector/orderflow_pgbackrest.prom}
backup_max_age=${ORDERFLOW_DEPLOY_BACKUP_MAX_AGE_SECONDS:-93600}
wait_timeout=${ORDERFLOW_DEPLOY_WAIT_TIMEOUT_SECONDS:-120}
read -r -a extra_files <<< "${ORDERFLOW_COMPOSE_EXTRA_FILES:-}"
read -r -a profiles <<< "${ORDERFLOW_COMPOSE_PROFILES:-}"

[[ "$environment" =~ ^(production|staging|rehearsal)$ ]] || fail 'unsupported host environment'
[[ "$probe_port" =~ ^[1-9][0-9]{0,4}$ ]] || fail 'invalid probe port'
[[ "$wait_timeout" =~ ^[1-9][0-9]{1,3}$ && "$backup_max_age" =~ ^[1-9][0-9]*$ ]] ||
  fail 'invalid timeout or backup age setting'

compose_args=(--env-file "$compose_env" -f "$root/infra/production/compose.yaml")
for file in "${extra_files[@]}"; do compose_args+=(-f "$root/infra/production/$file"); done
for profile in "${profiles[@]}"; do compose_args+=(--profile "$profile"); done
# The controller owns image selection. Every Compose call sees the active
# release; replace() overrides the application image for one service.
compose() { timeout -k 10s "$((wait_timeout + 60))s" docker compose "${compose_args[@]}" "$@"; }

install -d -m 0700 -- "$state"
history="$state/history.log"

digest_ref() {
  local repository=$1 reference=$2
  [[ "$reference" =~ ^${repository//./\\.}@sha256:[a-f0-9]{64}$ ]]
}

read_release() {
  # A release file holds exactly four validated KEY=VALUE lines.
  local file=$1
  [[ -f "$file" ]] || return 1
  local key value
  release_app='' release_migrator='' release_revision='' release_time=''
  while IFS='=' read -r key value; do
    case "$key" in
      APP) release_app=$value ;;
      MIGRATOR) release_migrator=$value ;;
      REVISION) release_revision=$value ;;
      DEPLOYED_AT) release_time=$value ;;
      *) fail "unexpected key in $file" ;;
    esac
  done < "$file"
  digest_ref "$app_repository" "$release_app" && digest_ref "$migrator_repository" "$release_migrator" &&
    [[ "$release_revision" =~ ^[a-f0-9]{40}$ ]] || fail "invalid release record $file"
}

write_release() {
  local file=$1 app=$2 migrator=$3 revision=$4 temporary
  temporary=$(mktemp -- "$state/.release.XXXXXXXX")
  printf 'APP=%s\nMIGRATOR=%s\nREVISION=%s\nDEPLOYED_AT=%s\n' \
    "$app" "$migrator" "$revision" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$temporary"
  sync -f -- "$temporary"
  mv -fT -- "$temporary" "$file"
}

record() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$history"; }

image_revision() {
  docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$1"
}

pull_verified() {
  local reference=$1 attempt
  for attempt in 1 2 3; do
    timeout -k 10s 600s docker pull --quiet "$reference" >/dev/null && break
    (( attempt < 3 )) || fail "could not pull $reference"
    sleep "$((attempt * 5))"
  done
  docker image inspect --format '{{join .RepoDigests "\n"}}' "$reference" | grep -qxF "$reference" ||
    fail "pulled image does not carry digest $reference"
}

checkout_revision() {
  local revision=$1
  if [[ "$fetch_source" == true ]]; then
    timeout 120s git -C "$root" fetch --quiet --depth=1 origin "$revision" ||
      fail 'could not fetch the release revision'
    git -C "$root" -c advice.detachedHead=false checkout --quiet --detach "$revision" ||
      fail 'could not check out the release revision'
  fi
  [[ "$(git -C "$root" rev-parse HEAD)" == "$revision" ]] ||
    fail 'deployment checkout does not match the release revision'
  [[ -z "$(git -C "$root" status --porcelain --untracked-files=no)" ]] ||
    fail 'deployment checkout has local modifications'
}

backup_healthy() {
  # Published every minute by the pgBackRest metrics job.
  [[ -f "$backup_metrics" ]] || { log 'backup metrics are missing'; return 1; }
  local modified now
  modified=$(stat -c '%Y' -- "$backup_metrics"); now=$(date +%s)
  (( now - modified <= 300 )) || { log 'backup metrics are stale'; return 1; }
  awk -v max_age="$backup_max_age" '
    $1 == "orderflow_pgbackrest_metrics_collection_success" { collected = ($2 == 1) }
    $1 == "orderflow_pgbackrest_repository_healthy{repository=\"1\"}" { healthy = ($2 == 1) }
    $1 == "orderflow_pgbackrest_backup_age_seconds{repository=\"1\"}" { fresh = ($2 <= max_age) }
    $1 == "orderflow_postgres_wal_archive_oldest_pending_seconds" { archiving = ($2 <= 120) }
    END { exit !(collected && healthy && fresh && archiving) }
  ' "$backup_metrics" || { log 'backup or WAL archive health check failed'; return 1; }
}

migrations() {
  local image=$1 mode=$2 output
  output=$(ORDERFLOW_MIGRATOR_IMAGE=$image compose --profile migrate run --rm --no-deps -T \
    migrate migrate.mjs "$mode" 2>&1) || { printf '%s\n' "$output" >&2; return 1; }
  printf '%s\n' "$output" | sed -n 's/^orderflow-migrations //p' | tail -1
}

probe() {
  # Business smoke through the public TLS listener, plus the replica itself.
  local service=${1:-} path tls=()
  [[ -z "$probe_ca" ]] || tls=(--cacert "$probe_ca")
  for path in /api/health/ready /api/v1 /api/v1/stores; do
    curl --silent --show-error --fail --max-time 5 --retry 3 --retry-delay 1 --retry-all-errors \
      "${tls[@]}" --resolve "$public_host:$probe_port:$probe_address" --output /dev/null \
      "https://$public_host:$probe_port$path" || { log "public probe failed for $path"; return 1; }
  done
  [[ -z "$service" ]] && return 0
  compose exec -T "$service" node -e "
    const paths = ['/api/health/ready', '/api/v1/stores'];
    Promise.all(paths.map((p) => fetch('http://127.0.0.1:4000' + p, { signal: AbortSignal.timeout(3000) })))
      .then((r) => { if (!r.every((x) => x.ok)) process.exitCode = 1; })
      .catch(() => { process.exitCode = 1; });" || { log "replica probe failed for $service"; return 1; }
}

verify_runtime() {
  local service
  for service in api-1 api-2 worker-1 worker-2 app-redis queue-redis; do
    [[ "$(docker inspect --format '{{.State.Health.Status}}' "$(compose ps -q "$service")")" == healthy ]] ||
      { log "$service is not healthy"; return 1; }
  done
  compose exec -T api-1 node -e "
    fetch('http://collector:13133', { signal: AbortSignal.timeout(2000) })
      .then((r) => { if (!r.ok) process.exitCode = 1; })
      .catch(() => { process.exitCode = 1; });" || log 'warning: telemetry collector is not healthy'
}

replace() {
  local service=$1 image=$2
  log "replacing $service"
  ORDERFLOW_APP_IMAGE=$image compose up --detach --no-deps --wait --wait-timeout "$wait_timeout" "$service"
}

preserve_diagnostics() {
  local directory
  directory="$state/failures/$(date -u +%Y%m%dT%H%M%SZ)"
  install -d -m 0700 -- "$directory"
  compose ps --all > "$directory/ps.txt" 2>&1 || true
  local service
  for service in api-1 api-2 worker-1 worker-2 caddy; do
    compose logs --no-color --tail 300 "$service" > "$directory/$service.log" 2>&1 || true
  done
  log "diagnostics preserved in $directory"
}

restore_previous() {
  local -a services=("$@")
  local service status=0
  read_release "$state/current" || { log 'no previous release to restore'; return 1; }
  checkout_revision "$release_revision"
  for service in "${services[@]}"; do
    replace "$service" "$release_app" || status=1
  done
  probe api-1 && probe api-2 && verify_runtime || status=1
  return "$status"
}

deploy() {
  local target=$1 strategy=$2 app=$3 migrator=$4
  [[ "$target" == "$environment" ]] || fail "this host is $environment, not $target"
  [[ "$strategy" =~ ^(rolling|maintenance)$ ]] || fail 'strategy must be rolling or maintenance'
  digest_ref "$app_repository" "$app" || fail 'application image must be an approved repository digest'
  digest_ref "$migrator_repository" "$migrator" || fail 'migration image must be an approved repository digest'

  local first_install=false
  read_release "$state/current" || first_install=true
  export ORDERFLOW_APP_IMAGE=${release_app:-$app} ORDERFLOW_MIGRATOR_IMAGE=$migrator

  pull_verified "$app"
  pull_verified "$migrator"
  local revision
  revision=$(image_revision "$app")
  [[ "$revision" =~ ^[a-f0-9]{40}$ && "$(image_revision "$migrator")" == "$revision" ]] ||
    fail 'application and migration images are not from the same release revision'
  log "release revision $revision"
  checkout_revision "$revision"
  compose config --quiet || fail 'Compose configuration is invalid'

  if [[ "$first_install" == false ]]; then
    backup_healthy || fail 'refusing to migrate without a healthy recent backup'
  else
    log 'clean installation: no prior data to protect, skipping backup gate'
  fi

  local before after
  before=$(migrations "$migrator" status) || fail 'could not read the migration state'
  log "migration state before: $before"

  local replaced=()
  on_failure() {
    local code=$?
    trap - ERR
    log "deployment failed (exit $code); stopping further replacement"
    preserve_diagnostics
    if (( ${#replaced[@]} > 0 )) && [[ "$first_install" == false ]]; then
      if restore_previous "${replaced[@]}"; then
        record "rollback-succeeded candidate=$app restored=$release_app"
        log "rolled back ${replaced[*]} to $release_app; migrations were not reversed"
      else
        record "rollback-failed candidate=$app"
        log 'ROLLBACK FAILED: operator action required'
      fi
    else
      record "deploy-failed candidate=$app replaced=none"
    fi
    exit 1
  }
  trap on_failure ERR

  if [[ "$strategy" == maintenance ]]; then
    log 'maintenance strategy: stopping workers and APIs before migrating'
    compose stop --timeout 25 worker-1 worker-2 api-1 api-2
    replaced=(api-1 api-2 worker-1 worker-2)
  fi
  after=$(migrations "$migrator" apply)
  log "migration state after: $after"
  if [[ "$first_install" == true && " ${profiles[*]} " == *' database '* ]]; then
    # Grants on schemas created by the first migration. Later tables inherit
    # default privileges. A separate database host runs this step itself.
    bash "$root/infra/production/database/bootstrap.sh" finish "$state" -- "${compose_args[@]}"
  fi

  if [[ "$first_install" == true ]]; then
    ORDERFLOW_APP_IMAGE=$app compose up --detach --wait --wait-timeout "$wait_timeout"
    replaced=(api-1 api-2 worker-1 worker-2)
    probe api-1
    probe api-2
  else
    local service
    for service in api-1 api-2; do
      [[ " ${replaced[*]} " == *" $service "* ]] || replaced+=("$service")
      replace "$service" "$app"
      probe "$service"
    done
    for service in worker-1 worker-2; do
      [[ " ${replaced[*]} " == *" $service "* ]] || replaced+=("$service")
      replace "$service" "$app"
    done
  fi
  verify_runtime
  trap - ERR

  [[ "$first_install" == true ]] || cp -f -- "$state/current" "$state/previous"
  write_release "$state/current" "$app" "$migrator" "$revision"
  record "deployed strategy=$strategy app=$app migrator=$migrator revision=$revision migrations=$after"
  log "deployed $revision"
}

rollback() {
  local target=$1
  [[ "$target" == "$environment" ]] || fail "this host is $environment, not $target"
  read_release "$state/previous" || fail 'no previous release recorded'
  local app=$release_app migrator=$release_migrator revision=$release_revision
  read_release "$state/current" || fail 'no current release recorded'
  export ORDERFLOW_APP_IMAGE=$release_app ORDERFLOW_MIGRATOR_IMAGE=$migrator
  pull_verified "$app"
  # The database is never rolled back: refuse if it has migrations the
  # previous release's journal does not know (it cannot run on them safely).
  checkout_revision "$revision"
  local state_line
  state_line=$(migrations "$migrator" status) || fail 'previous release cannot read the current schema'
  log "schema seen by previous release: $state_line"
  local service
  for service in api-1 api-2; do replace "$service" "$app"; probe "$service"; done
  for service in worker-1 worker-2; do replace "$service" "$app"; done
  verify_runtime
  cp -f -- "$state/current" "$state/rolled-back"
  write_release "$state/current" "$app" "$migrator" "$revision"
  rm -f -- "$state/previous"
  record "manual-rollback app=$app revision=$revision"
  log "rolled back to $revision"
}

exec 9> "$state/deploy.lock"
flock --wait 5 9 || fail 'another deployment holds the lock'

case "${1:-}" in
  deploy) [[ $# == 5 ]] || fail 'usage: deploy ENVIRONMENT STRATEGY APP MIGRATOR'; deploy "$2" "$3" "$4" "$5" ;;
  rollback) [[ $# == 2 ]] || fail 'usage: rollback ENVIRONMENT'; rollback "$2" ;;
  status)
    [[ $# == 1 ]] || fail 'usage: status'
    if read_release "$state/current"; then
      printf 'environment=%s\napp=%s\nmigrator=%s\nrevision=%s\ndeployed_at=%s\n' \
        "$environment" "$release_app" "$release_migrator" "$release_revision" "$release_time"
    else
      printf 'environment=%s\nrelease=none\n' "$environment"
    fi
    ;;
  *) fail 'usage: deploy.sh {deploy|rollback|status}' ;;
esac
