import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { REPO_ROOT } from '../lib/env.mjs';
import {
  createChaosK6WorkloadStarter,
  probeHealthOnce,
  runChaosExperiment,
} from '../lib/chaos.mjs';

function getServiceContainerIds(composeArgs, env, service) {
  const raw = execFileSync(
    'docker',
    [...composeArgs, 'ps', '-a', '-q', service],
    { cwd: REPO_ROOT, env: { ...process.env, ...env }, encoding: 'utf8' },
  ).trim();
  return raw.split(/\r?\n/).filter(Boolean);
}

async function waitForHealthStatus(url, expectedOk, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const probe = await probeHealthOnce(url, 1_500);
    if (probe.ok === expectedOk) return probe;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(
    `Timed out waiting for ${url} ready=${expectedOk} within ${timeoutMs}ms`,
  );
}

async function fetchWithTransientRetry(url, init, attempts = 4) {
  let lastRes = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, init);
      lastRes = res;
      if (res.status < 500) {
        return res;
      }
    } catch {
      // Transient connection error during replica kill; retry against survivor.
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return lastRes;
}

async function runIdempotentCheckoutProbe(baseUrl, customer) {
  const loginRes = await fetchWithTransientRetry(
    `${baseUrl}/api/auth/sign-in/email`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: baseUrl,
        connection: 'close',
      },
      body: JSON.stringify({
        email: customer.email,
        password: customer.password,
      }),
    },
  );
  if (!loginRes || !loginRes.ok) {
    throw new Error(
      `Sign-in failed during idempotency probe: ${loginRes?.status ?? 'network_error'}`,
    );
  }
  const cookie = loginRes.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');

  const productsRes = await fetchWithTransientRetry(
    `${baseUrl}/api/v1/products?limit=1`,
    { headers: { connection: 'close' } },
  );
  const productsJson = await productsRes.json();
  const productId = productsJson.items[0].id;

  await fetchWithTransientRetry(`${baseUrl}/api/v1/cart/items/${productId}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      cookie,
      origin: baseUrl,
      connection: 'close',
    },
    body: JSON.stringify({ quantity: 1 }),
  });

  const quoteRes = await fetchWithTransientRetry(`${baseUrl}/api/v1/checkout/quote`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie,
      origin: baseUrl,
      connection: 'close',
    },
    body: JSON.stringify({}),
  });
  const quoteJson = await quoteRes.json();

  const idempotencyKey = randomUUID();
  const attempt = () =>
    fetchWithTransientRetry(`${baseUrl}/api/v1/checkouts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie,
        origin: baseUrl,
        'Idempotency-Key': idempotencyKey,
        connection: 'close',
      },
      body: JSON.stringify({ quoteToken: quoteJson.quoteToken }),
    });

  const first = await attempt();
  const firstBody = await first.json();
  const replay = await attempt();
  const replayBody = await replay.json();

  if (first.status !== 201 || replay.status !== 201) {
    throw new Error(
      `Idempotent checkout probe unexpected statuses: first=${first.status} (${JSON.stringify(firstBody)}), replay=${replay.status}`,
    );
  }
  if (firstBody.id !== replayBody.id) {
    throw new Error(
      `Idempotent checkout replay returned mismatched IDs: ${firstBody.id} !== ${replayBody.id}`,
    );
  }
  return { checkoutId: firstBody.id, idempotencyKey };
}

