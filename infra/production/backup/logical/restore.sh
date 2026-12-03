#!/usr/bin/env bash
set -euo pipefail
set +x
umask 077

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source "$here/common.sh"
started=$(date +%s)
[[ $# == 2 ]] || fail 'Usage: restore.sh BACKUP_BUNDLE AGE_IDENTITY_FILE'
bundle=${1%/}
identity=$2
archive="$bundle/$archive_name"
manifest="$bundle/$manifest_name"
db_dir="$here/../../database"
validate_metrics_directory

private_directory "$bundle" && private_file "$archive" && private_file "$manifest" ||
  fail 'Backup bundle and its files must be owned by this user and private.'
private_file "$identity" || fail 'Age identity file must be owned by this user and private.'
awk '/^($|#)/ {next} !/^AGE-SECRET-KEY-1[0-9A-Z]+$/ {exit 1} {keys++} END {if (!keys) exit 1}' \
  "$identity" || fail 'Provide a native age identity file.'
[[ $(stat -c '%s' -- "$manifest") -le 512 ]] || fail 'Unexpected manifest size.'
mapfile -t fields < "$manifest"
timestamp=${bundle##*/}
[[ -n "$timestamp" && "$timestamp" =~ ^[0-9]{8}T[0-9]{6}Z$ && ${#fields[@]} == 6 ]] || fail 'Invalid bundle name or manifest.'
[[ "${fields[0]}" == 'format=orderflow-logical-v1' && "${fields[1]}" == "captured_at=$timestamp" &&
  "${fields[2]}" == 'database=orderflow' && "${fields[3]}" == 'postgres_major=17' &&
  "${fields[4]}" =~ ^sha256=[a-f0-9]{64}$ && "${fields[5]}" =~ ^bytes=[1-9][0-9]*$ ]] ||
  fail 'Unexpected manifest metadata.'
[[ "${fields[5]}" == "bytes=$(stat -c '%s' -- "$archive")" &&
  "${fields[4]}" == "sha256=$(archive_digest "$archive")" ]] || fail 'Backup checksum or size mismatch.'
timeout -k 10s 20m age --decrypt --identity "$identity" "$archive" </dev/null >/dev/null 2>&1 ||
  fail 'Backup authentication failed.'

recovery="orderflow-dr-$timestamp-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
volume="$recovery-data"
if timeout 15s docker volume inspect "$volume" >/dev/null 2>&1; then
  fail 'Generated recovery volume already exists.'
fi
target=$(timeout -k 5s 30s docker run --detach --pull=never --name "$recovery" \
  --label io.orderflow.purpose=logical-recovery --network none --security-opt no-new-privileges \
  --mount "type=volume,source=$volume,target=/var/lib/postgresql/data" \
  --mount "type=bind,source=$here/recovery.pg_hba.conf,target=/run/recovery.pg_hba.conf,readonly" \
  --env POSTGRES_HOST_AUTH_METHOD=trust --env POSTGRES_DB=orderflow \
  "$pg_image" postgres -c listen_addresses= -c hba_file=/run/recovery.pg_hba.conf \
  -c reserved_connections=5 -c log_statement=none -c log_min_error_statement=panic \
  -c max_connections=64 2>/dev/null) || fail 'Could not start a fresh recovery container.'
[[ "$target" =~ ^[a-f0-9]{64}$ ]] || fail 'Unexpected recovery container identifier.'
preserve_on_failure() {
  if (( $? != 0 )); then
    timeout 30s docker stop "$target" >/dev/null 2>&1 || true
    printf 'Recovery did not pass. Retained stopped target %s for inspection.\n' "$recovery" >&2
  fi
}
trap preserve_on_failure EXIT
trap 'exit 1' INT TERM

state=$(timeout 15s docker inspect --format '{{.Config.Image}}|{{.HostConfig.NetworkMode}}|{{len .NetworkSettings.Networks}}|{{len .HostConfig.PortBindings}}|{{index .Config.Labels "io.orderflow.purpose"}}|{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}' "$target")
[[ "$state" == "$pg_image|none|1|0|logical-recovery|$volume" ]] || fail 'Recovery container isolation or identity check failed.'
for attempt in {1..60}; do
  if timeout 3s docker exec --user postgres "$target" sh -ec \
    'test "$(cat /proc/1/comm)" = postgres && pg_isready -q -d orderflow'; then
    break
  fi
  (( attempt < 60 )) || fail 'Recovery database readiness timed out.'
  sleep 1
done

local_client=(docker exec -i --user postgres "$target")
db=(--host=/var/run/postgresql --username=postgres --dbname=orderflow --no-password)
psql=(timeout -k 10s 20m "${local_client[@]}" psql -Xq "${db[@]}" --set=ON_ERROR_STOP=1)
state=$("${psql[@]}" -At -c "
  SELECT current_database(), session_user, inet_server_addr() IS NULL,
    current_setting('listen_addresses') = '', current_setting('server_version_num')::int / 10000,
    NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN ('public', 'information_schema') AND nspname !~ '^pg_'),
    NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'),
    NOT EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public'),
    NOT EXISTS (SELECT FROM pg_extension WHERE extname <> 'plpgsql'),
    NOT EXISTS (SELECT FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid());" 2>/dev/null) ||
  fail 'Recovery SQL identity check could not run.'
[[ "$state" == 'orderflow|postgres|t|t|17|t|t|t|t|t' ]] || fail 'Recovery database is not a fresh, local-only target.'

"${psql[@]}" --single-transaction --file=- >/dev/null 2>&1 <<'SQL' || fail 'Could not provision the isolated restore owner.'
CREATE ROLE orderflow_owner NOLOGIN;
GRANT CREATE ON DATABASE orderflow TO orderflow_owner;
ALTER SCHEMA public OWNER TO orderflow_owner;
SQL

if ! timeout -k 10s 20m age --decrypt --identity "$identity" "$archive" </dev/null 2>/dev/null |
  timeout -k 10s 20m "${local_client[@]}" pg_restore "${db[@]}" \
    --single-transaction --exit-on-error --no-owner --no-acl --role=orderflow_owner >/dev/null 2>&1; then
  fail 'Logical restore did not complete.'
fi

if ! {
  cat -- "$db_dir/prepare.sql" "$db_dir/finish.sql"
  printf '\nALTER ROLE orderflow_runtime NOLOGIN;\nALTER ROLE orderflow_migrator NOLOGIN;\n'
  printf 'ALTER ROLE orderflow_backup NOLOGIN;\nALTER ROLE orderflow_monitor NOLOGIN;\n'
} | "${psql[@]}" --single-transaction --set=runtime_connection_limit=40 --file=- >/dev/null 2>&1; then
  fail 'Could not restore access grants and apply the login hold.'
fi

"${psql[@]}" --file=- < "$here/validate.sql" >/dev/null 2>&1 || fail 'Restored database validation failed.'
record_success restore "$started"
printf 'Recovery checks passed. PostgreSQL remains isolated and application logins remain disabled.\n' >&2
printf '%s\n' "$recovery"
