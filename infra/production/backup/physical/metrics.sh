#!/bin/sh
set -eu

# info yields a repository status even when no successful backup exists.
info="$(timeout -k 5 60 orderflow-pgbackrest --output=json info)"
expected_repositories=1
if [ "${ORDERFLOW_PGBACKREST_R2:-0}" = 1 ]; then
  expected_repositories=2
fi
printf '%s\n' "$info" | jq -er --argjson expected "$expected_repositories" '
  if length != 1 or .[0].name != "orderflow" or (.[0].repo | length) != $expected
  then error("Unexpected pgBackRest repository metadata")
  else .[0] as $stanza |
    $stanza.repo[] as $repo |
    ([
      $stanza.backup[] |
      select(.database["repo-key"] == $repo.key and .error != true) |
      .timestamp.stop
    ] | max) as $latest |
    "orderflow_pgbackrest_repository_healthy{repository=\"\($repo.key)\"} \(if $repo.status.code == 0 and $latest != null then 1 else 0 end)",
    (if $latest != null then
      "orderflow_pgbackrest_backup_age_seconds{repository=\"\($repo.key)\"} \(([0, ((now | floor) - $latest)] | max))"
    else empty end)
  end
'

PGCONNECT_TIMEOUT=5 psql -X -Aqt --host=/var/run/postgresql --dbname=postgres --username=postgres \
  --set=ON_ERROR_STOP=1 <<'SQL'
SET statement_timeout = '10s';
WITH pending AS (
  SELECT count(*) AS segments, min((pg_stat_file('pg_wal/archive_status/' || name, true)).modification) AS oldest
  FROM pg_ls_dir('pg_wal/archive_status') AS status(name)
  WHERE name LIKE '%.ready'
), summary AS (
  SELECT pending.segments,
    GREATEST(0, COALESCE(EXTRACT(epoch FROM clock_timestamp() - pending.oldest)::bigint, 0)) AS oldest_pending,
    COALESCE(EXTRACT(epoch FROM last_archived_time)::bigint, 0) AS last_success,
    COALESCE(EXTRACT(epoch FROM last_failed_time)::bigint, 0) AS last_failure,
    failed_count
  FROM pg_stat_archiver, pending
)
SELECT 'orderflow_postgres_wal_archive_pending_segments ' || segments FROM summary
UNION ALL SELECT 'orderflow_postgres_wal_archive_oldest_pending_seconds ' || oldest_pending FROM summary
UNION ALL SELECT 'orderflow_postgres_wal_archive_last_success_timestamp_seconds ' || last_success FROM summary
UNION ALL SELECT 'orderflow_postgres_wal_archive_last_failure_timestamp_seconds ' || last_failure FROM summary
UNION ALL SELECT 'orderflow_postgres_wal_archive_failed_total ' || failed_count FROM summary;
SQL