export const apiGracefulSingleFailureSpec = {
  id: 'api-graceful-single-loss',
  hypothesis:
    'Gracefully stopping one API replica behind Nginx while 2 API + 2 Worker handle traffic causes surviving replica to absorb traffic; restarting the stopped replica reintegrates it within 15s with zero lost or duplicate business effects.',
  topology: {
    apiReplicas: 2,
    workerReplicas: 2,
    observability: false,
  },
  dataset: { profile: 'smoke', seed: 20261202, seedOnStart: true },
  workload: {
    scenario: 'mixed-commerce',
    rate: 12,
    warmupDuration: '2s',
    measureDuration: '22s',
    vus: 6,
    maxVUs: 12,
  },
  workloadPolicy: {
    mode: 'allow_expected_during_disruption',
    allowedFailureKinds: ['http_502', 'http_504', 'network_error'],
    allowedFailureRoutes: ['*'],
    inFlightDrainGraceMs: 2_500,
    allowDroppedIterationsDuringFault: true,
    minPreFaultRequests: 8,
    minFaultActiveRequests: 5,
    minPostRecoveryRequests: 10,
    minPostRecoveryWorkflows: 3,
  },
  target: {
    component: 'perf-api',
    services: [
      'perf-api',
      'perf-worker',
      'perf-lb',
      'perf-postgres',
      'perf-redis',
      'perf-payment-sim',
    ],
  },
  fault: {
    kind: 'container_stop_single',
    signal: 'SIGTERM',
    preFaultDelayMs: 4_500,
    durationMs: 4_000,
    description:
      'Gracefully stop perf-api replica 1 via docker stop under mixed-commerce traffic, then start it again.',
  },
  expectedDegradedBehavior:
    'In-flight requests to stopped replica may return 502 while Nginx passive health check marks it down for fail_timeout=5s; surviving replica continues serving traffic.',
  recoveryAction: 'Restart stopped perf-api replica and wait for /api/health/ready.',
  recoveryDeadlineMs: 20_000,
  invariantChecks: { allowOrphanedSimulatorObjects: false },
  expectedTerminals: {
    outboxDeadLettered: 0,
    paymentsReviewRequired: 0,
    paymentOpsReview: 0,
    providerEventsReview: 0,
    providerEventsExhausted: 0,
    refundsUnresolvedFailed: 0,
    refundsReviewBlocked: 0,
  },
  cleanup: 'Ensure all perf-api replicas are running and healthy.',
};

export const apiAbruptSingleFailureSpec = {
  ...apiGracefulSingleFailureSpec,
  id: 'api-abrupt-single-loss',
  hypothesis:
    'Abruptly killing one API replica with SIGKILL behind Nginx under traffic produces bounded connection errors without proxy-replaying unsafe POSTs; stable idempotency keys safely resolve ambiguous outcomes and replica restart restores full capacity.',
  workloadPolicy: {
    ...apiGracefulSingleFailureSpec.workloadPolicy,
    allowDroppedIterationsDuringFault: true,
  },
  fault: {
    kind: 'container_kill_single',
    signal: 'SIGKILL',
    preFaultDelayMs: 4_500,
    durationMs: 2_000,
    description:
      'Abruptly kill perf-api replica 1 via SIGKILL under mixed-commerce traffic, test stable Idempotency-Key replay, then restart.',
  },
};

export const apiTotalOutageSpec = {
  ...apiGracefulSingleFailureSpec,
  id: 'api-total-outage',
  hypothesis:
    'Stopping all API replicas causes Nginx to return 502 on /api/health/ready while confirmed database/simulator state stays intact; restarting all API replicas restores readiness within 15s and drains any remaining work.',
  workload: {
    scenario: 'mixed-commerce',
    rate: 8,
    warmupDuration: '2s',
    measureDuration: '22s',
    vus: 4,
    maxVUs: 8,
  },
  workloadPolicy: {
    mode: 'allow_expected_during_disruption',
    allowedFailureKinds: ['http_502', 'http_504', 'network_error'],
    allowedFailureRoutes: ['*'],
    inFlightDrainGraceMs: 2_500,
    allowDroppedIterationsDuringFault: true,
    minPreFaultRequests: 5,
    minFaultActiveRequests: 5,
    minPostRecoveryRequests: 8,
    minPostRecoveryWorkflows: 2,
  },
  fault: {
    kind: 'container_stop_all',
    signal: 'SIGTERM',
    preFaultDelayMs: 4_500,
    durationMs: 3_000,
    description:
      'Stop all perf-api replicas temporarily after steady traffic, verify 502 readiness, then restart all replicas.',
  },
  recoveryDeadlineMs: 20_000,
};

