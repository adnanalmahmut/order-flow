#!/usr/bin/env bash
set -euo pipefail
set +x
umask 077

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source "$here/common.sh"
started=$(date +%s)

storage=${ORDERFLOW_BACKUP_DIR:?Set a protected backup directory}
pg_host=${ORDERFLOW_BACKUP_HOST:?Set the PostgreSQL hostname}
pg_network=${ORDERFLOW_BACKUP_NETWORK:?Set the private Docker network or host}
pg_passfile=${ORDERFLOW_BACKUP_PGPASS_FILE:?Set the protected PostgreSQL password file}
recipients=${ORDERFLOW_BACKUP_RECIPIENTS_FILE:?Set the age public recipient file}
pg_port=${ORDERFLOW_BACKUP_PORT:-5432}
sslmode=${ORDERFLOW_BACKUP_SSLMODE:-verify-full}
retention_days=${ORDERFLOW_BACKUP_RETENTION_DAYS:-14}

private_directory "$storage" || fail 'Backup directory must be owned by this user and private.'
private_file "$pg_passfile" || fail 'PostgreSQL password file must be owned by this user and private.'
private_file "$recipients" || fail 'Age recipient file must be owned by this user and protected against replacement.'
awk '/^($|#)/ {next} !/^age1[0-9a-z]+$/ {exit 1} {recipients++} END {if (!recipients) exit 1}' \
  "$recipients" || fail 'Provide native age public recipients only.'
[[ "$pg_host" =~ ^[A-Za-z0-9._:-]+$ && "$pg_network" =~ ^[A-Za-z0-9_.-]+$ ]] ||
  fail 'Invalid PostgreSQL host or Docker network.'
[[ "$pg_port" =~ ^[1-9][0-9]{0,4}$ ]] && (( pg_port <= 65535 )) || fail 'Invalid PostgreSQL port.'
[[ "$retention_days" =~ ^[1-9][0-9]{0,3}$ ]] || fail 'Retention must be 1 to 9999 days.'
validate_metrics_directory

pg_passfile=$(realpath -- "$pg_passfile")
[[ "$pg_passfile" != *,* ]] || fail 'Unsupported password file path.'
client=(
  docker run --rm --pull=never --read-only --cap-drop=ALL --security-opt no-new-privileges
  --user "$(id -u):$(id -g)" --network "$pg_network"
  --mount "type=bind,source=$pg_passfile,target=/run/pgpass,readonly"
  --env PGPASSFILE=/run/pgpass --env PGCONNECT_TIMEOUT=5 --env PGGSSENCMODE=disable
  --env "PGSSLMODE=$sslmode"
)
case "$sslmode" in
  verify-full)
    ca=${ORDERFLOW_BACKUP_CA_FILE:?Set the trusted PostgreSQL CA file}
    [[ -f "$ca" && -r "$ca" ]] || fail 'PostgreSQL CA file is missing.'
    ca=$(realpath -- "$ca")
    [[ "$ca" != *,* ]] || fail 'Unsupported PostgreSQL CA file path.'
    client+=(--mount "type=bind,source=$ca,target=/run/postgresql-ca.pem,readonly" --env PGSSLROOTCERT=/run/postgresql-ca.pem)
    ;;
  disable) ;; # Only a local Compose network or authenticated WireGuard route.
  *) fail 'Choose verify-full or disable for the approved private transport.' ;;
esac
connect=(--host="$pg_host" --port="$pg_port" --username=orderflow_backup --dbname=orderflow --no-password)

exec 9> "$storage/.backup.lock"
flock -n 9 || fail 'A logical backup is already running.'
timestamp=$(date -u +%Y%m%dT%H%M%SZ)
destination="$storage/$timestamp"
[[ ! -e "$destination" && ! -L "$destination" ]] || fail 'Backup timestamp already exists.'
temporary=$(mktemp -d -- "$storage/.incomplete.XXXXXXXX")
cleanup() {
  if [[ -d "$temporary" ]]; then
    for file in "$archive_name" "$manifest_name"; do
      [[ ! -e "$temporary/$file" ]] || unlink -- "$temporary/$file"
    done
    rmdir -- "$temporary"
  fi
}
trap cleanup EXIT
trap 'exit 1' INT TERM

