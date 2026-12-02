#!/bin/sh
set -eu

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
  CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
  COMMENT ON DATABASE "$POSTGRES_DB" IS 'orderflow:perf:isolated:v1';
EOSQL
