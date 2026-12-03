#!/bin/sh
set -eu

password=$(cat /run/secrets/redis_password)
case "$password" in
  *[!a-fA-F0-9]*|'') echo 'Expected a hexadecimal Redis password' >&2; exit 1 ;;
esac
test "${#password}" -ge 64 || { echo 'Redis password must have at least 64 hexadecimal characters' >&2; exit 1; }
printf '%s' "$REDIS_MAXMEMORY" | grep -Eq '^[1-9][0-9]*[kmg]b$' ||
  { echo 'Invalid REDIS_MAXMEMORY' >&2; exit 1; }

umask 077
printf '%s\n' \
  'bind 0.0.0.0' \
  'protected-mode yes' \
  'port 6379' \
  'dir /data' \
  'appendonly yes' \
  'appendfsync everysec' \
  'save ""' \
  "maxmemory $REDIS_MAXMEMORY" \
  'maxmemory-policy noeviction' \
  "requirepass $password" > /tmp/orderflow-redis.conf

exec redis-server /tmp/orderflow-redis.conf
