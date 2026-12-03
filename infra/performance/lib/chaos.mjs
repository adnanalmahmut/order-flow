import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { loadApiDependencies } from './api-deps.mjs';
import { loadPerfEnv, REPO_ROOT } from './env.mjs';
import {
  acquireOperationLock,
  assertApprovedTargetUrl,
  assertChaosOptIn,
  assertSafeChaosQueuePrefix,
  assertSafeComposeProjectName,
  assertSafePerfDatabaseUrl,
  assertSafePerfRedisUrl,
  DEFAULT_CHAOS_COMPOSE_PROJECT,
  verifyLiveComposeTargets,
  verifyLiveDatabaseIdentity,
  verifyLiveRedisNamespace,
  verifyLiveSimulatorIdentity,
} from './safety.mjs';
import { captureDbAndRedisSnapshot } from '../scripts/diagnostics.mjs';
import { runK6Scenario } from '../scripts/run-k6.mjs';
import { runSeed } from '../scripts/seed.mjs';
import { getComposeArgs } from '../scripts/stack.mjs';
import {
  evaluateBacklogDrainWithPool,
  evaluateFinancialAuditWithPool,
  verifyDatabaseInvariants,
  waitForBacklogDrain,
} from '../scripts/verify-invariants.mjs';

const REQUIRED_SPEC_FIELDS = [
  'id',
  'hypothesis',
  'topology',
  'dataset',
  'workload',
  'workloadPolicy',
  'target',
  'fault',
  'expectedDegradedBehavior',
  'recoveryAction',
  'recoveryDeadlineMs',
  'invariantChecks',
  'expectedTerminals',
  'cleanup',
];

const VALID_WORKLOAD_POLICY_MODES = new Set([
  'zero_errors',
  'allow_expected_during_disruption',
  'probe_only',
]);

export function validateWorkloadPolicy(spec) {
  if (spec?.fault?.allowWorkloadErrorsDuringFault !== undefined) {
    throw new Error(
      `Fail-closed: experiment "${spec?.id ?? 'unknown'}" still sets deprecated fault.allowWorkloadErrorsDuringFault; define explicit spec.workloadPolicy instead.`,
    );
  }
  const policy = spec?.workloadPolicy;
  if (!policy || typeof policy !== 'object') {
    throw new Error(
      `Fail-closed: experiment "${spec?.id ?? 'unknown'}" missing required workloadPolicy.`,
    );
  }
  if (!VALID_WORKLOAD_POLICY_MODES.has(policy.mode)) {
    throw new Error(
      `Fail-closed: experiment "${spec?.id ?? 'unknown'}" invalid workloadPolicy.mode "${policy.mode}".`,
    );
  }
  const isProbeOnly = spec?.workload?.scenario === 'none';
  if (isProbeOnly && policy.mode !== 'probe_only') {
    throw new Error(
      `Fail-closed: probe-only experiment "${spec?.id}" (workload.scenario === "none") must use workloadPolicy.mode="probe_only".`,
    );
  }
  if (!isProbeOnly && policy.mode === 'probe_only') {
    throw new Error(
      `Fail-closed: workload experiment "${spec?.id}" cannot use workloadPolicy.mode="probe_only".`,
    );
  }
  if (policy.mode === 'allow_expected_during_disruption') {
    if (
      !Array.isArray(policy.allowedFailureKinds) ||
      policy.allowedFailureKinds.length === 0
    ) {
      throw new Error(
        `Fail-closed: experiment "${spec?.id}" with allow_expected_during_disruption must declare non-empty allowedFailureKinds.`,
      );
    }
    if (
      !Array.isArray(policy.allowedFailureRoutes) ||
      policy.allowedFailureRoutes.length === 0
    ) {
      throw new Error(
        `Fail-closed: experiment "${spec?.id}" with allow_expected_during_disruption must declare non-empty allowedFailureRoutes.`,
      );
    }
  }
  if (
    policy.inFlightDrainGraceMs !== undefined &&
    (!Number.isFinite(policy.inFlightDrainGraceMs) ||
      policy.inFlightDrainGraceMs < 0 ||
      policy.inFlightDrainGraceMs > 20_000)
  ) {
    throw new Error(
      `Fail-closed: experiment "${spec?.id}" inFlightDrainGraceMs must be between 0 and 20000ms.`,
    );
  }
  return policy;
}

export function validateExperimentSpec(spec) {
  if (!spec || typeof spec !== 'object') {
    throw new Error('Fail-closed: experiment spec must be an object.');
  }
  for (const field of REQUIRED_SPEC_FIELDS) {
    if (spec[field] === undefined || spec[field] === null || spec[field] === '') {
      throw new Error(
        `Fail-closed: experiment spec missing required field "${field}".`,
      );
    }
  }
  if (!/^[a-z0-9-]+$/.test(spec.id)) {
    throw new Error(
      `Fail-closed: experiment id "${spec.id}" must match /^[a-z0-9-]+$/.`,
    );
  }
  if (
    !Number.isFinite(spec.recoveryDeadlineMs) ||
    spec.recoveryDeadlineMs <= 0
  ) {
    throw new Error(
      `Fail-closed: recoveryDeadlineMs must be > 0 (got ${spec.recoveryDeadlineMs}).`,
    );
  }
  if (!spec.target?.component || !Array.isArray(spec.target?.services) || spec.target.services.length === 0) {
    throw new Error(
      'Fail-closed: experiment target must define component and non-empty services array.',
    );
  }
  if (!spec.fault?.kind || !Number.isFinite(spec.fault?.durationMs) || spec.fault.durationMs < 0) {
    throw new Error(
      'Fail-closed: experiment fault must define kind and non-negative durationMs.',
    );
  }
  if (!spec.dataset?.profile || !Number.isFinite(spec.dataset?.seed)) {
    throw new Error(
      'Fail-closed: experiment dataset must define profile and numeric seed.',
    );
  }
  validateWorkloadPolicy(spec);
  return spec;
}

export function acquireExperimentLock(lockDir, experimentId, options = {}) {
  const { release } = acquireOperationLock(lockDir, experimentId, {
    ...options,
    operation: 'chaos_experiment',
    lockFileName: '.chaos-experiment.lock',
  });
  return release;
}

