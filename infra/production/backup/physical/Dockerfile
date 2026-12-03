FROM postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73 AS postgres-base

FROM postgres-base AS packages
RUN apk add --no-cache pgbackrest=2.58.0-r0

FROM postgres-base
# The packaged tool also pulls in a newer server. Keep only its binary and use
# the pinned PostgreSQL 17 base's libpq with the additional runtime libraries.
RUN apk add --no-cache libbz2=1.0.8-r6 libssh2=1.11.1-r4 jq=1.8.2-r0
COPY --from=packages /usr/bin/pgbackrest /usr/bin/pgbackrest
RUN pgbackrest version && postgres --version

RUN mkdir -p /etc/orderflow/pgbackrest.d /etc/orderflow/pgbackrest-r2.d
COPY pgbackrest.conf /etc/orderflow/pgbackrest.conf
# Read only when ORDERFLOW_PGBACKREST_R2=1, so no host path is mounted for it.
COPY repo2.conf /etc/orderflow/pgbackrest-r2.d/repo2.conf
COPY --chmod=0755 pgbackrest.sh /usr/local/bin/orderflow-pgbackrest
COPY --chmod=0755 metrics.sh /usr/local/bin/orderflow-pgbackrest-metrics
