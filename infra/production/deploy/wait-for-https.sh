#!/usr/bin/env bash
# wait-for-https.sh HOST PORT ADDRESS TIMEOUT_SECONDS PATH [CA_FILE]
# Waits, within a bound, until https://HOST:PORT/PATH (reached at ADDRESS)
# answers 2xx with a certificate trusted by the system store or CA_FILE.
# A new public certificate can take tens of seconds to be issued. Verification
# is never relaxed: an untrusted certificate keeps failing until the bound.
set -euo pipefail
[[ $# == 5 || $# == 6 ]] || { echo 'usage: wait-for-https.sh HOST PORT ADDRESS TIMEOUT PATH [CA_FILE]' >&2; exit 2; }
host=$1 port=$2 address=$3 timeout=$4 path=$5 ca=${6:-}
[[ "$host" =~ ^[A-Za-z0-9.-]+$ && "$port" =~ ^[1-9][0-9]{0,4}$ && "$timeout" =~ ^[1-9][0-9]{0,3}$ &&
  "$path" =~ ^/[A-Za-z0-9/_.-]*$ ]] || { echo 'wait-for-https: invalid argument' >&2; exit 2; }
tls=()
[[ -z "$ca" ]] || tls=(--cacert "$ca")

started=$SECONDS attempts=0 last=''
while :; do
  attempts=$((attempts + 1))
  if last=$(curl --silent --show-error --fail --max-time 5 "${tls[@]}" \
    --resolve "$host:$port:$address" --output /dev/null \
    "https://$host:$port$path" 2>&1); then
    (( attempts == 1 )) || echo "wait-for-https: $host ready after $((SECONDS - started))s ($attempts attempts)" >&2
    exit 0
  fi
  if (( SECONDS - started >= timeout )); then
    echo "wait-for-https: $host$path not ready within ${timeout}s after $attempts attempts; last error: ${last:-none}" >&2
    exit 1
  fi
  # Report progress sparsely; certificate issuance is the usual cause.
  (( attempts % 10 == 1 )) && echo "wait-for-https: waiting for $host ($last)" >&2
  sleep 2
done
