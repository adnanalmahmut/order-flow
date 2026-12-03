#!/usr/bin/env bash
set +x
set -euo pipefail

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

if (( $# < 2 )); then
  fail "Usage: $0 {prepare|finish} SECRET_DIR [-- COMPOSE_OPTIONS...]"
fi

phase="$1"
secret_dir="$2"
shift 2
case "$phase" in
  prepare | finish) ;;
  *) fail 'Choose prepare or finish.' ;;
esac

if (( $# > 0 )); then
  [[ "$1" == -- ]] || fail 'Place -- before Docker Compose options.'
  shift
fi

database_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
psql=(
  docker compose "$@" exec -T --user postgres
  -e 'PGOPTIONS=-c log_statement=none -c log_min_error_statement=panic'
  postgres psql -X -q --single-transaction
  --host=/var/run/postgresql --dbname=orderflow --username=postgres
  --set=ON_ERROR_STOP=1 --set=VERBOSITY=terse --file=-
)

if [[ "$phase" == finish ]]; then
  "${psql[@]}" < "$database_dir/finish.sql" >/dev/null
  printf 'PostgreSQL auth and backup grants are ready.\n'
  exit
fi

runtime_limit="${POSTGRES_RUNTIME_CONNECTION_LIMIT:-40}"
[[ "$runtime_limit" =~ ^[1-9][0-9]{0,5}$ ]] ||
  fail 'POSTGRES_RUNTIME_CONNECTION_LIMIT must be a positive integer.'

roles=(runtime migrator backup monitor)
passwords=()
declare -A used_passwords=()
for role in "${roles[@]}"; do
  file="$secret_dir/postgres_${role}_password"
  [[ -f "$file" && -r "$file" ]] || fail "Missing readable secret file $file"
  mode="$(stat -Lc '%a' -- "$file")"
  (( (8#$mode & 077) == 0 )) || fail "Remove group and other permissions from $file"
  password="$(< "$file")"
  [[ "$password" =~ ^[A-Za-z0-9_-]{32,128}$ ]] ||
    fail "Expected one URL-safe password of 32 to 128 characters in $file"
  [[ ! -v 'used_passwords[$password]' ]] ||
    fail "Use a different password for each PostgreSQL login. Check $file"
  used_passwords["$password"]=1
  passwords+=("$password")
done
unset password used_passwords

{
  cat -- "$database_dir/prepare.sql"
  # psql sends a SCRAM verifier over the local socket without putting plaintext in SQL.
  for index in "${!roles[@]}"; do
    printf '\\password orderflow_%s\n%s\n%s\n' "${roles[index]}" "${passwords[index]}" "${passwords[index]}"
  done
} | "${psql[@]}" --set="runtime_connection_limit=$runtime_limit" >/dev/null

printf 'PostgreSQL login roles and public grants are ready.\n'