export async function withBoundedTimeout(workPromise, timeoutMs, label) {
  let timer;
  try {
    return await Promise.race([
      workPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Bounded execution timeout (${timeoutMs}ms) during ${label}`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchSimulatorStats(simulatorUrl) {
  const res = await fetch(`${simulatorUrl.replace(/\/+$/, '')}/control/stats`, {
    headers: { connection: 'close' },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch simulator stats: HTTP ${res.status}`);
  }
  return res.json();
}

export async function fetchSimulatorState(simulatorUrl) {
  const res = await fetch(`${simulatorUrl.replace(/\/+$/, '')}/control/state`, {
    headers: { connection: 'close' },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch simulator state: HTTP ${res.status}`);
  }
  return res.json();
}

export async function probeHealthOnce(baseUrl, timeoutMs = 1_500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const atMs = Date.now();
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/health/ready`, {
      signal: controller.signal,
      headers: { connection: 'close' },
    });
    return { atMs, ok: res.ok, status: res.status };
  } catch (error) {
    return {
      atMs,
      ok: false,
      status: 0,
      error: error instanceof Error ? error.message : 'probe_error',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function waitForHealthyReady(
  baseUrl,
  timeoutMs,
  pollIntervalMs = 250,
) {
  const startedMs = Date.now();
  const deadline = startedMs + timeoutMs;
  const probes = [];
  while (Date.now() < deadline) {
    const probe = await probeHealthOnce(baseUrl);
    probes.push(probe);
    if (probe.ok) {
      return {
        healthy: true,
        recoveredAtMs: probe.atMs,
        elapsedMs: probe.atMs - startedMs,
        probes,
      };
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
  return {
    healthy: false,
    recoveredAtMs: null,
    elapsedMs: Date.now() - startedMs,
    probes,
  };
}

async function fetchJsonWithTimeout(url, init = {}, timeoutMs = 4_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        connection: 'close',
        ...(init.headers ?? {}),
      },
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { ok: res.ok, status: res.status, headers: res.headers, body };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      headers: null,
      body: null,
      error: error instanceof Error ? error.message : 'fetch_error',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function executeAuthenticatedCheckoutFlow(
  baseUrl,
  customer,
  productId,
) {
  const origin = new URL(baseUrl).origin;
  const loginRes = await fetchJsonWithTimeout(
    `${baseUrl.replace(/\/+$/, '')}/api/auth/sign-in/email`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({
        email: customer.email,
        password: customer.password,
      }),
    },
  );
  if (!loginRes.ok || loginRes.status !== 200) {
    return {
      ok: false,
      step: 'sign_in',
      status: loginRes.status,
      error: loginRes.error ?? `HTTP ${loginRes.status}`,
    };
  }
  const cookie = loginRes.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  if (!cookie) {
    return { ok: false, step: 'sign_in', status: 200, error: 'missing_cookie' };
  }

  const catalogRes = await fetchJsonWithTimeout(
    `${baseUrl.replace(/\/+$/, '')}/api/v1/products?limit=1`,
  );
  if (!catalogRes.ok || catalogRes.status !== 200) {
    return {
      ok: false,
      step: 'catalog_read',
      status: catalogRes.status,
      error: catalogRes.error ?? `HTTP ${catalogRes.status}`,
    };
  }
  const chosenProductId =
    productId || catalogRes.body?.items?.[0]?.id;
  if (!chosenProductId) {
    return { ok: false, step: 'catalog_read', status: 200, error: 'no_product' };
  }

  const putRes = await fetchJsonWithTimeout(
    `${baseUrl.replace(/\/+$/, '')}/api/v1/cart/items/${chosenProductId}`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie, origin },
      body: JSON.stringify({ quantity: 1 }),
    },
  );
  if (!putRes.ok || putRes.status !== 200) {
    return {
      ok: false,
      step: 'cart_put',
      status: putRes.status,
      error: putRes.error ?? `HTTP ${putRes.status}`,
    };
  }

  const quoteRes = await fetchJsonWithTimeout(
    `${baseUrl.replace(/\/+$/, '')}/api/v1/checkout/quote`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin },
      body: JSON.stringify({}),
    },
  );
  if (!quoteRes.ok || quoteRes.status !== 200 || !quoteRes.body?.quoteToken) {
    return {
      ok: false,
      step: 'quote',
      status: quoteRes.status,
      error: quoteRes.error ?? `HTTP ${quoteRes.status}`,
    };
  }

  const idempotencyKey = randomUUID();
  const createRes = await fetchJsonWithTimeout(
    `${baseUrl.replace(/\/+$/, '')}/api/v1/checkouts`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie,
        origin,
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({ quoteToken: quoteRes.body.quoteToken }),
    },
  );
  if (createRes.status !== 201 || !createRes.body?.id) {
    return {
      ok: false,
      step: 'create_checkout',
      status: createRes.status,
      error: createRes.error ?? `HTTP ${createRes.status}`,
    };
  }

  const readRes = await fetchJsonWithTimeout(
    `${baseUrl.replace(/\/+$/, '')}/api/v1/checkouts/${createRes.body.id}`,
    { headers: { cookie } },
  );
  if (readRes.status !== 200 || readRes.body?.id !== createRes.body.id) {
    return {
      ok: false,
      step: 'read_checkout',
      status: readRes.status,
      error: readRes.error ?? `HTTP ${readRes.status}`,
    };
  }

  return {
    ok: true,
    checkoutId: createRes.body.id,
    customerUserId: customer.userId,
    customer,
    cookie,
    idempotencyKey,
    totalAmountMinor: Number(createRes.body.totalAmountMinor),
    currency: String(createRes.body.currency ?? 'USD'),
    acknowledgedStatus: String(createRes.body.status ?? 'pending_payment'),
  };
}

export async function waitForStableServiceRecovery({
  baseUrl,
  timeoutMs,
  customer,
  productId,
  consecutiveReadyRequired = 3,
  pollIntervalMs = 250,
  runBusinessFlow = executeAuthenticatedCheckoutFlow,
}) {
  const startedMs = Date.now();
  const deadline = startedMs + timeoutMs;
  let consecutiveReady = 0;
  let attempts = 0;
  let lastError = null;
  let lastBusinessResult = null;

  while (Date.now() < deadline) {
    const probe = await probeHealthOnce(baseUrl);
    if (!probe.ok) {
      consecutiveReady = 0;
      lastError = `readiness_status=${probe.status}`;
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      continue;
    }
    consecutiveReady += 1;
    if (consecutiveReady < consecutiveReadyRequired) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      continue;
    }

    attempts += 1;
    if (!customer) {
      const recoveredAtMs = Date.now();
      return {
        healthy: true,
        recoveredAtMs,
        elapsedMs: recoveredAtMs - startedMs,
        consecutiveReady,
        attempts,
        businessCheck: { ok: true, skippedCheckoutFlow: true },
      };
    }

    const businessResult = await runBusinessFlow(baseUrl, customer, productId);
    lastBusinessResult = businessResult;
    if (businessResult.ok) {
      const recoveredAtMs = Date.now();
      return {
        healthy: true,
        recoveredAtMs,
        elapsedMs: recoveredAtMs - startedMs,
        consecutiveReady,
        attempts,
        businessCheck: {
          ok: true,
          checkoutId: businessResult.checkoutId,
          totalAmountMinor: businessResult.totalAmountMinor,
        },
      };
    }
    consecutiveReady = 0;
    lastError = `${businessResult.step}:${businessResult.error ?? businessResult.status}`;
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  return {
    healthy: false,
    recoveredAtMs: null,
    elapsedMs: Date.now() - startedMs,
    consecutiveReady,
    attempts,
    lastError,
    lastBusinessResult,
  };
}

function emptyTimelineBucket() {
  return {
    appRequests: 0,
    simulatorRequests: 0,
    setupRequests: 0,
    unexpectedFailures: 0,
    failures: [],
    failuresByKind: {},
    failuresByRoute: {},
    rateLimited: 0,
    businessConflicts: 0,
    workflowIterations: 0,
    workflowByOutcome: {},
    successfulCheckouts: 0,
    droppedIterations: 0,
  };
}

export function bucketK6TimelineEvents(ndjsonContent, windows) {
  const buckets = {
    setup: emptyTimelineBucket(),
    preFault: emptyTimelineBucket(),
    faultActive: emptyTimelineBucket(),
    postRecovery: emptyTimelineBucket(),
  };

  if (!ndjsonContent || typeof ndjsonContent !== 'string') {
    return {
      setupCompleted: Boolean(windows?.setupCompletedAtMs),
      totalPointsParsed: 0,
      buckets,
    };
  }

  const setupCompletedAtMs = windows?.setupCompletedAtMs ?? null;
  const faultStartAtMs = windows?.faultStartAtMs ?? Number.POSITIVE_INFINITY;
  const disruptionEndAtMs =
    windows?.disruptionEndAtMs ?? Number.POSITIVE_INFINITY;
  const asyncRecoveryEndAtMs =
    windows?.asyncRecoveryEndAtMs ?? disruptionEndAtMs;

  let totalPointsParsed = 0;
  for (const rawLine of ndjsonContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed?.type !== 'Point' || !parsed?.data) continue;
    totalPointsParsed += 1;

    const metric = parsed.metric;
    const val = Number(parsed.data.value ?? 0);
    const tags = parsed.data.tags ?? {};
    const timeMs = Date.parse(parsed.data.time);

    let phaseKey;
    if (
      setupCompletedAtMs === null ||
      tags.phase === 'setup' ||
      tags.traffic_class === 'setup' ||
      tags.group === '::setup' ||
      (Number.isFinite(timeMs) && timeMs < setupCompletedAtMs)
    ) {
      phaseKey = 'setup';
    } else if (Number.isFinite(timeMs) && timeMs < faultStartAtMs) {
      phaseKey = 'preFault';
    } else if (Number.isFinite(timeMs) && timeMs <= disruptionEndAtMs) {
      phaseKey = 'faultActive';
    } else {
      phaseKey = 'postRecovery';
    }

    const target = buckets[phaseKey];
    if (metric === 'http_reqs') {
      if (tags.traffic_class === 'simulator_control') {
        target.simulatorRequests += val;
      } else if (tags.traffic_class === 'setup' || phaseKey === 'setup') {
        target.setupRequests += val;
      } else {
        target.appRequests += val;
      }
    } else if (metric === 'orderflow_unexpected_failures_total') {
      target.unexpectedFailures += val;
      const kind = String(tags.kind ?? 'unknown');
      const route = String(tags.route ?? 'unknown');
      target.failuresByKind[kind] = (target.failuresByKind[kind] ?? 0) + val;
      target.failuresByRoute[route] = (target.failuresByRoute[route] ?? 0) + val;
      target.failures.push({
        timeMs: Number.isFinite(timeMs) ? timeMs : null,
        route,
        kind,
        phase: String(tags.phase ?? phaseKey),
        trafficClass: String(tags.traffic_class ?? 'app'),
      });
    } else if (metric === 'orderflow_rate_limited_total') {
      target.rateLimited += val;
    } else if (metric === 'orderflow_business_conflicts_total') {
      target.businessConflicts += val;
    } else if (metric === 'orderflow_workflow_iterations_total') {
      target.workflowIterations += val;
      const outcome = String(tags.outcome ?? 'unknown');
      target.workflowByOutcome[outcome] =
        (target.workflowByOutcome[outcome] ?? 0) + val;
      if (phaseKey === 'postRecovery' && Number.isFinite(timeMs)) {
        if (timeMs > asyncRecoveryEndAtMs) {
          target.postAsyncWorkflowIterations =
            (target.postAsyncWorkflowIterations ?? 0) + val;
          if (outcome === 'error') {
            target.postAsyncWorkflowErrors =
              (target.postAsyncWorkflowErrors ?? 0) + val;
          }
        }
      }
    } else if (metric === 'orderflow_checkout_success_total') {
      target.successfulCheckouts += val;
    } else if (metric === 'dropped_iterations') {
      target.droppedIterations += val;
    }
  }

  return {
    setupCompleted: setupCompletedAtMs !== null,
    totalPointsParsed,
    buckets,
  };
}

