#!/usr/bin/env bash
set +x
set -euo pipefail

if (( $# != 0 )); then
  printf 'This rehearsal takes no sources, targets, or database URLs.\n' >&2
  exit 2
fi

unset DOCKER_HOST DOCKER_CONTEXT
docker=(docker --host unix:///var/run/docker.sock)
image=orderflow-postgres-pgbackrest:pg17-2.58.0
"${docker[@]}" image inspect "$image" >/dev/null

umask 077
scratch="$(mktemp -d /tmp/orderflow-pitr.XXXXXXXX)"
source_id=
recovery_id=
cleanup() {
  if [[ -n "$recovery_id" ]]; then
    "${docker[@]}" exec --user postgres "$recovery_id" pg_ctl -m fast -t 10 stop >/dev/null 2>&1 || true
    "${docker[@]}" stop -t 10 "$recovery_id" >/dev/null || true
  fi
  if [[ -n "$source_id" ]]; then
    "${docker[@]}" stop -t 10 "$source_id" >/dev/null || true
  fi
  for secret in admin cipher; do
    [[ ! -f "$scratch/$secret" ]] || unlink "$scratch/$secret"
  done
}
trap cleanup EXIT

openssl rand -hex 32 > "$scratch/admin"
openssl rand -base64 48 > "$scratch/cipher"
# Bind-mounted files must reach both container UIDs. The host parent is 0700.
chmod 0444 "$scratch/admin" "$scratch/cipher"
mkdir "$scratch/repository"
"${docker[@]}" run --rm --pull=never --network none --entrypoint sh \
  --mount "type=bind,src=$scratch/repository,dst=/var/lib/pgbackrest" "$image" \
  -ec 'chown postgres:postgres /var/lib/pgbackrest; chmod 0700 /var/lib/pgbackrest'

shared=(
  --rm --pull=never --network none
  --tmpfs /var/lib/postgresql/data:nosuid,nodev,uid=70,gid=70,mode=0700
  --tmpfs /var/run/postgresql:nosuid,nodev,uid=70,gid=70,mode=0775
  --mount "type=bind,src=$scratch/cipher,dst=/run/secrets/pgbackrest_repo1_cipher_pass,readonly"
)
source_id="$("${docker[@]}" run -d "${shared[@]}" \
  --mount "type=bind,src=$scratch/repository,dst=/var/lib/pgbackrest" \
  --mount "type=bind,src=$scratch/admin,dst=/run/secrets/postgres_admin_password,readonly" \
  --env POSTGRES_DB=orderflow_pitr_rehearsal \
  --env POSTGRES_PASSWORD_FILE=/run/secrets/postgres_admin_password \
  --env 'POSTGRES_INITDB_ARGS=--auth-local=peer --auth-host=scram-sha-256' \
  "$image" -c archive_mode=on -c archive_timeout=60s \
  -c 'archive_command=timeout -k 5 45 /usr/local/bin/orderflow-pgbackrest archive-push "%p"')"
source_exec=("${docker[@]}" exec --user postgres "$source_id")
sql_flags=(-XqAt --set=ON_ERROR_STOP=1 --username=postgres --dbname=orderflow_pitr_rehearsal)
source_sql=("${source_exec[@]}" psql "${sql_flags[@]}")

ready=0
for _ in {1..40}; do
  if "${source_exec[@]}" pg_isready -q -h 127.0.0.1 -U postgres -d orderflow_pitr_rehearsal; then
    ready=1
    break
  fi
  sleep 1
done
(( ready == 1 ))

"${source_sql[@]}" -c 'CREATE TABLE recovery_marker (label text PRIMARY KEY, recorded_at timestamptz DEFAULT clock_timestamp())'
"${source_exec[@]}" orderflow-pgbackrest stanza-create
"${source_exec[@]}" orderflow-pgbackrest check
"${source_exec[@]}" orderflow-pgbackrest --repo=1 --type=full backup
label="$("${source_exec[@]}" sh -ec 'orderflow-pgbackrest --repo=1 --output=json info | jq -er ".[0].backup[-1] | select(.type == \"full\" and .error != true) | .label"')"

"${source_sql[@]}" -c "INSERT INTO recovery_marker (label) VALUES ('before-target')" >/dev/null
retained_commit_ms="$(date +%s%3N)"
target="$("${source_sql[@]}" -c "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'")"
"${source_sql[@]}" -c "INSERT INTO recovery_marker (label) VALUES ('after-target')" >/dev/null
test "$("${source_sql[@]}" -c 'SELECT count(*) FROM recovery_marker')" = 2

# Wait for the regular archive timeout. A pgBackRest check would force a switch
# and understate the time until an ordinary commit becomes recoverable.
segment="$("${source_sql[@]}" -c 'SELECT pg_walfile_name(pg_current_wal_lsn())')"
[[ "$segment" =~ ^[A-F0-9]{24}$ ]]
deadline=$((SECONDS + 95))
while [[ "$("${source_sql[@]}" -c "SELECT COALESCE(last_archived_wal >= '$segment', false)::int FROM pg_stat_archiver")" != 1 ]]; do
  if (( SECONDS >= deadline )); then
    printf 'The normal archive timeout did not archive the expected WAL segment\n' >&2
    exit 1
  fi
  sleep 1
done
archive_confirmed_ms="$(date +%s%3N)"
"${source_exec[@]}" orderflow-pgbackrest --repo=1 --output=text verify
metrics="$("${source_exec[@]}" orderflow-pgbackrest-metrics)"
printf '%s\n' "$metrics" | grep -Fx 'orderflow_pgbackrest_repository_healthy{repository="1"} 1'
printf '%s\n' "$metrics" | grep -E '^orderflow_pgbackrest_backup_age_seconds\{repository="1"\} [0-9]+$'
printf '%s\n' "$metrics" | grep -Fx 'orderflow_postgres_wal_archive_pending_segments 0'

started_ms="$(date +%s%3N)"
recovery_id="$("${docker[@]}" run -d "${shared[@]}" \
  --mount "type=bind,src=$scratch/repository,dst=/var/lib/pgbackrest,readonly" \
  --entrypoint sh "$image" -ec 'chown postgres:postgres "$PGDATA"; chmod 0700 "$PGDATA"; exec sleep 300')"
recovery_exec=("${docker[@]}" exec --user postgres "$recovery_id")
"${recovery_exec[@]}" orderflow-pgbackrest --repo=1 --set="$label" \
  --type=time --target="$target" --target-timeline=current --target-action=promote \
  --archive-mode=off \
  --recovery-option='restore_command=timeout -k 5 45 /usr/local/bin/orderflow-pgbackrest --repo=1 archive-get %f "%p"' \
  restore
"${recovery_exec[@]}" pg_ctl -w -t 90 -l /tmp/recovery.log \
  -o "-c listen_addresses='' -c archive_mode=off" start
# pg_ctl returns at the first read-only connection; wait for promotion.
deadline=$((SECONDS + 180))
until [[ "$("${recovery_exec[@]}" psql -XqAt -U postgres -d postgres -c 'SELECT pg_is_in_recovery()' 2>/dev/null)" == f ]]; do
  (( SECONDS < deadline )) || { printf 'Recovery did not reach its target\n' >&2; exit 1; }
  sleep 1
done
recovered="$("${recovery_exec[@]}" psql "${sql_flags[@]}" -c "SELECT pg_is_in_recovery()::int, string_agg(label, ',' ORDER BY label) FROM recovery_marker")"
test "$recovered" = '0|before-target'
finished_ms="$(date +%s%3N)"

printf 'PITR recovered only the pre-target marker. Backup %s, target %s UTC.\n' "$label" "$target"
printf 'Retained commit to confirmed WAL archive (RPO proxy): %s ms. Verified restore RTO: %s ms.\n' \
  "$((archive_confirmed_ms - retained_commit_ms))" "$((finished_ms - started_ms))"
