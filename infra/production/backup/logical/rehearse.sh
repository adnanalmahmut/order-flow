#!/usr/bin/env bash
set -euo pipefail
set +x
umask 077

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
db_dir="$here/../../database"
scratch=$(mktemp -d)
source_db="orderflow-logical-source-${scratch##*.}"
network="${source_db}-private"
recovery_name=''
cleanup() {
  docker stop "$source_db" >/dev/null 2>&1 || true
  if [[ -n "$recovery_name" ]]; then
    docker stop "$recovery_name" >/dev/null 2>&1 || true
  fi
  for file in age.identity pgpass; do
    [[ ! -f "$scratch/$file" ]] || unlink -- "$scratch/$file"
  done
  # A leaked network keeps its auto-assigned subnet and can collide with the
  # fixed production subnets. The source container is removed asynchronously.
  for _ in {1..20}; do
    docker network rm "$network" >/dev/null 2>&1 && break
    docker network inspect "$network" >/dev/null 2>&1 || break
    sleep 0.5
  done
}
trap cleanup EXIT
trap 'printf "Logical rehearsal failed at line %s\n" "$LINENO" >&2' ERR

# Check the two production entry points before starting any disposable services.
bash -n "$here/backup.sh"
bash -n "$here/restore.sh"
: "${ORDERFLOW_REHEARSAL_MIGRATOR_IMAGE:?Set to the checked-out commit’s built migrator image}"
pg_image='postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73'

mkdir "$scratch/bundles" "$scratch/metrics"
age-keygen -o "$scratch/age.identity" 2>/dev/null
age-keygen -y "$scratch/age.identity" > "$scratch/age.recipients"
backup_password=$(openssl rand -hex 32)
printf '%s:5432:orderflow:orderflow_backup:%s\n' "$source_db" "$backup_password" > "$scratch/pgpass"

docker network create --internal --label io.orderflow.purpose=logical-rehearsal "$network" >/dev/null
docker run --detach --rm --pull=never --name "$source_db" --network "$network" \
  --tmpfs /var/lib/postgresql/data --env POSTGRES_HOST_AUTH_METHOD=trust \
  --env POSTGRES_DB=orderflow "$pg_image" postgres -c reserved_connections=5 >/dev/null
for attempt in {1..60}; do
  if docker exec "$source_db" pg_isready -q -h 127.0.0.1 -U postgres -d orderflow; then
    break
  fi
  (( attempt < 60 )) || exit 1
  sleep 1
done

psql_source=(docker exec -i --user postgres "$source_db" psql -Xq --dbname=orderflow --set=ON_ERROR_STOP=1 --file=-)
"${psql_source[@]}" --set=runtime_connection_limit=40 < "$db_dir/prepare.sql" >/dev/null 2>&1
docker run --rm --pull=never --network "$network" \
  --env "MIGRATION_DATABASE_URL=postgres://orderflow_migrator@${source_db}:5432/orderflow" \
  "$ORDERFLOW_REHEARSAL_MIGRATOR_IMAGE" >/dev/null 2>&1
"${psql_source[@]}" < "$db_dir/finish.sql" >/dev/null 2>&1
printf '\\password orderflow_backup\n%s\n%s\n' "$backup_password" "$backup_password" |
  "${psql_source[@]}" >/dev/null 2>&1
unset backup_password
docker exec --user postgres "$source_db" sh -ec '
  printf "host orderflow orderflow_backup all scram-sha-256\n" > "$PGDATA/pg_hba.rehearsal"
  cat "$PGDATA/pg_hba.conf" >> "$PGDATA/pg_hba.rehearsal"
  mv "$PGDATA/pg_hba.rehearsal" "$PGDATA/pg_hba.conf"
  pg_ctl reload >/dev/null
'
"${psql_source[@]}" >/dev/null 2>&1 <<'SQL'
INSERT INTO auth."user" (id, name, email, updated_at)
VALUES ('logical-dr-customer', 'Recovery fixture', 'logical-dr@example.test', now());
INSERT INTO checkouts (id, customer_user_id, source_cart_id, source_cart_revision,
  idempotency_key, request_fingerprint, total_amount_minor, status, reservation_expires_at, confirmed_at)
VALUES ('00000000-0000-4000-8000-000000000001', 'logical-dr-customer',
  '00000000-0000-4000-8000-000000000002', 1, '00000000-0000-4000-8000-000000000003',
  'logical-dr-fixture', 1000, 'confirmed', now() + interval '1 hour', now());
INSERT INTO payments (id, checkout_id, customer_user_id, provider, provider_scope, provider_payment_id,
  expected_amount_minor, collection_status, application_status, captured_amount_minor, captured_at, applied_at)
VALUES ('00000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-000000000001',
  'logical-dr-customer', 'stripe_test', 'logical-dr-fixture', 'logical-dr-fixture',
  1000, 'captured', 'applied', 1000, now(), now());
SQL