function matchesAllowedRoute(route, allowedRoutes) {
  if (!Array.isArray(allowedRoutes) || allowedRoutes.length === 0) {
    return false;
  }
  return allowedRoutes.includes('*') || allowedRoutes.includes(route);
}

export function evaluateWorkloadAcceptance(
  spec,
  workloadResult,
  timelineAnalysis,
  probeSummary = null,
) {
  const policy = validateWorkloadPolicy(spec);
  const failures = [];

  if (policy.mode === 'probe_only') {
    if (!probeSummary?.preFaultOk) {
      failures.push('probe_prefault_failed');
    }
    if (!probeSummary?.faultActiveObserved) {
      failures.push('probe_fault_not_observed');
    }
    if (!probeSummary?.postRecoveryBusinessOk) {
      failures.push('probe_post_recovery_business_failed');
    }
    return {
      passed: failures.length === 0,
      failures,
      mode: policy.mode,
      buckets: null,
    };
  }

  const report = workloadResult?.report;
  const k6Summary = report?.k6Summary ?? null;
  if (!report || !k6Summary) {
    failures.push('missing_workload_execution');
    return { passed: false, failures, mode: policy.mode, buckets: null };
  }

  if (!timelineAnalysis?.setupCompleted) {
    failures.push('workload_setup_incomplete');
  }

  const buckets = timelineAnalysis?.buckets;
  if (!buckets || timelineAnalysis.totalPointsParsed === 0) {
    failures.push('missing_workload_timeline_points');
    return { passed: false, failures, mode: policy.mode, buckets: buckets ?? null };
  }

  if (policy.requireSetupZeroErrors !== false && buckets.setup.unexpectedFailures > 0) {
    failures.push(`setup_failures=${buckets.setup.unexpectedFailures}`);
  }

  const minPreFaultRequests = policy.minPreFaultRequests ?? 3;
  const minFaultActiveRequests = policy.minFaultActiveRequests ?? 2;
  const minPostRecoveryRequests = policy.minPostRecoveryRequests ?? 3;
  const minPostRecoveryWorkflows = policy.minPostRecoveryWorkflows ?? 1;

  if (buckets.preFault.appRequests < minPreFaultRequests) {
    failures.push(
      `insufficient_prefault_traffic=${buckets.preFault.appRequests} (min=${minPreFaultRequests})`,
    );
  }
  if (policy.requirePreFaultZeroErrors !== false && buckets.preFault.unexpectedFailures > 0) {
    failures.push(`prefault_workload_failures=${buckets.preFault.unexpectedFailures}`);
  }
  if (buckets.preFault.droppedIterations > 0) {
    failures.push(`prefault_dropped_iterations=${buckets.preFault.droppedIterations}`);
  }

  const faultTraffic =
    buckets.faultActive.appRequests + buckets.faultActive.simulatorRequests;
  if (faultTraffic < minFaultActiveRequests) {
    failures.push(
      `fault_did_not_overlap_traffic=${faultTraffic} (min=${minFaultActiveRequests})`,
    );
  }

  if (policy.mode === 'zero_errors') {
    if (buckets.faultActive.unexpectedFailures > 0) {
      failures.push(
        `unexpected_fault_active_failures=${buckets.faultActive.unexpectedFailures}`,
      );
    }
    if (!policy.allowDroppedIterationsDuringFault && buckets.faultActive.droppedIterations > 0) {
      failures.push(
        `unexpected_fault_active_dropped_iterations=${buckets.faultActive.droppedIterations}`,
      );
    }
    if (report.exitCode !== 0) {
      failures.push(`unexpected_k6_nonzero_exit=${report.exitCode}`);
    }
  } else if (policy.mode === 'allow_expected_during_disruption') {
    if (report.exitCode !== 0 && report.exitCode !== 99) {
      failures.push(`k6_execution_error=${report.exitCode}`);
    }
    if (
      !policy.allowDroppedIterationsDuringFault &&
      buckets.faultActive.droppedIterations > 0
    ) {
      failures.push(
        `unexpected_fault_active_dropped_iterations=${buckets.faultActive.droppedIterations}`,
      );
    }
    for (const failure of buckets.faultActive.failures) {
      const kindOk = policy.allowedFailureKinds.includes(failure.kind);
      const routeOk = matchesAllowedRoute(
        failure.route,
        policy.allowedFailureRoutes,
      );
      if (!kindOk || !routeOk) {
        failures.push(
          `disallowed_fault_active_failure=${failure.kind}@${failure.route}`,
        );
      }
    }
    if (
      policy.maxFaultFailures !== undefined &&
      policy.maxFaultFailures !== null &&
      buckets.faultActive.unexpectedFailures > policy.maxFaultFailures
    ) {
      failures.push(
        `fault_active_failures_exceeded_cap=${buckets.faultActive.unexpectedFailures} (max=${policy.maxFaultFailures})`,
      );
    }
  }

  if (buckets.postRecovery.appRequests < minPostRecoveryRequests) {
    failures.push(
      `insufficient_post_recovery_traffic=${buckets.postRecovery.appRequests} (min=${minPostRecoveryRequests})`,
    );
  }
  const hasAsyncWindow =
    Number.isFinite(policy.asyncRecoveryWindowMs) &&
    policy.asyncRecoveryWindowMs > 0;
  const effectivePostWorkflows = hasAsyncWindow
    ? (buckets.postRecovery.postAsyncWorkflowIterations ?? 0)
    : buckets.postRecovery.workflowIterations;
  const effectivePostWorkflowErrors = hasAsyncWindow
    ? (buckets.postRecovery.postAsyncWorkflowErrors ?? 0)
    : (buckets.postRecovery.workflowByOutcome.error ?? 0);

  if (effectivePostWorkflows < minPostRecoveryWorkflows) {
    failures.push(
      `insufficient_post_recovery_workflows=${effectivePostWorkflows} (min=${minPostRecoveryWorkflows})`,
    );
  }
  if (
    policy.requirePostRecoveryZeroErrors !== false &&
    buckets.postRecovery.unexpectedFailures > 0
  ) {
    failures.push(
      `post_recovery_workload_failures=${buckets.postRecovery.unexpectedFailures}`,
    );
  }
  if (effectivePostWorkflowErrors > 0) {
    failures.push(
      `post_recovery_workflow_errors=${effectivePostWorkflowErrors}`,
    );
  }
  if (buckets.postRecovery.droppedIterations > 0) {
    failures.push(
      `post_recovery_dropped_iterations=${buckets.postRecovery.droppedIterations}`,
    );
  }

  return {
    passed: failures.length === 0,
    failures,
    mode: policy.mode,
    buckets,
  };
}

