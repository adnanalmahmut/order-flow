#!/usr/bin/env bash
# Full stack for the Playwright suites, from a clean checkout or a developer
# machine: PostgreSQL, Redis and the payment simulator (Compose), migrations,
# the API and worker, the three applications from production builds, the HTTPS
# edge and deterministic seed data (scripts/dev-seed.mjs).
#
#   scripts/e2e-stack.sh up     # E2E_SKIP_BUILD=1 reuses existing builds
#   pnpm test:web-e2e
#   scripts/e2e-stack.sh down
#
# Demo settings are passed as environment variables, which take precedence
# over apps/api/.env, so existing local files are never edited.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
STATE="$ROOT/.e2e-stack"
COMPOSE=(docker compose --env-file infra/compose/.env.development -f infra/compose/compose.yaml)

copy_if_missing() {
  [ -f "$2" ] || cp "$1" "$2"
}

wait_for() {
  local url=$1 deadline=$((SECONDS + ${2:-120}))
  until curl -ksf -o /dev/null "$url"; do
    if [ $SECONDS -ge $deadline ]; then
      echo "Timed out waiting for $url" >&2
      return 1
    fi
    sleep 1
  done
}

# Each service runs in its own session (process group), so `down` stops it
# and every child it spawned, such as pnpm's next-server processes.
start() {
  local name=$1
  shift
  setsid "$@" >"$STATE/$name.log" 2>&1 </dev/null &
  echo $! >"$STATE/$name.pid"
}

up() {
  mkdir -p "$STATE"
  copy_if_missing infra/compose/.env.development.example infra/compose/.env.development
  copy_if_missing apps/api/.env.example apps/api/.env
  for app in storefront merchant admin; do
    copy_if_missing "apps/$app/.env.example" "apps/$app/.env.local"
  done

  "${COMPOSE[@]}" --profile payments up -d --wait postgres redis payment-sim
  pnpm db:migrate
  [ "${E2E_SKIP_BUILD:-}" = 1 ] || pnpm build

  export PAYMENTS_PROVIDER=simulated
  export PAYMENTS_SIMULATED_URL=http://localhost:4195
  # The applications forward the browser's address from loopback.
  export HTTP_TRUSTED_PROXY_ADDRESSES=127.0.0.1,::1,::ffff:127.0.0.1
  # Many pages render from one address in a fast run; Better Auth's own
  # limits stay on and are tested.
  export THROTTLE_LIMIT=1000

  (cd apps/api && start api node --env-file=.env dist/main)
  (cd apps/api && start worker node --env-file=.env dist/worker.main)
  start web pnpm web:start
  pnpm web:edge

  wait_for http://localhost:4000/api/health/ready
  for host in shop merchant admin; do
    wait_for "https://$host.orderflow.localhost:8443/"
  done
  pnpm dev:seed
  echo "Stack is up. Logs: $STATE"
}

down() {
  for name in web worker api; do
    if [ -f "$STATE/$name.pid" ]; then
      kill -- "-$(cat "$STATE/$name.pid")" 2>/dev/null || true
      rm -f "$STATE/$name.pid"
    fi
  done
  pnpm web:edge:down || true
  "${COMPOSE[@]}" --profile payments down || true
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  *)
    echo "Usage: $0 up|down" >&2
    exit 2
    ;;
esac