function makeApiFailureCallbacks(mode, options = {}) {
  let stoppedIds = [];
  const spec =
    mode === 'total'
      ? apiTotalOutageSpec
      : mode === 'abrupt'
        ? apiAbruptSingleFailureSpec
        : apiGracefulSingleFailureSpec;
  return {
    preCheck: async ({ env, composeArgs }) => {
      const ids = getServiceContainerIds(composeArgs, env, 'perf-api');
      if (ids.length < 2) {
        throw new Error(
          `Expected >= 2 perf-api replicas for API process failure test, found ${ids.length}`,
        );
      }
      await waitForHealthStatus(env.PERF_BASE_URL, true, 10_000);
    },
    startWorkload: createChaosK6WorkloadStarter(spec, options.envOverrides),
    injectFault: async ({ composeArgs, env, dataset, recordTrackedCheckout }) => {
      const ids = getServiceContainerIds(composeArgs, env, 'perf-api');
      if (mode === 'total') {
        stoppedIds = ids;
        execFileSync('docker', ['stop', '-t', '5', ...stoppedIds], {
          stdio: 'inherit',
        });
        await waitForHealthStatus(env.PERF_BASE_URL, false, 5_000);
      } else {
        stoppedIds = [ids[0]];
        if (mode === 'abrupt') {
          execFileSync('docker', ['kill', '--signal', 'SIGKILL', ...stoppedIds], {
            stdio: 'inherit',
          });
          await waitForHealthStatus(env.PERF_BASE_URL, true, 5_000);
          const manifest = JSON.parse(
            readFileSync(
              `${REPO_ROOT}/.perf-results/manifests/${dataset ?? spec.dataset.profile}.json`,
              'utf8',
            ),
          );
          const probe = await runIdempotentCheckoutProbe(
            env.PERF_BASE_URL,
            manifest.customers[manifest.customers.length - 2] ??
              manifest.customers[0],
          );
          recordTrackedCheckout?.(probe);
        } else {
          execFileSync('docker', ['stop', '-t', '5', ...stoppedIds], {
            stdio: 'inherit',
          });
        }
      }
    },
    recover: async ({ env }) => {
      if (stoppedIds.length > 0) {
        execFileSync('docker', ['start', ...stoppedIds], { stdio: 'inherit' });
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          const allReady = stoppedIds.every((id) => {
            try {
              execFileSync(
                'docker',
                [
                  'exec',
                  id,
                  'node',
                  '-e',
                  "fetch('http://127.0.0.1:4000/api/health/ready').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))",
                ],
                { stdio: 'ignore' },
              );
              return true;
            } catch {
              return false;
            }
          });
          if (allReady) break;
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      await waitForHealthStatus(env.PERF_BASE_URL, true, 15_000);
    },
    cleanup: async ({ composeArgs, env }) => {
      const ids = getServiceContainerIds(composeArgs, env, 'perf-api');
      if (ids.length > 0) {
        try {
          execFileSync('docker', ['start', ...ids], { stdio: 'ignore' });
        } catch {
          // Best-effort restore.
        }
      }
    },
  };
}

export function runApiGracefulSingleLoss(options = {}) {
  return runChaosExperiment(
    apiGracefulSingleFailureSpec,
    makeApiFailureCallbacks('graceful', options),
    options,
  );
}

export function runApiAbruptSingleLoss(options = {}) {
  return runChaosExperiment(
    apiAbruptSingleFailureSpec,
    makeApiFailureCallbacks('abrupt', options),
    options,
  );
}

export function runApiTotalOutage(options = {}) {
  return runChaosExperiment(
    apiTotalOutageSpec,
    makeApiFailureCallbacks('total', options),
    options,
  );
}
