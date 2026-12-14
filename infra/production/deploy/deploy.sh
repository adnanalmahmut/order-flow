#!/usr/bin/env bash
# OrderFlow host deployment controller.
#   deploy.sh deploy ENVIRONMENT rolling|maintenance APP_IMAGE@sha256 MIGRATOR_IMAGE@sha256
#   deploy.sh rollback ENVIRONMENT
#   deploy.sh adopt ENVIRONMENT APP_IMAGE@sha256 MIGRATOR_IMAGE@sha256   (operator only)
#   deploy.sh status
# Runs as root from a root-owned copy outside the checkout, because a deployment
# may update the checkout it reads Compose files from.
set -Eeuo pipefail
set +x
umask 077
export LC_ALL=C

controller_dir=$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")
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
# Release revisions must be reachable from this ref, refreshed from origin/main.
trusted_ref=${ORDERFLOW_DEPLOY_TRUSTED_REF:-refs/remotes/origin/main}
backup_metrics=${ORDERFLOW_DEPLOY_BACKUP_METRICS_FILE:-/var/lib/node_exporter/textfile_collector/orderflow_pgbackrest.prom}
backup_max_age=${ORDERFLOW_DEPLOY_BACKUP_MAX_AGE_SECONDS:-93600}
wait_timeout=${ORDERFLOW_DEPLOY_WAIT_TIMEOUT_SECONDS:-120}
# Bound for public HTTPS readiness, including first certificate issuance.
tls_wait=${ORDERFLOW_DEPLOY_TLS_WAIT_SECONDS:-180}
read -r -a extra_files <<< "${ORDERFLOW_COMPOSE_EXTRA_FILES:-}"
read -r -a profiles <<< "${ORDERFLOW_COMPOSE_PROFILES:-}"

[[ "$environment" =~ ^(production|staging|rehearsal)$ ]] || fail 'unsupported host environment'
[[ "$probe_port" =~ ^[1-9][0-9]{0,4}$ ]] || fail 'invalid probe port'
[[ "$tls_wait" =~ ^[1-9][0-9]{0,3}$ ]] || fail 'invalid TLS wait setting'
[[ "$wait_timeout" =~ ^[1-9][0-9]{1,3}$ && "$backup_max_age" =~ ^[1-9][0-9]*$ ]] ||
  fail 'invalid timeout or backup age setting'

compose_args=(--env-file "$compose_env" -f "$root/infra/production/compose.yaml")
for file in "${extra_files[@]}"; do compose_args+=(-f "$root/infra/production/$file"); done
for profile in "${profiles[@]}"; do compose_args+=(--profile "$profile"); done
# The controller owns image selection. Every Compose call sees the active
# release; replace() overrides the application image for one service.
compose() { timeout -k 10s "$((wait_timeout + 60))s" docker compose "${compose_args[@]}" "$@"; }
app_services=(api-1 api-2 worker-1 worker-2)

install -d -m 0700 -- "$state"
history="$state/history.log"