export async function verifyTrackedCheckoutsWithPool(pool, trackedCheckouts, baseUrl) {
  if (!Array.isArray(trackedCheckouts) || trackedCheckouts.length === 0) {
    return { passed: false, failures: ['no_tracked_prefault_checkouts'], verified: [] };
  }

  const failures = [];
  const verified = [];
  const ids = trackedCheckouts.map((c) => c.checkoutId);

  const { rows } = await pool.query(
    `
    SELECT
      c.id,
      c.customer_user_id,
      c.idempotency_key,
      c.status,
      c.total_amount_minor,
      c.currency,
      c.reservation_expires_at,
      NOW() AS db_now,
      (SELECT count(*)::int FROM order_items oi WHERE oi.checkout_id = c.id) AS item_count,
      (SELECT count(*)::int FROM order_items oi JOIN inventory_reservations ir ON ir.order_item_id = oi.id WHERE oi.checkout_id = c.id) AS reservation_count
    FROM checkouts c
    WHERE c.id = ANY($1::uuid[])
    `,
    [ids],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));

  for (const expected of trackedCheckouts) {
    const row = byId.get(expected.checkoutId);
    if (!row) {
      failures.push(`tracked_checkout_missing=${expected.checkoutId}`);
      continue;
    }
    if (
      expected.customerUserId &&
      row.customer_user_id !== expected.customerUserId
    ) {
      failures.push(`tracked_checkout_customer_mismatch=${expected.checkoutId}`);
    }
    if (
      expected.idempotencyKey &&
      row.idempotency_key !== expected.idempotencyKey
    ) {
      failures.push(`tracked_checkout_idempotency_mismatch=${expected.checkoutId}`);
    }
    if (
      expected.totalAmountMinor !== undefined &&
      Number(row.total_amount_minor) !== Number(expected.totalAmountMinor)
    ) {
      failures.push(`tracked_checkout_amount_mismatch=${expected.checkoutId}`);
    }
    if (
      expected.currency &&
      String(row.currency).toUpperCase() !== String(expected.currency).toUpperCase()
    ) {
      failures.push(`tracked_checkout_currency_mismatch=${expected.checkoutId}`);
    }
    if (Number(row.item_count) === 0 || Number(row.item_count) !== Number(row.reservation_count)) {
      failures.push(`tracked_checkout_reservation_corrupt=${expected.checkoutId}`);
    }

    let apiStatus = null;
    if ((expected.cookie || expected.customer) && baseUrl) {
      let cookie = expected.cookie ?? null;
      let readRes = cookie
        ? await fetchJsonWithTimeout(
            `${baseUrl.replace(/\/+$/, '')}/api/v1/checkouts/${expected.checkoutId}`,
            { headers: { cookie } },
          )
        : null;

      if ((!readRes || readRes.status === 401) && expected.customer) {
        const origin = new URL(baseUrl).origin;
        const loginRes = await fetchJsonWithTimeout(
          `${baseUrl.replace(/\/+$/, '')}/api/auth/sign-in/email`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin },
            body: JSON.stringify({
              email: expected.customer.email,
              password: expected.customer.password,
            }),
          },
        );
        if (!loginRes.ok) {
          failures.push(`tracked_checkout_api_signin_failed=${expected.checkoutId}:${loginRes.status}`);
          readRes = null;
        } else {
          cookie = loginRes.headers
            .getSetCookie()
            .map((c) => c.split(';')[0])
            .join('; ');
          readRes = await fetchJsonWithTimeout(
            `${baseUrl.replace(/\/+$/, '')}/api/v1/checkouts/${expected.checkoutId}`,
            { headers: { cookie } },
          );
        }
      }

      if (readRes) {
        apiStatus = readRes.status;
        if (readRes.status !== 200 || readRes.body?.id !== expected.checkoutId) {
          failures.push(`tracked_checkout_api_read_failed=${expected.checkoutId}:${readRes.status}`);
        }
      }
    }

    verified.push({
      checkoutId: row.id,
      status: row.status,
      totalAmountMinor: Number(row.total_amount_minor),
      currency: row.currency,
      apiStatus,
    });
  }

  return { passed: failures.length === 0, failures, verified };
}

