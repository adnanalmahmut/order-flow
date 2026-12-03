FROM node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS node-base

FROM node-base AS workspace
WORKDIR /workspace
RUN npm install --global pnpm@12.16.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .nvmrc ./
COPY apps/api/package.json apps/api/
COPY packages/authz-policy/package.json packages/authz-policy/

FROM workspace AS build
RUN pnpm install --frozen-lockfile
COPY apps/api apps/api
COPY packages/authz-policy packages/authz-policy
ARG RELEASE_VERSION
ENV ORDERFLOW_BUILD_VERSION=$RELEASE_VERSION ORDERFLOW_PRODUCTION_BUILD=true
RUN test -n "$RELEASE_VERSION" && pnpm build

FROM workspace AS prod-deps
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

FROM alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS runtime
ARG SOURCE_REPOSITORY=https://github.com/adnanalmahmut/order-flow
ARG GIT_REVISION
ARG RELEASE_VERSION
ARG BUILD_ID
LABEL org.opencontainers.image.source=$SOURCE_REPOSITORY \
      org.opencontainers.image.revision=$GIT_REVISION \
      org.opencontainers.image.version=$RELEASE_VERSION \
      org.opencontainers.image.base.name="docker.io/library/alpine:3.24.4" \
      org.opencontainers.image.base.digest="sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf" \
      works.adnan.orderflow.build-id=$BUILD_ID
ENV NODE_ENV=production HOME=/tmp TMPDIR=/tmp
WORKDIR /workspace/apps/api
RUN test -n "$RELEASE_VERSION" && test -n "$GIT_REVISION" && test -n "$BUILD_ID"
RUN apk add --no-cache \
    tini=0.19.0-r3 libatomic=15.2.0-r5 libstdc++=15.2.0-r5 libgcc=15.2.0-r5 \
    busybox=1.37.0-r32 busybox-binsh=1.37.0-r32 ssl_client=1.37.0-r32 \
    libcrypto3=3.5.10-r0 libssl3=3.5.10-r0 zlib=1.4-r0
COPY --from=node-base /usr/local/bin/node /usr/local/bin/node
COPY --from=prod-deps /workspace/node_modules /workspace/node_modules
COPY --from=prod-deps /workspace/apps/api/node_modules ./node_modules
COPY apps/api/package.json ./package.json
COPY apps/api/drizzle ./drizzle
COPY infra/production/docker/secret-files.mjs ./secret-files.mjs
USER 1000:1000
ENTRYPOINT ["/sbin/tini", "--", "node"]

FROM runtime AS migrator
COPY infra/production/docker/migrate.mjs infra/production/docker/migration-policy.mjs ./
COPY apps/api/migration-compatibility.json ./migration-compatibility.json
CMD ["migrate.mjs"]

FROM runtime AS application
COPY --from=build /workspace/packages/authz-policy/package.json /workspace/packages/authz-policy/package.json
COPY --from=build /workspace/packages/authz-policy/dist /workspace/packages/authz-policy/dist
COPY --from=build /workspace/apps/api/dist ./dist
COPY infra/production/docker/runtime.mjs infra/production/docker/runtime-config.mjs ./
EXPOSE 4000
ENTRYPOINT ["/sbin/tini", "--", "node", "runtime.mjs"]
CMD ["api"]
