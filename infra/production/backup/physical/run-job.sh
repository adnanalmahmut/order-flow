#!/usr/bin/env bash
set +x
set -euo pipefail

job="${1:-}"
case "$job" in
  full | verify | metrics) ;;
  *) printf 'Usage: %s {full|verify|metrics}\n' "$0" >&2; exit 2 ;;
esac

physical_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
flags=(-f "$physical_dir/../../database/compose.yaml" -f "$physical_dir/compose.yaml")
repositories=(1)
if [[ "${ORDERFLOW_PGBACKREST_R2:-0}" == 1 ]]; then
  flags+=(-f "$physical_dir/compose.r2.yaml")
  repositories+=(2)
fi
run=(docker compose "${flags[@]}" exec -T --user postgres postgres)

if [[ "$job" == metrics ]]; then
  directory="${ORDERFLOW_BACKUP_TEXTFILE_DIRECTORY:-/var/lib/node_exporter/textfile_collector}"
  scratch="$(mktemp "$directory/.orderflow_pgbackrest.XXXXXXXX")"
  trap '[[ ! -f "$scratch" ]] || unlink "$scratch"' EXIT
  status=0
  if "${run[@]}" orderflow-pgbackrest-metrics > "$scratch"; then
    printf 'orderflow_pgbackrest_metrics_collection_success 1\n' >> "$scratch"
  else
    printf 'orderflow_pgbackrest_metrics_collection_success 0\n' > "$scratch"
    status=1
  fi
  chmod 0644 "$scratch"
  mv -T -- "$scratch" "$directory/orderflow_pgbackrest.prom"
  exit "$status"
fi

status=0
for repository in "${repositories[@]}"; do
  if [[ "$job" == full ]]; then
    "${run[@]}" orderflow-pgbackrest --repo="$repository" --type=full backup || status=1
  else
    "${run[@]}" orderflow-pgbackrest --repo="$repository" --output=text verify || status=1
  fi
done
exit "$status"