export async function captureBusinessStateSnapshot(pool) {
  const { rows } = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM checkouts WHERE status = 'confirmed') AS checkouts_confirmed,
      (SELECT count(*)::int FROM checkouts WHERE status = 'pending_payment') AS checkouts_pending,
      (SELECT count(*)::int FROM checkouts WHERE status = 'cancelled') AS checkouts_cancelled,
      (SELECT count(*)::int FROM checkouts WHERE status = 'expired') AS checkouts_expired,

      (SELECT count(*)::int FROM payments) AS payments_total,
      (SELECT count(*)::int FROM payments WHERE collection_status = 'captured') AS payments_captured,
      (SELECT count(*)::int FROM payments WHERE collection_status = 'cancelled') AS payments_cancelled,
      (SELECT count(*)::int FROM payments WHERE application_status = 'applied') AS payments_applied,
      (SELECT count(*)::int FROM payments WHERE application_status = 'rejected') AS payments_rejected,
      (SELECT count(*)::int FROM payments WHERE review_required = true) AS payments_review_required,

      (SELECT count(*)::int FROM payment_refunds) AS refunds_total,
      (SELECT count(*)::int FROM payment_refunds WHERE status = 'succeeded') AS refunds_succeeded,
      (SELECT count(*)::int FROM payment_refunds WHERE status = 'failed') AS refunds_failed,

      (SELECT count(*)::int FROM inventory_reservations WHERE status = 'held') AS reservations_held,
      (SELECT count(*)::int FROM inventory_reservations WHERE status = 'consumed') AS reservations_consumed,
      (SELECT count(*)::int FROM inventory_reservations WHERE status = 'released') AS reservations_released,

      (SELECT count(*)::int FROM outbox_deliveries) AS outbox_total,
      (SELECT count(*)::int FROM outbox_deliveries WHERE state = 'completed') AS outbox_completed,
      (SELECT count(*)::int FROM outbox_deliveries WHERE state = 'dead_lettered') AS outbox_dead_lettered,
      (SELECT COALESCE(SUM(dispatch_attempts), 0)::bigint FROM outbox_deliveries) AS outbox_dispatch_attempts,
      (SELECT COALESCE(SUM(process_attempts), 0)::bigint FROM outbox_deliveries) AS outbox_process_attempts,
      (SELECT count(*)::int FROM outbox_deliveries WHERE dispatch_attempts > 1 OR process_attempts > 0) AS outbox_retried_deliveries,

      (SELECT COALESCE(SUM(attempt_count), 0)::bigint FROM payment_gateway_operations) AS payment_op_attempts,
      (SELECT COALESCE(SUM(attempt_count), 0)::bigint FROM payment_provider_events) AS provider_event_attempts
  `);

  const row = rows[0] ?? {};
  const result = {};
  for (const [k, v] of Object.entries(row)) {
    result[k] = Number(v ?? 0);
  }
  return result;
}

export function computeBusinessEffectsDelta(
  pre,
  post,
  preSimStats,
  postSimStats,
  invariantResult,
) {
  const delta = {};
  for (const key of Object.keys(post)) {
    delta[key] = Number(post[key] ?? 0) - Number(pre[key] ?? 0);
  }

  const checks = invariantResult?.checks ?? {};
  const lostOrDuplicateEffects = {
    duplicateCheckoutIdempotency: Number(checks.duplicate_checkout_idempotency ?? 0),
    duplicatePaymentsPerCheckout: Number(checks.duplicate_payments_per_checkout ?? 0),
    duplicateRefundsPerPayment: Number(checks.duplicate_refunds_per_payment ?? 0),
    duplicateOrMissingReservationEvents: Number(
      checks.duplicate_or_missing_reservation_events ?? 0,
    ),
    confirmedWithoutAppliedPayment: Number(
      checks.confirmed_without_applied_payment ?? 0,
    ),
    missingOrMismatchedReservations: Number(
      checks.missing_or_mismatched_reservations ?? 0,
    ),
    negativeOrOverReserved: Number(checks.negative_or_over_reserved ?? 0),
    reservedLedgerMismatches: Number(checks.reserved_ledger_mismatches ?? 0),
    paymentCompensationOrAmountMismatches: Number(
      checks.payment_compensation_or_amount_mismatches ?? 0,
    ),
  };

  const simulatorDelta = {
    intentsDelta:
      Number(postSimStats?.intentsCount ?? 0) -
      Number(preSimStats?.intentsCount ?? 0),
    refundsDelta:
      Number(postSimStats?.refundsCount ?? 0) -
      Number(preSimStats?.refundsCount ?? 0),
    calls: {
      createIntent:
        Number(postSimStats?.calls?.createIntent ?? 0) -
        Number(preSimStats?.calls?.createIntent ?? 0),
      retrieveIntent:
        Number(postSimStats?.calls?.retrieveIntent ?? 0) -
        Number(preSimStats?.calls?.retrieveIntent ?? 0),
      cancelIntent:
        Number(postSimStats?.calls?.cancelIntent ?? 0) -
        Number(preSimStats?.calls?.cancelIntent ?? 0),
      createRefund:
        Number(postSimStats?.calls?.createRefund ?? 0) -
        Number(preSimStats?.calls?.createRefund ?? 0),
      retrieveRefund:
        Number(postSimStats?.calls?.retrieveRefund ?? 0) -
        Number(preSimStats?.calls?.retrieveRefund ?? 0),
    },
  };

  const technicalRecoveryAttempts = {
    outboxExtraDispatchAttempts: Math.max(
      0,
      delta.outbox_dispatch_attempts - delta.outbox_total,
    ),
    outboxProcessAttempts: delta.outbox_process_attempts,
    outboxRetriedDeliveries: delta.outbox_retried_deliveries,
    paymentOpAttempts: delta.payment_op_attempts,
    providerEventAttempts: delta.provider_event_attempts,
  };

  return {
    pre,
    post,
    delta,
    simulatorDelta,
    lostOrDuplicateEffects,
    technicalRecoveryAttempts,
  };
}

export function startBacklogSampler(pool, intervalMs = 500) {
  let stopped = false;
  let inFlight = false;
  const samples = [];
  const maxObserved = {
    totalActive: 0,
    outboxActiveOrOverdue: 0,
    outboxLeaseExpired: 0,
    overdueExpirations: 0,
    paymentOpsPending: 0,
    providerEventsPending: 0,
    paymentsReconcileDue: 0,
    refundsRecoverable: 0,
  };

  const sampleOnce = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const res = await evaluateBacklogDrainWithPool(pool);
      const s = res.snapshot;
      maxObserved.totalActive = Math.max(maxObserved.totalActive, res.remaining);
      maxObserved.outboxActiveOrOverdue = Math.max(
        maxObserved.outboxActiveOrOverdue,
        res.outboxActiveOrOverdue,
      );
      maxObserved.outboxLeaseExpired = Math.max(
        maxObserved.outboxLeaseExpired,
        s.outbox_lease_expired,
      );
      maxObserved.overdueExpirations = Math.max(
        maxObserved.overdueExpirations,
        s.overdue_expirations,
      );
      maxObserved.paymentOpsPending = Math.max(
        maxObserved.paymentOpsPending,
        s.payment_ops_pending,
      );
      maxObserved.providerEventsPending = Math.max(
        maxObserved.providerEventsPending,
        s.provider_events_pending,
      );
      maxObserved.paymentsReconcileDue = Math.max(
        maxObserved.paymentsReconcileDue,
        s.payments_reconcile_due,
      );
      maxObserved.refundsRecoverable = Math.max(
        maxObserved.refundsRecoverable,
        s.refunds_recoverable,
      );
      samples.push({
        at: new Date().toISOString(),
        remaining: res.remaining,
        outboxActiveOrOverdue: res.outboxActiveOrOverdue,
        outboxScheduled: s.outbox_scheduled,
      });
    } catch {
      // Postgres itself may be temporarily unavailable during PG fault experiments.
    } finally {
      inFlight = false;
    }
  };

  void sampleOnce();
  const timer = setInterval(() => {
    void sampleOnce();
  }, intervalMs);
  timer.unref?.();

  return async function stop() {
    stopped = true;
    clearInterval(timer);
    return { maxObserved, samples };
  };
}

async function loadSeedManifestSafe(dataset) {
  const manifestPath = resolve(REPO_ROOT, `.perf-results/manifests/${dataset}.json`);
  if (!existsSync(manifestPath)) return null;
  try {
    return JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    return null;
  }
}

export async function waitForStrictFinancialReconciliation(
  pool,
  simulatorUrl,
  options = {},
) {
  const timeoutMs = options.timeoutMs ?? 45_000;
  const pollMs = options.pollMs ?? 500;
  const deadline = Date.now() + timeoutMs;

  let lastStats = null;
  let lastState = null;
  let lastAudit = null;
  while (true) {
    lastStats = await fetchSimulatorStats(simulatorUrl);
    lastState = await fetchSimulatorState(simulatorUrl);
    lastAudit = await evaluateFinancialAuditWithPool(pool, lastState, {
      allowFutureReconcile: false,
      allowOrphanedSimulatorObjects: options.allowOrphanedSimulatorObjects,
      expectedScope: options.expectedScope,
    });
    if (
      (lastAudit.passed && lastAudit.pendingReconciliationCount === 0) ||
      Date.now() >= deadline
    ) {
      break;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }

  return {
    settled: lastAudit.passed && lastAudit.pendingReconciliationCount === 0,
    strictAudit: lastAudit,
    simulatorStats: lastStats,
    simulatorState: lastState,
  };
}

export function createChaosK6WorkloadStarter(spec, envOverrides) {
  return ({
    runId,
    markWorkloadStarted,
    markWorkloadSetupComplete,
    customerOffset,
    dataset,
  }) =>
    runK6Scenario({
      scenario: spec.workload.scenario,
      dataset: dataset ?? spec.dataset.profile,
      runId: `${runId}-k6`,
      rate: String(spec.workload.rate),
      warmupDuration: spec.workload.warmupDuration,
      measureDuration: spec.workload.measureDuration,
      preAllocatedVUs: String(spec.workload.vus),
      maxVUs: String(spec.workload.maxVUs),
      customerOffset,
      extraEnv: spec.workload.extraEnv,
      noDeps: true,
      captureTimeline: true,
      deferAcceptanceToChaosRunner: true,
      onK6Starting: markWorkloadStarted,
      onSetupComplete: markWorkloadSetupComplete,
      envOverrides,
    });
}

export async function runChaosExperiment(rawSpec, callbacks, options = {}) {
  const spec = validateExperimentSpec(rawSpec);
  const env = loadPerfEnv(options.envOverrides);
  assertChaosOptIn(env);
  assertApprovedTargetUrl(env.PERF_BASE_URL, 'PERF_BASE_URL');
  assertApprovedTargetUrl(env.PERF_SIMULATOR_URL, 'PERF_SIMULATOR_URL');
  const { dbName } = assertSafePerfDatabaseUrl(env.PERF_DATABASE_URL);
  assertSafePerfRedisUrl(env.PERF_REDIS_URL);
  assertSafePerfRedisUrl(env.PERF_QUEUE_REDIS_URL);
  const queuePrefix = assertSafeChaosQueuePrefix(env.PERF_QUEUE_PREFIX);
  const composeProject = assertSafeComposeProjectName(
    spec.target.composeProject ??
      env.PERF_COMPOSE_PROJECT ??
      DEFAULT_CHAOS_COMPOSE_PROJECT,
  );

  const resultsRoot = resolve(REPO_ROOT, '.perf-results');
  mkdirSync(resultsRoot, { recursive: true });
  chmodSync(resultsRoot, 0o777);

  const { lockToken, release: releaseLock } = acquireOperationLock(
    resultsRoot,
    spec.id,
    {
      operation: 'chaos_experiment',
      lockFileName: '.chaos-experiment.lock',
      lockToken: options.lockToken,
    },
  );
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runId = options.runId || `chaos-${spec.id}-${stamp}`;
  const runDir = resolve(resultsRoot, runId);
  mkdirSync(runDir, { recursive: true });
  chmodSync(runDir, 0o777);

  const composeArgs = getComposeArgs(env);
  const { Pool, Redis } = await loadApiDependencies();
  const pool = new Pool({ connectionString: env.PERF_DATABASE_URL });
  pool.on('error', () => undefined);
  const redis = new Redis(env.PERF_REDIS_URL, {
    maxRetriesPerRequest: 2,
    connectTimeout: 5_000,
  });
  redis.on('error', () => undefined);
  const queueRedis =
    env.PERF_QUEUE_REDIS_URL !== env.PERF_REDIS_URL
      ? new Redis(env.PERF_QUEUE_REDIS_URL, {
          maxRetriesPerRequest: 2,
          connectTimeout: 5_000,
        })
      : null;
  queueRedis?.on('error', () => undefined);

  const startedAtMs = Date.now();
  let setupCompletedAtMs = null;
  let faultStartAtMs = null;
  let faultRemovedAtMs = null;
  let recoverCompletedAtMs = null;
  let readinessResumedAtMs = null;
  let stableServiceResumedAtMs = null;
  let backlogDrainedAtMs = null;
  let workloadPromise = null;
  let stopBacklogSampler = null;
  let cleanupError = null;
  let executionError = null;
  let markWorkloadStarted = () => undefined;
  const workloadStartedPromise = new Promise((resolveStart) => {
    markWorkloadStarted = resolveStart;
  });
  let markWorkloadSetupComplete = () => undefined;
  const workloadSetupCompletePromise = new Promise((resolveSetup) => {
    markWorkloadSetupComplete = () => {
      if (setupCompletedAtMs === null) {
        setupCompletedAtMs = Date.now();
      }
      resolveSetup(setupCompletedAtMs);
    };
  });
  let earlyWorkloadError = null;
  const trackedCheckouts = [];

  const effectiveDataset = options.dataset ?? spec.dataset.profile;
  const context = {
    env,
    composeArgs,
    composeProject,
    runId,
    runDir,
    pool,
    redis,
    queueRedis: queueRedis ?? redis,
    lockToken,
    dataset: effectiveDataset,
    customerOffset: options.customerOffset ?? 0,
    markWorkloadStarted,
    markWorkloadSetupComplete,
    recordTrackedCheckout: (entry) => {
      if (entry && entry.checkoutId) {
        trackedCheckouts.push(entry);
      }
    },
  };

  try {
    // 1. Fail-closed target identity checks before any seeding or fault injection.
    const dbIdentity = await verifyLiveDatabaseIdentity(pool, dbName);
    const simIdentity = await verifyLiveSimulatorIdentity(
      env.PERF_SIMULATOR_URL,
      env.PERF_SIMULATOR_IDENTITY,
      env.PERF_PAYMENTS_SIMULATED_SCOPE,
    );
    const redisIdentity = await verifyLiveRedisNamespace(
      queueRedis ?? redis,
      queuePrefix,
    );
    const composeTargets = verifyLiveComposeTargets(
      composeArgs,
      spec.target.services,
      {
        expectedProject: composeProject,
        expectedDbName: dbName,
        expectedQueuePrefix: queuePrefix,
        expectedSimScope: env.PERF_PAYMENTS_SIMULATED_SCOPE,
      },
      { ...process.env, ...env },
    );

    // 2. Deterministic seed if requested (skipped in persistent endurance after initial seed).
    const shouldSeed =
      options.seedOnStart !== undefined
        ? options.seedOnStart === true
        : spec.dataset.seedOnStart !== false;
    if (shouldSeed) {
      await runSeed({
        dataset: effectiveDataset,
        seed: spec.dataset.seed,
        lockToken,
        envOverrides: {
          ...options.envOverrides,
          ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
        },
      });
    }

    const manifest = await loadSeedManifestSafe(effectiveDataset);
    const probeCustomer =
      manifest?.customers?.length > 0
        ? manifest.customers[manifest.customers.length - 1]
        : null;
    const probeProductId = manifest?.products?.[0]?.id ?? null;

    const preBusiness = await captureBusinessStateSnapshot(pool);
    const preSimStats = await fetchSimulatorStats(env.PERF_SIMULATOR_URL);
    const preDbSnapshot = await captureDbAndRedisSnapshot(options.envOverrides);

    let probeResultSummary = null;
    if (callbacks.preCheck) {
      probeResultSummary = await withBoundedTimeout(
        callbacks.preCheck(context),
        30_000,
        `${spec.id} preCheck`,
      );
    }

    if (spec.trackCheckouts !== false && probeCustomer && probeProductId) {
      const ackCheckout = await executeAuthenticatedCheckoutFlow(
        env.PERF_BASE_URL,
        probeCustomer,
        probeProductId,
      );
      if (!ackCheckout.ok) {
        throw new Error(
          `Pre-fault acknowledged checkout probe failed (${ackCheckout.step}: ${ackCheckout.error ?? ackCheckout.status})`,
        );
      }
      trackedCheckouts.push(ackCheckout);
    }

    stopBacklogSampler = startBacklogSampler(pool, 500);

    // 3. Start steady-state workload (if concurrent with fault) and wait for setup completion.
    if (callbacks.startWorkload) {
      workloadPromise = Promise.resolve(callbacks.startWorkload(context));
      workloadPromise.catch((err) => {
        earlyWorkloadError = err;
        markWorkloadStarted();
        markWorkloadSetupComplete();
      });
      await Promise.race([
        workloadStartedPromise,
        new Promise((r) => setTimeout(r, 8_000)),
      ]);
      if (earlyWorkloadError) {
        throw earlyWorkloadError;
      }

      const setupResult = await Promise.race([
        workloadSetupCompletePromise,
        new Promise((r) => setTimeout(() => r(null), 45_000)),
      ]);
      if (earlyWorkloadError) {
        throw earlyWorkloadError;
      }
      if (setupResult === null && setupCompletedAtMs === null) {
        throw new Error(
          `Fail-closed: k6 setup for "${spec.id}" did not signal readiness within 45000ms.`,
        );
      }
    }

    if (spec.fault.preFaultDelayMs > 0) {
      await new Promise((r) => setTimeout(r, spec.fault.preFaultDelayMs));
      if (earlyWorkloadError) {
        throw earlyWorkloadError;
      }
    }

    if (spec.trackCheckouts !== false) {
      const { rows: recentRows } = await pool.query(
        `
        SELECT id, customer_user_id, idempotency_key, total_amount_minor, currency, status
        FROM checkouts
        WHERE created_at >= to_timestamp($1::double precision / 1000.0)
        ORDER BY created_at DESC
        LIMIT 5
        `,
        [startedAtMs],
      );
      for (const r of recentRows) {
        if (!trackedCheckouts.some((c) => c.checkoutId === r.id)) {
          trackedCheckouts.push({
            checkoutId: r.id,
            customerUserId: r.customer_user_id,
            idempotencyKey: r.idempotency_key,
            totalAmountMinor: Number(r.total_amount_minor),
            currency: r.currency,
            acknowledgedStatus: r.status,
          });
        }
      }
    }

    faultStartAtMs = Date.now();
    const faultOutcome = await withBoundedTimeout(
      callbacks.injectFault(context),
      30_000,
      `${spec.id} injectFault`,
    );

    if (spec.fault.durationMs > 0) {
      await new Promise((r) => setTimeout(r, spec.fault.durationMs));
    }

    faultRemovedAtMs = Date.now();
    const recoverOutcome = await withBoundedTimeout(
      callbacks.recover(context),
      Math.max(30_000, spec.recoveryDeadlineMs),
      `${spec.id} recover`,
    );
    recoverCompletedAtMs = Date.now();

    // 4. Measure readiness recovery separately from stable service business recovery.
    const readinessRecovery = await waitForHealthyReady(
      env.PERF_BASE_URL,
      spec.recoveryDeadlineMs,
    );
    readinessResumedAtMs = readinessRecovery.recoveredAtMs;

    const stableRemainingMs = Math.max(
      5_000,
      spec.recoveryDeadlineMs - (Date.now() - faultRemovedAtMs),
    );
    const stableServiceRecovery = await waitForStableServiceRecovery({
      baseUrl: env.PERF_BASE_URL,
      timeoutMs: stableRemainingMs,
      customer: probeCustomer,
      productId: probeProductId,
      consecutiveReadyRequired: 3,
    });
    stableServiceResumedAtMs = stableServiceRecovery.recoveredAtMs;

    if (workloadPromise) {
      await withBoundedTimeout(
        workloadPromise,
        Math.max(60_000, spec.recoveryDeadlineMs),
        `${spec.id} workload completion`,
      );
    }

    const drainRemainingMs = Math.max(
      5_000,
      spec.recoveryDeadlineMs - (Date.now() - faultRemovedAtMs),
    );
    let drainResult = await waitForBacklogDrain({
      timeoutMs: drainRemainingMs,
      envOverrides: options.envOverrides,
      expectedTerminals: spec.expectedTerminals,
    });
    if (drainResult.drained) {
      backlogDrainedAtMs = Date.now();
    }

    const workloadResult = workloadPromise ? await workloadPromise : null;
    const samplerSummary = stopBacklogSampler
      ? await stopBacklogSampler()
      : { maxObserved: drainResult.maxObserved ?? {}, samples: [] };
    stopBacklogSampler = null;

    // 5. Evaluate phase-bucketed workload acceptance and tracked checkout persistence.
    const graceMs = spec.workloadPolicy.inFlightDrainGraceMs ??
      (spec.workloadPolicy.mode === 'allow_expected_during_disruption' ? 2_000 : 0);
    const disruptionEndAtMs =
      Math.max(
        faultRemovedAtMs,
        readinessResumedAtMs ?? faultRemovedAtMs,
        recoverCompletedAtMs ?? faultRemovedAtMs,
      ) + graceMs;
    const asyncRecoveryEndAtMs = spec.workloadPolicy.asyncRecoveryWindowMs
      ? Math.max(disruptionEndAtMs, faultStartAtMs + spec.workloadPolicy.asyncRecoveryWindowMs)
      : disruptionEndAtMs;

    let timelineAnalysis = null;
    if (workloadResult?.report?.timelinePath && existsSync(workloadResult.report.timelinePath)) {
      timelineAnalysis = bucketK6TimelineEvents(
        readFileSync(workloadResult.report.timelinePath, 'utf8'),
        {
          setupCompletedAtMs:
            setupCompletedAtMs ?? workloadResult.report.setupCompletedAtMs,
          faultStartAtMs,
          faultRemovedAtMs,
          disruptionEndAtMs,
          asyncRecoveryEndAtMs,
        },
      );
    }

    const probeSummary =
      spec.workloadPolicy.mode === 'probe_only'
        ? {
            preFaultOk:
              (probeResultSummary?.preFaultOk ?? true) &&
              trackedCheckouts.length > 0,
            faultActiveObserved:
              faultOutcome?.faultObserved ?? true,
            postRecoveryBusinessOk:
              (recoverOutcome?.postRecoveryOk ?? true) &&
              stableServiceRecovery.healthy,
          }
        : null;

    const workloadAcceptance = evaluateWorkloadAcceptance(
      spec,
      workloadResult,
      timelineAnalysis,
      probeSummary,
    );

    const trackedCheckoutVerification =
      spec.trackCheckouts === false
        ? { passed: true, failures: [], verified: [] }
        : await verifyTrackedCheckoutsWithPool(
            pool,
            trackedCheckouts,
            env.PERF_BASE_URL,
          );

    // 6. Strict financial reconciliation checkpoint when requested, plus authoritative verification.
    const allowFutureReconcile =
      options.allowFutureReconcile ??
      spec.invariantChecks?.allowFutureReconcile ??
      (spec.workload?.scenario === 'mixed-commerce' &&
        spec.invariantChecks?.strictFinalReconciliation !== true &&
        options.strictFinalReconciliation !== true);

    let postSimStats = await fetchSimulatorStats(env.PERF_SIMULATOR_URL);
    let postSimState = await fetchSimulatorState(env.PERF_SIMULATOR_URL);

    if (
      spec.invariantChecks?.financialAudit !== false &&
      (spec.invariantChecks?.strictFinalReconciliation === true ||
        options.strictFinalReconciliation === true ||
        !allowFutureReconcile)
    ) {
      const strictCheckpoint = await waitForStrictFinancialReconciliation(
        pool,
        env.PERF_SIMULATOR_URL,
        {
          timeoutMs: Math.max(15_000, drainRemainingMs),
          allowOrphanedSimulatorObjects:
            spec.invariantChecks?.allowOrphanedSimulatorObjects,
          expectedScope: env.PERF_PAYMENTS_SIMULATED_SCOPE,
        },
      );
      postSimStats = strictCheckpoint.simulatorStats;
      postSimState = strictCheckpoint.simulatorState;
      const postStrictDrain = await waitForBacklogDrain({
        timeoutMs: 15_000,
        envOverrides: options.envOverrides,
        expectedTerminals: spec.expectedTerminals,
      });
      drainResult = postStrictDrain;
      if (postStrictDrain.drained && backlogDrainedAtMs === null) {
        backlogDrainedAtMs = Date.now();
      }
    }

    let postBusiness = await captureBusinessStateSnapshot(pool);
    let postDbSnapshot = await captureDbAndRedisSnapshot(options.envOverrides);
    let invariantResult = await verifyDatabaseInvariants({
      envOverrides: options.envOverrides,
      simulatorStats: postSimStats,
      simulatorState:
        spec.invariantChecks?.financialAudit === false ? undefined : postSimState,
      allowFutureReconcile,
      allowOrphanedSimulatorObjects: spec.invariantChecks?.allowOrphanedSimulatorObjects,
      expectedTerminals: spec.expectedTerminals,
      expectedScope: env.PERF_PAYMENTS_SIMULATED_SCOPE,
      requireDrained: true,
      allowFailure: true,
    });

    // If allowFutureReconcile is enabled and a payment's next_reconcile_at crossed clock_timestamp()
    // or a simulator capture happened at the tail of k6 before the 2s reconciler tick ran,
    // wait across real scheduler ticks so newly-due work finishes cleanly before concluding.
    for (let settleAttempt = 0; settleAttempt < 5; settleAttempt += 1) {
      if (
        !allowFutureReconcile ||
        invariantResult.passed ||
        !invariantResult.failures.every(
          (f) =>
            f.startsWith('captured_intent_not_captured_in_db=') ||
            f.startsWith('cancelled_intent_not_cancelled_in_db=') ||
            f.startsWith('undrained_backlog='),
        )
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 2_000));
      drainResult = await waitForBacklogDrain({
        timeoutMs: 10_000,
        envOverrides: options.envOverrides,
        expectedTerminals: spec.expectedTerminals,
      });
      postSimStats = await fetchSimulatorStats(env.PERF_SIMULATOR_URL);
      postSimState = await fetchSimulatorState(env.PERF_SIMULATOR_URL);
      postBusiness = await captureBusinessStateSnapshot(pool);
      postDbSnapshot = await captureDbAndRedisSnapshot(options.envOverrides);
      invariantResult = await verifyDatabaseInvariants({
        envOverrides: options.envOverrides,
        simulatorStats: postSimStats,
        simulatorState:
          spec.invariantChecks?.financialAudit === false ? undefined : postSimState,
        allowFutureReconcile,
        allowOrphanedSimulatorObjects: spec.invariantChecks?.allowOrphanedSimulatorObjects,
        expectedTerminals: spec.expectedTerminals,
        expectedScope: env.PERF_PAYMENTS_SIMULATED_SCOPE,
        requireDrained: true,
        allowFailure: true,
      });
    }

    const businessEffects = computeBusinessEffectsDelta(
      preBusiness,
      postBusiness,
      preSimStats,
      postSimStats,
      invariantResult,
    );

    const timeToReadinessMs =
      readinessResumedAtMs !== null
        ? Math.max(0, readinessResumedAtMs - faultRemovedAtMs)
        : null;
    const timeToStableServiceMs =
      stableServiceResumedAtMs !== null
        ? Math.max(0, stableServiceResumedAtMs - faultRemovedAtMs)
        : null;
    const timeToBacklogDrainMs =
      backlogDrainedAtMs !== null
        ? Math.max(0, backlogDrainedAtMs - faultRemovedAtMs)
        : null;

    const withinDeadline =
      readinessRecovery.healthy &&
      stableServiceRecovery.healthy &&
      drainResult.drained &&
      timeToReadinessMs !== null &&
      timeToStableServiceMs !== null &&
      timeToBacklogDrainMs !== null &&
      Math.max(timeToReadinessMs, timeToStableServiceMs, timeToBacklogDrainMs) <=
        spec.recoveryDeadlineMs;

    const acceptanceFailures = [
      ...(readinessRecovery.healthy ? [] : ['readiness_recovery_failed']),
      ...(stableServiceRecovery.healthy
        ? []
        : [`stable_service_recovery_failed=${stableServiceRecovery.lastError ?? 'unknown'}`]),
      ...(drainResult.drained ? [] : [`backlog_not_drained=${drainResult.reason ?? drainResult.remaining}`]),
      ...(withinDeadline ? [] : ['recovery_deadline_exceeded']),
      ...workloadAcceptance.failures,
      ...trackedCheckoutVerification.failures,
      ...invariantResult.failures,
    ];

    const passed = acceptanceFailures.length === 0;

    const k6Summary = workloadResult?.report?.k6Summary ?? null;
    const completedAtMs = Date.now();
    const report = {
      schemaVersion: 2,
      experimentId: spec.id,
      hypothesis: spec.hypothesis,
      runId,
      topology: spec.topology,
      dataset: spec.dataset,
      workload: spec.workload,
      workloadPolicy: spec.workloadPolicy,
      target: {
        ...spec.target,
        verifiedIdentity: {
          database: dbIdentity,
          simulator: {
            service: simIdentity.service,
            identity: simIdentity.identity,
            scope: simIdentity.scope,
          },
          redis: redisIdentity,
          containers: composeTargets,
        },
      },
      fault: spec.fault,
      expectedDegradedBehavior: spec.expectedDegradedBehavior,
      recoveryAction: spec.recoveryAction,
      recoveryDeadlineMs: spec.recoveryDeadlineMs,
      expectedTerminals: spec.expectedTerminals,
      cleanup: spec.cleanup,
      timestamps: {
        startedAt: new Date(startedAtMs).toISOString(),
        setupCompletedAt:
          setupCompletedAtMs !== null
            ? new Date(setupCompletedAtMs).toISOString()
            : null,
        faultStartAt: new Date(faultStartAtMs).toISOString(),
        faultRemovedAt: new Date(faultRemovedAtMs).toISOString(),
        disruptionEndAt: new Date(disruptionEndAtMs).toISOString(),
        readinessResumedAt:
          readinessResumedAtMs !== null
            ? new Date(readinessResumedAtMs).toISOString()
            : null,
        stableServiceResumedAt:
          stableServiceResumedAtMs !== null
            ? new Date(stableServiceResumedAtMs).toISOString()
            : null,
        healthyResumedAt:
          readinessResumedAtMs !== null
            ? new Date(readinessResumedAtMs).toISOString()
            : null,
        backlogDrainedAt:
          backlogDrainedAtMs !== null
            ? new Date(backlogDrainedAtMs).toISOString()
            : null,
        completedAt: new Date(completedAtMs).toISOString(),
      },
      durationsMs: {
        faultDurationMs: faultRemovedAtMs - faultStartAtMs,
        timeToReadinessMs,
        timeToStableServiceMs,
        timeToHealthyMs: timeToReadinessMs,
        timeToBacklogDrainMs,
        totalRecoveryMs:
          stableServiceResumedAtMs !== null && backlogDrainedAtMs !== null
            ? Math.max(stableServiceResumedAtMs, backlogDrainedAtMs) -
              faultRemovedAtMs
            : null,
        totalExperimentMs: completedAtMs - startedAtMs,
      },
      readinessRecovery: {
        healthy: readinessRecovery.healthy,
        elapsedMs: readinessRecovery.elapsedMs,
        probesCount: readinessRecovery.probes.length,
      },
      stableServiceRecovery: {
        healthy: stableServiceRecovery.healthy,
        elapsedMs: stableServiceRecovery.elapsedMs,
        consecutiveReady: stableServiceRecovery.consecutiveReady,
        attempts: stableServiceRecovery.attempts,
        businessCheck: stableServiceRecovery.businessCheck ?? null,
        lastError: stableServiceRecovery.lastError ?? null,
      },
      trackedCheckouts: trackedCheckoutVerification,
      workloadMetrics: k6Summary
        ? {
            preFault: timelineAnalysis?.buckets?.preFault ?? null,
            faultActive: timelineAnalysis?.buckets?.faultActive ?? null,
            postRecovery: timelineAnalysis?.buckets?.postRecovery ?? null,
            setup: timelineAnalysis?.buckets?.setup ?? null,
            totals: {
              unexpectedFailuresTotal: k6Summary.outcomes?.unexpectedFailures ?? 0,
              droppedIterations: k6Summary.outcomes?.droppedIterations ?? 0,
              totalRequests: k6Summary.throughput?.httpRequestsTotal ?? 0,
              workflowIterations: k6Summary.throughput?.workflowIterationsTotal ?? 0,
              successfulCheckouts:
                k6Summary.throughput?.successfulCheckoutsTotal ?? 0,
              k6Passed: workloadResult?.report?.passed ?? null,
              k6ExitCode: workloadResult?.report?.exitCode ?? null,
            },
            policyEvaluation: {
              mode: workloadAcceptance.mode,
              passed: workloadAcceptance.passed,
              failures: workloadAcceptance.failures,
            },
          }
        : {
            probeOnly: true,
            policyEvaluation: {
              mode: workloadAcceptance.mode,
              passed: workloadAcceptance.passed,
              failures: workloadAcceptance.failures,
            },
          },
      businessEffects,
      backlog: {
        maxObservedBacklog: samplerSummary.maxObserved,
        sampleCount: samplerSummary.samples.length,
        drainResult,
      },
      terminalOutcomes: {
        expectedTerminals: spec.expectedTerminals,
        actual: {
          outboxDeadLettered: drainResult.snapshot.outbox_dead_lettered,
          paymentsReviewRequired: drainResult.snapshot.payments_review_required,
          paymentOpsReview: drainResult.snapshot.payment_ops_review,
          providerEventsReview: drainResult.snapshot.provider_events_review,
          providerEventsExhausted: drainResult.snapshot.provider_events_exhausted,
          refundsUnresolvedFailed: drainResult.snapshot.refunds_unresolved_failed,
          refundsReviewBlocked: drainResult.snapshot.refunds_review_blocked,
        },
        invariantFailures: invariantResult.failures,
      },
      financialAudit: invariantResult.financialAudit ?? null,
      simulatorMutations: postSimState.stats?.mutations ?? null,
      simulatorReplays: postSimState.stats?.idempotentReplays ?? null,
      simulatorFaultsInjected: postSimState.stats?.faultsInjected ?? null,
      postDbSnapshot: {
        pgActivity: postDbSnapshot.pgActivity,
        pgDatabaseSizeBytes: postDbSnapshot.pgDatabaseSizeBytes ?? null,
        ungrantedLocks: postDbSnapshot.ungrantedLocks,
        redis: postDbSnapshot.redis,
      },
      preDbSnapshot: {
        pgActivity: preDbSnapshot.pgActivity,
        pgDatabaseSizeBytes: preDbSnapshot.pgDatabaseSizeBytes ?? null,
        redis: preDbSnapshot.redis,
      },
      withinDeadline,
      acceptanceFailures,
      passed,
    };

    writeFileSync(
      resolve(runDir, 'report.json'),
      JSON.stringify(report, null, 2),
    );

    if (!passed && !options.allowFailure) {
      throw new Error(
        `Chaos experiment "${spec.id}" failed (${acceptanceFailures.join('; ')}). See ${runDir}/report.json`,
      );
    }

    return { passed, runId, runDir, report };
  } catch (error) {
    executionError = error;
    throw error;
  } finally {
    if (stopBacklogSampler) {
      await stopBacklogSampler().catch(() => undefined);
    }
    if (callbacks.cleanup) {
      try {
        await withBoundedTimeout(
          callbacks.cleanup(context),
          30_000,
          `${spec.id} cleanup`,
        );
      } catch (err) {
        cleanupError = err;
      }
    }
    if (queueRedis) {
      await queueRedis.quit().catch(() => queueRedis.disconnect());
    }
    await redis.quit().catch(() => redis.disconnect());
    await pool.end().catch(() => undefined);
    releaseLock();
    if (cleanupError && !executionError) {
      throw cleanupError;
    }
  }
}
