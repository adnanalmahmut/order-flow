import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { REPO_ROOT } from '../lib/env.mjs';
import { probeHealthOnce, runChaosExperiment } from '../lib/chaos.mjs';

function composeExec(composeArgs, env, args) {
  execFileSync('docker', [...composeArgs, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
}

async function signInCustomer(baseUrl, customer) {
  const res = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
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
  });
  if (!res.ok) {
    throw new Error(`Sign-in failed (${res.status})`);
  }
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

export const postgresRestartRecoverySpec = {
  id: 'postgres-restart-recovery',
  hypothesis:
    'Stopping isolated perf-postgres while preserving its volume causes /api/health/ready to fail boundedly (503) while /api/health/live stays 200; restarting perf-postgres preserves all committed records, restores API readiness within 60s, and resumes worker loops automatically.',
  topology: {
    apiReplicas: 2,
    workerReplicas: 2,
    observability: false,
  },
  dataset: { profile: 'smoke', seed: 20261202, seedOnStart: true },
  workload: {
    scenario: 'none',
    description:
      'Create and confirm a checkout before outage, verify 503 readiness and bounded failure during PG stop, restart PG, verify committed checkout survival and idempotent replay.',
  },
  workloadPolicy: {
    mode: 'probe_only',
    allowedFailureKinds: ['http_500', 'http_503'],
    requireHealthyBusinessTrafficAfterRecovery: true,
  },
  target: {
    component: 'perf-postgres',
    services: [
      'perf-postgres',
      'perf-api',
      'perf-worker',
      'perf-redis',
      'perf-payment-sim',
    ],
  },
  fault: {
    kind: 'postgres_stop_preserve_volume',
    preFaultDelayMs: 0,
    durationMs: 3_000,
    description:
      'Stop perf-postgres container cleanly while preserving perf-postgres-data volume, verify bounded 503 readiness, then start perf-postgres.',
  },
  expectedDegradedBehavior:
    'API liveness stays 200; readiness returns 503 within <= 2.5s; writes fail cleanly without partial state.',
  recoveryAction:
    'Start perf-postgres container, wait for API readiness and worker recovery, verify committed records survived.',
  recoveryDeadlineMs: 60_000,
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
  cleanup: 'Ensure perf-postgres is running (preserving volume).',
};

export function runPostgresRestartRecovery(options = {}) {
  let preOutageCheckoutId = null;
  let preOutageIdemKey = null;
  let customerCookie = null;
  let customerObj = null;
  let quoteToken = null;
  let expectedAmountMinor = null;

  return runChaosExperiment(
    postgresRestartRecoverySpec,
    {
      preCheck: async ({ env, dataset, recordTrackedCheckout }) => {
        const manifest = JSON.parse(
          readFileSync(
            `${REPO_ROOT}/.perf-results/manifests/${dataset ?? 'smoke'}.json`,
            'utf8',
          ),
        );
        customerObj = manifest.customers[0];
        customerCookie = await signInCustomer(env.PERF_BASE_URL, customerObj);
        const prodId = manifest.products[0].id;
        await fetch(`${env.PERF_BASE_URL}/api/v1/cart/items/${prodId}`, {
          method: 'PUT',
          headers: {
            'content-type': 'application/json',
            cookie: customerCookie,
            origin: env.PERF_BASE_URL,
            connection: 'close',
          },
          body: JSON.stringify({ quantity: 1 }),
        });
        const quoteRes = await fetch(`${env.PERF_BASE_URL}/api/v1/checkout/quote`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: customerCookie,
            origin: env.PERF_BASE_URL,
            connection: 'close',
          },
          body: JSON.stringify({}),
        });
        quoteToken = (await quoteRes.json()).quoteToken;
        preOutageIdemKey = randomUUID();
        const chkRes = await fetch(`${env.PERF_BASE_URL}/api/v1/checkouts`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: customerCookie,
            origin: env.PERF_BASE_URL,
            'Idempotency-Key': preOutageIdemKey,
            connection: 'close',
          },
          body: JSON.stringify({ quoteToken }),
        });
        if (chkRes.status !== 201) {
          throw new Error(`Pre-outage checkout failed: ${chkRes.status}`);
        }
        const chkBody = await chkRes.json();
        preOutageCheckoutId = chkBody.id;
        expectedAmountMinor = Number(chkBody.totalAmountMinor);
        recordTrackedCheckout?.({
          checkoutId: preOutageCheckoutId,
          customerUserId: customerObj.userId,
          customer: customerObj,
          idempotencyKey: preOutageIdemKey,
          totalAmountMinor: expectedAmountMinor,
          currency: chkBody.currency ?? 'USD',
          acknowledgedStatus: chkBody.status ?? 'pending_payment',
        });
        return { preFaultOk: true };
      },
      injectFault: async ({ composeArgs, env }) => {
        composeExec(composeArgs, env, ['stop', '-t', '5', 'perf-postgres']);
        const liveRes = await fetch(`${env.PERF_BASE_URL}/api/health/live`, {
          headers: { connection: 'close' },
        });
        if (!liveRes.ok) {
          throw new Error(`Expected /api/health/live=200 during PG stop, got ${liveRes.status}`);
        }
        const readyProbe = await probeHealthOnce(env.PERF_BASE_URL, 4_000);
        if (readyProbe.ok || readyProbe.status !== 503) {
          throw new Error(
            `Expected /api/health/ready=503 during PG stop, got ${readyProbe.status}`,
          );
        }
        const writeProbe = await fetch(`${env.PERF_BASE_URL}/api/v1/checkouts`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: customerCookie,
            origin: env.PERF_BASE_URL,
            'Idempotency-Key': randomUUID(),
            connection: 'close',
          },
          body: JSON.stringify({ quoteToken }),
        });
        if (writeProbe.status < 500) {
          throw new Error(
            `Expected write failure (>=500) during PG stop, got ${writeProbe.status}`,
          );
        }
        return { faultObserved: true };
      },
      recover: async ({ composeArgs, env }) => {
        composeExec(composeArgs, env, ['start', 'perf-postgres']);
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          const probe = await probeHealthOnce(env.PERF_BASE_URL, 2_000);
          if (probe.ok) break;
          await new Promise((r) => setTimeout(r, 300));
        }

        const readRes = await fetch(
          `${env.PERF_BASE_URL}/api/v1/checkouts/${preOutageCheckoutId}`,
          { headers: { cookie: customerCookie, connection: 'close' } },
        );
        if (readRes.status !== 200) {
          throw new Error(
            `Committed pre-outage checkout ${preOutageCheckoutId} missing after PG restart (${readRes.status})`,
          );
        }
        const replayRes = await fetch(`${env.PERF_BASE_URL}/api/v1/checkouts`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: customerCookie,
            origin: env.PERF_BASE_URL,
            'Idempotency-Key': preOutageIdemKey,
            connection: 'close',
          },
          body: JSON.stringify({ quoteToken }),
        });
        const replayBody = await replayRes.json();
        if (replayRes.status !== 201 || replayBody.id !== preOutageCheckoutId) {
          throw new Error(
            `Idempotent replay mismatch after PG restart: status=${replayRes.status}, id=${replayBody?.id}`,
          );
        }
        return { postRecoveryOk: true };
      },
      cleanup: async ({ composeArgs, env }) => {
        try {
          composeExec(composeArgs, env, ['start', 'perf-postgres']);
        } catch {
          // Best-effort restore.
        }
      },
    },
    options,
  );
}
