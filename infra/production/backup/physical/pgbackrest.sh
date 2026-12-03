#!/bin/sh
set +x
set -eu

read_secret() {
  value="$(cat "$1" 2>/dev/null)" || value=
  case "$value" in
    ''|*'
'*) printf 'Missing or invalid pgBackRest secret %s\n' "$1" >&2; return 1 ;;
  esac
  printf '%s' "$value"
}

PGBACKREST_REPO1_CIPHER_PASS="$(read_secret /run/secrets/pgbackrest_repo1_cipher_pass)"
export PGBACKREST_REPO1_CIPHER_PASS

include=/etc/orderflow/pgbackrest.d
if [ "${ORDERFLOW_PGBACKREST_R2:-0}" = 1 ]; then
  include=/etc/orderflow/pgbackrest-r2.d
  PGBACKREST_REPO2_CIPHER_PASS="$(read_secret /run/secrets/pgbackrest_repo2_cipher_pass)"
  PGBACKREST_REPO2_S3_KEY="$(read_secret /run/secrets/pgbackrest_repo2_s3_key)"
  PGBACKREST_REPO2_S3_KEY_SECRET="$(read_secret /run/secrets/pgbackrest_repo2_s3_key_secret)"
  export PGBACKREST_REPO2_CIPHER_PASS PGBACKREST_REPO2_S3_KEY PGBACKREST_REPO2_S3_KEY_SECRET
fi

exec pgbackrest --config=/etc/orderflow/pgbackrest.conf \
  --config-include-path="$include" --stanza=orderflow "$@"
