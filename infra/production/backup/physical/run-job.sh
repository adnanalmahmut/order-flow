#!/usr/bin/env bash
set +x
set -euo pipefail

job="${1:-}"
case "$job" in
  stanza | full | verify | metrics) ;;
  *) printf 'Usage: %s {stanza|full|verify|metrics}\n' "$0" >&2; exit 2 ;;
esac

# The PostgreSQL container is found through its Compose labels, so the same job
# serves the separate database host (project orderflow-database) and the single
# host, where PostgreSQL runs in the application project with the physical
# backup overlay. Set ORDERFLOW_POSTGRES_COMPOSE_PROJECT for the single host.
project="${ORDERFLOW_POSTGRES_COMPOSE_PROJECT:-orderflow-database}"
[[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || { printf 'Invalid Compose project name\n' >&2; exit 2; }

postgres_container() {
  local -a ids
  mapfile -t ids < <(docker ps --filter "label=com.docker.compose.project=$project" \
    --filter label=com.docker.compose.service=postgres --format '{{.ID}}')
  (( ${#ids[@]} == 1 )) || { printf 'Expected one running PostgreSQL in project %s\n' "$project" >&2; return 1; }
  # Only the pgBackRest image carries the wrapper and archive configuration.
  [[ "$(docker inspect --format '{{.Config.Image}}' "${ids[0]}")" == orderflow-postgres-pgbackrest:* ]] ||
    { printf 'PostgreSQL in project %s does not run the pgBackRest image\n' "$project" >&2; return 1; }
  printf '%s\n' "${ids[0]}"
}

if [[ "$job" == metrics ]]; then
  directory="${ORDERFLOW_BACKUP_TEXTFILE_DIRECTORY:-/var/lib/node_exporter/textfile_collector}"
  scratch="$(mktemp "$directory/.orderflow_pgbackrest.XXXXXXXX")"
  trap '[[ ! -f "$scratch" ]] || unlink "$scratch"' EXIT
  status=0
  if container="$(postgres_container)" &&
    docker exec -i --user postgres "$container" orderflow-pgbackrest-metrics > "$scratch"; then
    printf 'orderflow_pgbackrest_metrics_collection_success 1\n' >> "$scratch"
  else
    printf 'orderflow_pgbackrest_metrics_collection_success 0\n' > "$scratch"
    status=1
  fi
  chmod 0644 "$scratch"
  mv -T -- "$scratch" "$directory/orderflow_pgbackrest.prom"
  exit "$status"
fi

container="$(postgres_container)"
run=(docker exec -i --user postgres "$container")
repositories=(1)
# The container's own configuration decides whether the R2 repository exists.
if docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$container" |
  grep -qx 'ORDERFLOW_PGBACKREST_R2=1'; then
  repositories+=(2)
fi

status=0
case "$job" in
  stanza)
    "${run[@]}" orderflow-pgbackrest stanza-create
    "${run[@]}" orderflow-pgbackrest check
    ;;
  full)
    for repository in "${repositories[@]}"; do
      "${run[@]}" orderflow-pgbackrest --repo="$repository" --type=full backup || status=1
    done
    ;;
  verify)
    for repository in "${repositories[@]}"; do
      "${run[@]}" orderflow-pgbackrest --repo="$repository" --output=text verify || status=1
    done
    ;;
esac
exit "$status"
