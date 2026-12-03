#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
export ORDERFLOW_TEST_APP_IMAGE="${1:?Provide the production application image}"
export ORDERFLOW_TEST_MIGRATION_IMAGE="${2:?Provide the production migration image}"
export ORDERFLOW_TEST_ENV
ORDERFLOW_TEST_ENV=$(mktemp)
project="orderflow-runtime-ci-$$"
compose=(docker compose -p "$project" -f compose.runtime.yaml)
trap '"${compose[@]}" down --timeout 25 >/dev/null; unlink "$ORDERFLOW_TEST_ENV"' EXIT

{
  printf 'BETTER_AUTH_SECRET='
  openssl rand -hex 32
  cat <<'ENV'
NODE_ENV=production
BETTER_AUTH_URL=https://api.example.test
TRUSTED_ORIGINS=https://api.example.test
DATABASE_URL=postgres://postgres@postgres:5432/orderflow_runtime_test
REDIS_URL=redis://app-redis:6379
QUEUE_REDIS_URL=redis://queue-redis:6379
PAYMENTS_PROVIDER=disabled
MAIL_TRANSPORT=resend
MAIL_FROM=mail@example.test
RESEND_API_KEY=re_isolated_network_only
OTEL_SDK_DISABLED=false
OTEL_EXPORTER_OTLP_ENDPOINT=http://observer:4318
OTEL_EXPORTER_OTLP_PROTOCOL=http/json
OTEL_METRIC_EXPORT_INTERVAL=1000
OTEL_LOGS_EXPORTER=none
OTEL_TRACES_SAMPLER=always_off
ORDERFLOW_RELEASE_VERSION=should-not-override-image-version
ENV
} >"$ORDERFLOW_TEST_ENV"

runtime="$ORDERFLOW_TEST_APP_IMAGE"
docker run --rm --read-only --cap-drop ALL --tmpfs /tmp --entrypoint /bin/sh "$runtime" -ec '
  test "$(id -u)" = 1000
  test -w /tmp
  test ! -w /workspace/apps/api/dist
  test -z "$(command -v npm)"
  test -z "$(command -v pnpm)"
  test ! -e /workspace/apps/api/src
  test ! -e /workspace/infra
  test ! -e /workspace/apps/api/.env.production
  test ! -e /workspace/apps/api/ci-secret-marker.key
  test -z "$(find dist -name "*.map" -print -quit)"
  ! grep -rqlE "nextCreateIntentFailures|perf-local|orderflow:perf:isolated:v1" dist
'

reject() {
  local key=$1 value=$2 expected=$3 output
  if output=$(docker run --rm --network none --env-file "$ORDERFLOW_TEST_ENV" \
    -e "$key=$value" "$runtime" 2>&1); then
    printf 'Accepted invalid setting %s\n' "$key" >&2
    return 1
  fi
  if [[ $output != *"$expected"* ]]; then
    printf 'Startup failed without identifying %s\n' "$key" >&2
    return 1
  fi
}
reject NODE_ENV development NODE_ENV
reject TRUSTED_ORIGINS http://api.example.test TRUSTED_ORIGINS
reject BETTER_AUTH_SECRET development-only-change-me-at-least-32-characters BETTER_AUTH_SECRET
reject PAYMENTS_PROVIDER simulated PAYMENTS_PROVIDER
reject STRIPE_SECRET_KEY sk_live_isolated_test_rejected STRIPE_SECRET_KEY
reject DATABASE_URL '' DATABASE_URL

"${compose[@]}" up --wait --wait-timeout 45 postgres app-redis queue-redis
"${compose[@]}" run --rm --no-deps migrate
"${compose[@]}" run --rm --no-deps migrate
"${compose[@]}" up --wait --wait-timeout 45 observer api worker

"${compose[@]}" exec -T api node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const origin = 'https://api.example.test';
const local = 'http://127.0.0.1:4000';
const email = 'rehearsal@example.test';
const password = randomBytes(24).toString('hex');
const newPassword = randomBytes(24).toString('hex');
const headers = { 'content-type': 'application/json', origin };
const post = (path, data) => fetch(`${local}/api/auth/${path}`, {
  method: 'POST', headers, body: JSON.stringify(data),
  signal: AbortSignal.timeout(6000),
});

let response = await post('sign-up/email', { name: 'Runtime Rehearsal', email, password });
assert.equal(response.status, 200, 'production sign-up');

async function openMailLink(file) {
  const link = new URL(await readFile(file, 'utf8'));
  assert.equal(link.origin, origin, 'email links use the configured HTTPS origin');
  return fetch(`${local}${link.pathname}${link.search}`, {
    redirect: 'manual', signal: AbortSignal.timeout(6000),
  });
}

response = await openMailLink('/tmp/resend-verification-observed');
assert.ok([200, 302].includes(response.status), 'email verification');
assert.equal((await post('sign-in/email', { email, password })).status, 200, 'verified sign-in');

response = await post('request-password-reset', { email, redirectTo: `${origin}/account/reset` });
assert.equal(response.status, 200, 'password reset request');
response = await openMailLink('/tmp/resend-reset-observed');
assert.equal(response.status, 302, 'password reset link redirect');
const redirect = new URL(response.headers.get('location'));
assert.equal(redirect.origin, origin, 'password reset stays on the trusted origin');
const token = redirect.searchParams.get('token');
assert.ok(token, 'password reset redirect includes a token');
assert.equal((await post('reset-password', { token, newPassword })).status, 200, 'password reset');
assert.equal((await post('sign-in/email', { email, password })).status, 401, 'old password rejected');
assert.equal((await post('sign-in/email', { email, password: newPassword })).status, 200, 'new password accepted');
JS
for attempt in {1..45}; do
  if "${compose[@]}" logs --no-color worker | grep 'worker_consumers_started' >/dev/null; then
    break
  fi
  if [[ $attempt == 45 ]]; then
    echo 'Worker did not start consumers' >&2
    exit 1
  fi
  sleep 1
done

version=$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' "$runtime")
"${compose[@]}" exec -T api node --input-type=module - "$version" <<'JS'
import { setTimeout } from 'node:timers/promises';

const version = process.argv[2];
for (let attempt = 0; attempt < 30; attempt++) {
  const response = await fetch('http://observer:4318/versions', {
    signal: AbortSignal.timeout(1000),
  });
  const observed = await response.json();
  if (['api', 'worker'].every((role) => observed.includes(`orderflow-${role}:${version}`))) {
    process.exit(0);
  }
  await setTimeout(1000);
}
throw new Error('Both telemetry resources must match the OCI version');
JS

"${compose[@]}" stop api worker
for service in api worker; do
  container=$("${compose[@]}" ps -a -q "$service")
  test "$(docker inspect -f '{{.State.ExitCode}}' "$container")" = 0
  "${compose[@]}" logs --no-color "$service" | grep -F "${service}_signal_received" >/dev/null
done
echo 'Production images started, migrated twice and shut down cleanly'
