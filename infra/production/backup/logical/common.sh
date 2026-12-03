#!/usr/bin/env bash

readonly pg_image='postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73'
readonly archive_name='orderflow.dump.age'
readonly manifest_name='manifest.txt'
export LC_ALL=C

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

private_file() {
  local file=$1 mode
  [[ -f "$file" && ! -L "$file" && -r "$file" && -O "$file" ]] || return 1
  mode=$(stat -c '%a' -- "$file") || return 1
  (( (8#$mode & 077) == 0 ))
}

private_directory() {
  local directory=$1 mode
  [[ -d "$directory" && ! -L "$directory" && -O "$directory" ]] || return 1
  mode=$(stat -c '%a' -- "$directory") || return 1
  (( (8#$mode & 077) == 0 ))
}

archive_digest() {
  local digest
  digest=$(timeout -k 10s 20m sha256sum < "$1") || return 1
  printf '%s\n' "${digest%% *}"
}

validate_metrics_directory() {
  if [[ -n "${ORDERFLOW_BACKUP_METRICS_DIR:-}" ]]; then
    [[ -d "$ORDERFLOW_BACKUP_METRICS_DIR" && -w "$ORDERFLOW_BACKUP_METRICS_DIR" ]] ||
      fail 'Logical backup metrics directory is not writable.'
  fi
}

record_success() {
  local operation=$1 start=$2 temporary now metric
  [[ -n "${ORDERFLOW_BACKUP_METRICS_DIR:-}" ]] || return 0
  now=$(date +%s)
  metric="orderflow_logical_$operation"
  temporary=$(mktemp -- "$ORDERFLOW_BACKUP_METRICS_DIR/.${metric}.XXXXXXXX")
  printf '%s_last_success_timestamp_seconds %s\n%s_last_duration_seconds %s\n' \
    "$metric" "$now" "$metric" "$((now - start))" > "$temporary"
  chmod 0644 -- "$temporary"
  mv -fT -- "$temporary" "$ORDERFLOW_BACKUP_METRICS_DIR/$metric.prom"
}