expired=$(date -u -d '15 days ago' +%Y%m%dT%H%M%SZ)
mkdir -- "$scratch/bundles/$expired"
printf 'format=orderflow-logical-v1\ncaptured_at=%s\n' "$expired" > "$scratch/bundles/$expired/manifest.txt"
printf 'retention-test-archive' > "$scratch/bundles/$expired/orderflow.dump.age"
stale_partial="$scratch/bundles/.incomplete.Stale123"
recent_partial="$scratch/bundles/.incomplete.Fresh123"
foreign_partial="$scratch/bundles/.incomplete.Other123"
mkdir -- "$stale_partial" "$recent_partial" "$foreign_partial"
printf 'interrupted-archive' > "$stale_partial/orderflow.dump.age"
printf 'recent-archive' > "$recent_partial/orderflow.dump.age"
ln -s -- "$recent_partial/orderflow.dump.age" "$foreign_partial/orderflow.dump.age"
touch -d '15 days ago' -- "$stale_partial" "$stale_partial/orderflow.dump.age" "$recent_partial" "$foreign_partial"
export ORDERFLOW_BACKUP_METRICS_DIR="$scratch/metrics"
backup_begin=$SECONDS
ORDERFLOW_BACKUP_DIR="$scratch/bundles" ORDERFLOW_BACKUP_HOST="$source_db" \
  ORDERFLOW_BACKUP_NETWORK="$network" ORDERFLOW_BACKUP_SSLMODE=disable \
  ORDERFLOW_BACKUP_PGPASS_FILE="$scratch/pgpass" ORDERFLOW_BACKUP_RECIPIENTS_FILE="$scratch/age.recipients" \
  bash "$here/backup.sh"
backup_seconds=$((SECONDS - backup_begin))
bundle=("$scratch/bundles/"20*T*Z)
[[ ${#bundle[@]} == 1 && -s "${bundle[0]}/orderflow.dump.age" ]]
[[ ! -e "$scratch/bundles/$expired" ]]
[[ ! -e "$stale_partial" && -f "$recent_partial/orderflow.dump.age" && -L "$foreign_partial/orderflow.dump.age" ]]
[[ -s "$scratch/metrics/orderflow_logical_backup.prom" ]]

restore_begin=$SECONDS
recovery_name=$(bash "$here/restore.sh" "${bundle[0]}" "$scratch/age.identity")
restore_seconds=$((SECONDS - restore_begin))
[[ "$recovery_name" == orderflow-dr-* ]]
[[ -s "$scratch/metrics/orderflow_logical_restore.prom" ]]
[[ $(docker inspect --format '{{.HostConfig.NetworkMode}}' "$recovery_name") == none ]]
docker exec -i --user postgres "$recovery_name" psql -Xq --dbname=orderflow \
  --set=ON_ERROR_STOP=1 --file=- >/dev/null 2>&1 <<'SQL'
DO $$ BEGIN
  IF (SELECT count(*) FROM auth."user" WHERE id = 'logical-dr-customer') <> 1 THEN
    RAISE EXCEPTION 'restored fixture missing';
  END IF;
  IF (SELECT count(*) FROM payments WHERE customer_user_id = 'logical-dr-customer'
      AND collection_status = 'captured' AND captured_amount_minor = 1000) <> 1 THEN
    RAISE EXCEPTION 'restored payment missing';
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname LIKE 'orderflow_%' AND rolcanlogin) THEN
    RAISE EXCEPTION 'application roles can log in';
  END IF;
  IF NOT has_table_privilege('orderflow_runtime', 'public.checkouts', 'INSERT') OR
     NOT has_table_privilege('orderflow_backup', 'drizzle.__drizzle_migrations', 'SELECT') OR
     has_table_privilege('orderflow_backup', 'public.checkouts', 'INSERT') THEN
    RAISE EXCEPTION 'role grants did not survive recovery';
  END IF;
END $$;
SQL

recovery_sql=(docker exec -i --user postgres "$recovery_name" psql -Xq --dbname=orderflow --set=ON_ERROR_STOP=1 --file=-)
"${recovery_sql[@]}" < "$here/payment-review.sql" >/dev/null 2>&1
if output=$({
  cat <<'SQL'
BEGIN;
INSERT INTO checkouts (id, customer_user_id, source_cart_id, source_cart_revision,
  idempotency_key, request_fingerprint, total_amount_minor, status, reservation_expires_at, confirmed_at)
VALUES ('00000000-0000-4000-8000-000000000005', 'logical-dr-customer',
  '00000000-0000-4000-8000-000000000006', 1, '00000000-0000-4000-8000-000000000007',
  'logical-dr-missing-payment', 1000, 'confirmed', now() + interval '1 hour', now());
SQL
  sed '1d;$d' "$here/validate.sql"
} | "${recovery_sql[@]}" 2>&1); then
  printf 'Financial invariant accepted a confirmed checkout without payment\n' >&2
  exit 1
fi
[[ "$output" == *'Confirmed checkout, payment or refund invariant failed'* ]]

damaged="$scratch/${bundle[0]##*/}"
cp -a -- "${bundle[0]}" "$damaged"
printf 'corrupt' >> "$damaged/orderflow.dump.age"
if output=$(bash "$here/restore.sh" "$damaged" "$scratch/age.identity" 2>&1); then
  printf 'Tampered backup was accepted\n' >&2
  exit 1
fi
[[ "$output" == 'Backup checksum or size mismatch.' ]]
digest=$(sha256sum < "$damaged/orderflow.dump.age")
sed -i -e "s/^sha256=.*/sha256=${digest%% *}/" \
  -e "s/^bytes=.*/bytes=$(stat -c '%s' -- "$damaged/orderflow.dump.age")/" "$damaged/manifest.txt"
if output=$(bash "$here/restore.sh" "$damaged" "$scratch/age.identity" 2>&1); then
  printf 'Tampered backup with recomputed checksum was accepted\n' >&2
  exit 1
fi
[[ "$output" == 'Backup authentication failed.' ]]

printf 'Logical rehearsal passed: backup=%ss restore=%ss target=%s\n' "$backup_seconds" "$restore_seconds" "$recovery_name"