for attempt in {1..3}; do
  if state=$(timeout -k 5s 30s "${client[@]}" --entrypoint psql "$pg_image" -XAt \
    "${connect[@]}" -c "select current_database(), current_user, current_setting('server_version_num')::int / 10000" 2>/dev/null) &&
    [[ "$state" == 'orderflow|orderflow_backup|17' ]] &&
    timeout -k 10s 20m "${client[@]}" --entrypoint pg_dump "$pg_image" "${connect[@]}" \
      --format=custom --lock-wait-timeout=10s 2>/dev/null |
      timeout -k 10s 20m age --recipients-file "$recipients" > "$temporary/$archive_name" 2>/dev/null; then
    break
  fi
  printf 'Logical backup attempt %s failed.\n' "$attempt" >&2
  (( attempt < 3 )) || exit 1
  sleep "$((attempt * 5))"
done

archive="$temporary/$archive_name"
[[ -s "$archive" ]] || fail 'Encrypted archive is empty.'
checksum=$(archive_digest "$archive") || fail 'Could not hash the encrypted archive.'
bytes=$(stat -c '%s' -- "$archive") || fail 'Could not determine the encrypted archive size.'
printf 'format=orderflow-logical-v1\ncaptured_at=%s\ndatabase=orderflow\npostgres_major=17\nsha256=%s\nbytes=%s\n' \
  "$timestamp" "$checksum" "$bytes" > "$temporary/$manifest_name"
sync -f -- "$temporary"
mv -T -- "$temporary" "$destination"
sync -f -- "$storage"

cutoff_epoch=$(date -u -d "$retention_days days ago" +%s)
cutoff=$(date -u -d "@$cutoff_epoch" +%Y%m%dT%H%M%SZ)
shopt -s dotglob nullglob
for bundle in "$storage/"20*T*Z; do
  name=${bundle##*/}
  [[ "$name" =~ ^[0-9]{8}T[0-9]{6}Z$ && "$name" < "$cutoff" ]] || continue
  private_directory "$bundle" && private_file "$bundle/$archive_name" && private_file "$bundle/$manifest_name" || continue
  entries=("$bundle/"*)
  [[ ${#entries[@]} == 2 ]] || continue
  grep -qx 'format=orderflow-logical-v1' "$bundle/$manifest_name" || continue
  grep -qx "captured_at=$name" "$bundle/$manifest_name" || continue
  unlink -- "$bundle/$archive_name"
  unlink -- "$bundle/$manifest_name"
  rmdir -- "$bundle"
done

for bundle in "$storage/".incomplete.*; do
  name=${bundle##*/}
  [[ "$name" =~ ^\.incomplete\.[A-Za-z0-9]{8}$ ]] || continue
  private_directory "$bundle" || continue
  modified=$(stat -c '%Y' -- "$bundle") || continue
  (( modified < cutoff_epoch )) || continue

  entries=("$bundle/"*)
  for entry in "${entries[@]}"; do
    case "${entry##*/}" in
      "$archive_name" | "$manifest_name") ;;
      *) continue 2 ;;
    esac
    private_file "$entry" || continue 2
    read -r modified links < <(stat -c '%Y %h' -- "$entry") || continue 2
    (( modified < cutoff_epoch && links == 1 )) || continue 2
  done

  for entry in "${entries[@]}"; do
    unlink -- "$entry"
  done
  rmdir -- "$bundle"
done
shopt -u dotglob nullglob

record_success backup "$started"
printf 'Logical backup published: %s\n' "$timestamp"