digest_ref() {
  local repository=$1 reference=$2
  [[ "$reference" =~ ^${repository//./\\.}@sha256:[a-f0-9]{64}$ ]]
}

read_release() {
  # A release file holds exactly four validated KEY=VALUE lines. A malformed
  # record stops the controller: it is never treated as "no release".
  local file=$1
  [[ -e "$file" ]] || return 1
  [[ -f "$file" && ! -L "$file" ]] || fail "release record $file is not a regular file"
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

release_revision_of() {
  # Prints the revision shared by an application and migration image pair.
  local app=$1 migrator=$2 revision
  pull_verified "$app"
  pull_verified "$migrator"
  revision=$(image_revision "$app")
  [[ "$revision" =~ ^[a-f0-9]{40}$ && "$(image_revision "$migrator")" == "$revision" ]] ||
    fail 'application and migration images are not from the same release revision'
  printf '%s\n' "$revision"
}

verify_trusted_revision() {
  local revision=$1
  if [[ "$fetch_source" == true ]]; then
    timeout 120s git -C "$root" fetch --quiet origin "+refs/heads/main:refs/remotes/origin/main" ||
      fail 'could not fetch trusted main history'
  fi
  git -C "$root" merge-base --is-ancestor "$revision" "$trusted_ref" 2>/dev/null ||
    fail "revision $revision is not in trusted main history"
}

checkout_revision() {
  local revision=$1
  if [[ "$fetch_source" == true ]]; then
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

run_migrator() {
  # run_migrator IMAGE ARGS... prints the migrator's machine-readable lines.
  local image=$1 output
  shift
  output=$(ORDERFLOW_MIGRATOR_IMAGE=$image compose --profile migrate run --rm --no-deps -T \
    migrate migrate.mjs "$@" 2>&1) || { printf '%s\n' "$output" >&2; return 1; }
  printf '%s\n' "$output" | grep -E '^orderflow-migration'
}
counts_of() { sed -n 's/^orderflow-migrations //p' <<< "$1" | tail -1; }
count() {
  # count JSON KEY prints a non-negative integer field or fails.
  local pattern="\"$2\":([0-9]+)"
  [[ "$1" =~ $pattern ]] || return 1
  printf '%s\n' "${BASH_REMATCH[1]}"
}

schema_compatible_with() {
  # schema_compatible_with TARGET_MIGRATOR POLICY_MIGRATOR
  # True only when the target release knows every applied migration, or the
  # newer release classifies each one it does not know as compatible.
  local target=$1 policy=$2 report counts verdicts name verdict
  local -a unknown=() verdict_list=()
  report=$(run_migrator "$target" inspect) || { log 'the earlier release cannot inspect the schema'; return 1; }
  counts=$(counts_of "$report")
  [[ "$(count "$counts" pending)" == 0 ]] || { log 'the earlier release has unapplied migrations'; return 1; }
  read -r -a unknown <<< "$(sed -n 's/^orderflow-migrations-unknown//p' <<< "$report" | tail -1)"
  [[ "$(count "$counts" unknown)" == "${#unknown[@]}" ]] || { log 'unexpected migration report'; return 1; }
  (( ${#unknown[@]} > 0 )) || return 0
  for name in "${unknown[@]}"; do
    [[ "$name" =~ ^[0-9]{14}_[a-z0-9_]+$ ]] || { log 'invalid migration name in report'; return 1; }
  done
  verdicts=$(run_migrator "$policy" classify "${unknown[@]}") || { log 'could not classify migrations'; return 1; }
  read -r -a verdict_list <<< "$(sed -n 's/^orderflow-migration-policy //p' <<< "$verdicts" | tail -1)"
  (( ${#verdict_list[@]} == ${#unknown[@]} )) || { log 'incomplete migration classification'; return 1; }
  for verdict in "${verdict_list[@]}"; do
    [[ "$verdict" == *=compatible ]] || { log "earlier release cannot run on $verdict"; return 1; }
  done
  log "earlier release is compatible with ${unknown[*]}"
}

probe() {
  # Business smoke through the public TLS listener, plus the replica itself.
  local service=${1:-} path tls=()
  [[ -z "$probe_ca" ]] || tls=(--cacert "$probe_ca")
  # Strictly verified and bounded: a fresh host may still be obtaining its
  # certificate, which a few quick retries cannot cover.
  bash "$controller_dir/wait-for-https.sh" "$public_host" "$probe_port" \
    "$probe_address" "$tls_wait" /api/health/ready ${probe_ca:+"$probe_ca"} ||
    { log 'public HTTPS did not become ready; see wait-for-https output and Caddy logs'
      compose logs --no-color --tail 20 caddy 2>&1 | grep -E 'tls|acme|certificate|error' >&2 || true
      return 1; }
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

service_health() {
  local id
  id=$(compose ps -q "$1") && [[ -n "$id" ]] || { printf 'missing\n'; return 0; }
  docker inspect --format '{{.State.Health.Status}}' "$id"
}

verify_runtime() {
  local service
  for service in "${app_services[@]}" app-redis queue-redis; do
    [[ "$(service_health "$service")" == healthy ]] || { log "$service is not healthy"; return 1; }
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
  for service in "${app_services[@]}" caddy; do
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

hold_application() {
  # After a schema the recorded release cannot run on, keep every API and
  # worker stopped rather than restarting old code against it.
  compose stop --timeout 25 "${app_services[@]}" || log 'could not stop every application service'
}

genuinely_new_database() {
  # Only an empty database may skip the backup gate. Missing deployment state
  # is not evidence of that.
  local migrator=$1 report counts
  report=$(run_migrator "$migrator" inspect) || fail 'could not inspect the database'
  counts=$(counts_of "$report")
  [[ "$(count "$counts" applied)" == 0 && "$(count "$counts" tables)" == 0 ]]
}

deploy() {
  local target=$1 strategy=$2 app=$3 migrator=$4
  [[ "$target" == "$environment" ]] || fail "this host is $environment, not $target"
  [[ "$strategy" =~ ^(rolling|maintenance)$ ]] || fail 'strategy must be rolling or maintenance'
  digest_ref "$app_repository" "$app" || fail 'application image must be an approved repository digest'
  digest_ref "$migrator_repository" "$migrator" || fail 'migration image must be an approved repository digest'

  local first_install=false current_app='' current_migrator=''
  if read_release "$state/current"; then
    current_app=$release_app current_migrator=$release_migrator
  else
    [[ ! -e "$state/previous" && ! -e "$state/rolled-back" && ! -s "$history" ]] ||
      fail 'deployment state is incomplete; restore it or follow the adoption procedure'
    first_install=true
  fi
  export ORDERFLOW_APP_IMAGE=${current_app:-$app} ORDERFLOW_MIGRATOR_IMAGE=$migrator

  local revision
  revision=$(release_revision_of "$app" "$migrator")
  log "release revision $revision"
  verify_trusted_revision "$revision"
  checkout_revision "$revision"
  compose config --quiet || fail 'Compose configuration is invalid'

  if [[ "$first_install" == true ]]; then
    genuinely_new_database "$migrator" ||
      fail 'the database has migrations or data but no deployment record; follow the adoption procedure'
    log 'clean installation: empty database, skipping backup gate'
  else
    backup_healthy || fail 'refusing to migrate without a healthy recent backup'
  fi

  local before counts pending breaking unclassified after
  before=$(run_migrator "$migrator" status) || fail 'could not read the migration state'
  counts=$(counts_of "$before")
  pending=$(count "$counts" pending) && breaking=$(count "$counts" breaking) &&
    unclassified=$(count "$counts" unclassified) || fail 'unexpected migration report'
  log "migration state before: $counts"
  (( unclassified == 0 )) || fail 'pending migrations lack a compatibility classification'
  if [[ "$strategy" == rolling && "$first_install" == false ]] && (( breaking > 0 )); then
    fail 'the release has breaking migrations; deploy it with the maintenance strategy'
  fi
  local apply_args=(apply)
  [[ "$strategy" == rolling && "$first_install" == false ]] || apply_args+=(--allow-breaking)

  local replaced=()
  on_failure() {
    local code=$?
    trap - ERR
    log "deployment failed (exit $code); stopping further replacement"
    preserve_diagnostics
    if [[ "$first_install" == true ]]; then
      record "deploy-failed candidate=$app first-install"
    elif (( ${#replaced[@]} == 0 )); then
      record "deploy-failed candidate=$app replaced=none"
    # Always check: "nothing pending" can mean an earlier failed deployment
    # already applied a breaking migration the recorded release cannot run on.
    elif schema_compatible_with "$current_migrator" "$migrator"; then
      if restore_previous "${replaced[@]}"; then
        record "rollback-succeeded candidate=$app restored=$current_app"
        log "rolled back ${replaced[*]} to $current_app; migrations were not reversed"
      else
        record "rollback-failed candidate=$app"
        log 'ROLLBACK FAILED: operator action required'
      fi
    else
      hold_application
      record "rollback-refused candidate=$app restored=none reason=incompatible-schema"
      log 'ROLLBACK REFUSED: the recorded release cannot run on the migrated schema.'
      log 'APIs and workers are stopped. Deploy a forward fix with the maintenance strategy.'
    fi
    exit 1
  }
  trap on_failure ERR

  if [[ "$strategy" == maintenance ]]; then
    log 'maintenance strategy: stopping workers and APIs before migrating'
    compose stop --timeout 25 worker-1 worker-2 api-1 api-2
    replaced=("${app_services[@]}")
  fi
  # Separate steps: a nested substitution would hide the migrator's failure.
  local applied_report
  applied_report=$(run_migrator "$migrator" "${apply_args[@]}")
  after=$(counts_of "$applied_report")
  log "migration state after: $after"
  if [[ "$first_install" == true && " ${profiles[*]} " == *' database '* ]]; then
    # Grants on schemas created by the first migration. Later tables inherit
    # default privileges. A separate database host runs this step itself.
    bash "$controller_dir/../database/bootstrap.sh" finish "$state" -- "${compose_args[@]}"
  fi

  if [[ "$first_install" == true ]]; then
    ORDERFLOW_APP_IMAGE=$app compose up --detach --wait --wait-timeout "$wait_timeout"
    replaced=("${app_services[@]}")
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
  local current_migrator=$release_migrator
  export ORDERFLOW_APP_IMAGE=$release_app ORDERFLOW_MIGRATOR_IMAGE=$migrator
  [[ "$(release_revision_of "$app" "$migrator")" == "$revision" ]] ||
    fail 'previous release images do not match their recorded revision'
  verify_trusted_revision "$revision"
  # The database is never rolled back. The previous release may only run on
  # migrations the current release classifies as compatible.
  checkout_revision "$revision"
  schema_compatible_with "$migrator" "$current_migrator" ||
    { record "manual-rollback-refused app=$app reason=incompatible-schema"; fail 'refusing rollback: the previous release cannot run on the current schema'; }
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

adopt() {
  # Records the release that is already running when deployment state was lost.
  # It changes no service and no data.
  local target=$1 app=$2 migrator=$3
  [[ "$target" == "$environment" ]] || fail "this host is $environment, not $target"
  [[ ! -e "$state/current" ]] || fail 'a release record exists; move it aside before adopting'
  digest_ref "$app_repository" "$app" || fail 'application image must be an approved repository digest'
  digest_ref "$migrator_repository" "$migrator" || fail 'migration image must be an approved repository digest'
  export ORDERFLOW_APP_IMAGE=$app ORDERFLOW_MIGRATOR_IMAGE=$migrator
  local revision service id
  revision=$(release_revision_of "$app" "$migrator")
  verify_trusted_revision "$revision"
  checkout_revision "$revision"
  local report counts
  report=$(run_migrator "$migrator" status) || fail 'the release does not match the database schema'
  counts=$(counts_of "$report")
  [[ "$(count "$counts" pending)" == 0 ]] || fail 'the database is behind this release'
  backup_healthy || fail 'refusing to adopt without a healthy recent backup'
  for service in "${app_services[@]}"; do
    id=$(compose ps -q "$service") && [[ -n "$id" ]] || fail "$service is not running"
    [[ "$(docker inspect --format '{{.Config.Image}}' "$id")" == "$app" ]] ||
      fail "$service is not running $app"
    [[ "$(service_health "$service")" == healthy ]] || fail "$service is not healthy"
  done
  write_release "$state/current" "$app" "$migrator" "$revision"
  record "adopted app=$app migrator=$migrator revision=$revision migrations=$counts"
  log "adopted $revision"
}

# Check the installed bundle before switching revisions or replacing a replica.
require_helper() {
  [[ -f "$controller_dir/$1" && -r "$controller_dir/$1" ]] || fail "missing controller helper: $1"
}
case "${1:-}" in
  deploy|rollback) require_helper wait-for-https.sh ;;
esac
if [[ ${1:-} == deploy ]]; then
  require_helper ../database/bootstrap.sh
  require_helper ../database/finish.sql
fi

exec 9> "$state/deploy.lock"
flock --wait 5 9 || fail 'another deployment holds the lock'

case "${1:-}" in
  deploy) [[ $# == 5 ]] || fail 'usage: deploy ENVIRONMENT STRATEGY APP MIGRATOR'; deploy "$2" "$3" "$4" "$5" ;;
  rollback) [[ $# == 2 ]] || fail 'usage: rollback ENVIRONMENT'; rollback "$2" ;;
  adopt) [[ $# == 4 ]] || fail 'usage: adopt ENVIRONMENT APP MIGRATOR'; adopt "$2" "$3" "$4" ;;
  status)
    [[ $# == 1 ]] || fail 'usage: status'
    if read_release "$state/current"; then
      printf 'environment=%s\napp=%s\nmigrator=%s\nrevision=%s\ndeployed_at=%s\n' \
        "$environment" "$release_app" "$release_migrator" "$release_revision" "$release_time"
    else
      printf 'environment=%s\nrelease=none\n' "$environment"
    fi
    ;;
  *) fail 'usage: deploy.sh {deploy|rollback|adopt|status}' ;;
esac
