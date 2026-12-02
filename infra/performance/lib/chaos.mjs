import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { loadApiDependencies } from './api-deps.mjs';
import { loadPerfEnv, REPO_ROOT } from './env.mjs';
import {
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
import { runSeed } from '../scripts/seed.mjs';
import { getComposeArgs } from '../scripts/stack.mjs';
import {
  evaluateBacklogDrainWithPool,
  verifyDatabaseInvariants,
  waitForBacklogDrain,
} from '../scripts/verify-invariants.mjs';

const REQUIRED_SPEC_FIELDS = [
  'id',
  'hypothesis',
  'topology',
  'dataset',
  'workload',
  'target',
  'fault',
  'expectedDegradedBehavior',
  'recoveryAction',
  'recoveryDeadlineMs',
  'invariantChecks',
  'expectedTerminals',
  'cleanup',
];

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
  return spec;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function acquireExperimentLock(lockDir, experimentId) {
  mkdirSync(lockDir, { recursive: true });
  const lockPath = resolve(lockDir, '.chaos-experiment.lock');

  const tryCreate = () => {
    const fd = openSync(lockPath, 'wx');
    try {
      const payload = JSON.stringify({
        experimentId,
        pid: process.pid,
        startedAt: new Date().toISOString(),
      });
      writeFileSync(fd, payload, 'utf8');
    } finally {
      closeSync(fd);
    }
  };

  try {
    tryCreate();
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    let existing = null;
    try {
      existing = JSON.parse(readFileSync(lockPath, 'utf8'));
    } catch {
      existing = null;
    }
    if (existing && isPidAlive(existing.pid)) {
      throw new Error(
        `Fail-closed: overlapping chaos experiment blocked ("${existing.experimentId}" running under pid ${existing.pid}).`,
      );
    }
    // Stale lock from an exited process; clean and re-acquire once.
    try {
      unlinkSync(lockPath);
    } catch {
      // Ignore race; next tryCreate will fail closed if another process won.
    }
    tryCreate();
  }

  let released = false;
  return function release() {
    if (released) return;
    released = true;
    try {
      unlinkSync(lockPath);
    } catch {
      // Ignore if already removed.
    }
  };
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

  const releaseLock = acquireExperimentLock(resultsRoot, spec.id);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runId = options.runId || `chaos-${spec.id}-${stamp}`;
  const runDir = resolve(resultsRoot, runId);
  mkdirSync(runDir, { recursive: true });
  chmodSync(runDir, 0o777);

  const composeArgs = getComposeArgs(env);
  const { Pool, Redis } = await loadApiDependencies();
  const pool = new Pool({ connectionString: env.PERF_DATABASE_URL });
  const redis = new Redis(env.PERF_REDIS_URL, {
    maxRetriesPerRequest: 2,
    connectTimeout: 5_000,
  });
  const queueRedis =
    env.PERF_QUEUE_REDIS_URL !== env.PERF_REDIS_URL
      ? new Redis(env.PERF_QUEUE_REDIS_URL, {
          maxRetriesPerRequest: 2,
          connectTimeout: 5_000,
        })
      : null;

  const startedAtMs = Date.now();
  let faultStartAtMs = null;
  let faultRemovedAtMs = null;
  let healthyResumedAtMs = null;
  let backlogDrainedAtMs = null;
  let workloadPromise = null;
  let stopBacklogSampler = null;
  let cleanupError = null;
  let executionError = null;
  let markWorkloadStarted = () => undefined;
  const workloadStartedPromise = new Promise((resolveStart) => {
    markWorkloadStarted = resolveStart;
  });
  let earlyWorkloadError = null;
  let context = {
    env,
    composeArgs,
    composeProject,
    runId,
    runDir,
    pool,
    redis,
    queueRedis: queueRedis ?? redis,
    markWorkloadStarted,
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

    // 2. Deterministic seed if requested.
    if (spec.dataset.seedOnStart !== false) {
      await runSeed({
        dataset: spec.dataset.profile,
        seed: spec.dataset.seed,
        envOverrides: {
          ...options.envOverrides,
          ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
        },
      });
    }

    const preBusiness = await captureBusinessStateSnapshot(pool);
    const preSimStats = await fetchSimulatorStats(env.PERF_SIMULATOR_URL);
    const preDbSnapshot = await captureDbAndRedisSnapshot(options.envOverrides);

    if (callbacks.preCheck) {
      await withBoundedTimeout(
        callbacks.preCheck(context),
        30_000,
        `${spec.id} preCheck`,
      );
    }

    stopBacklogSampler = startBacklogSampler(pool, 500);

    // 3. Start steady-state workload (if concurrent with fault) and inject fault.
    if (callbacks.startWorkload) {
      workloadPromise = Promise.resolve(callbacks.startWorkload(context));
      workloadPromise.catch((err) => {
        earlyWorkloadError = err;
        markWorkloadStarted();
      });
      await Promise.race([
        workloadStartedPromise,
        new Promise((r) => setTimeout(r, 8_000)),
      ]);
      if (earlyWorkloadError) {
        throw earlyWorkloadError;
      }
    }

    if (spec.fault.preFaultDelayMs > 0) {
      await new Promise((r) => setTimeout(r, spec.fault.preFaultDelayMs));
      if (earlyWorkloadError) {
        throw earlyWorkloadError;
      }
    }

    faultStartAtMs = Date.now();
    await withBoundedTimeout(
      callbacks.injectFault(context),
      30_000,
      `${spec.id} injectFault`,
    );

    if (spec.fault.durationMs > 0) {
      await new Promise((r) => setTimeout(r, spec.fault.durationMs));
    }

    faultRemovedAtMs = Date.now();
    await withBoundedTimeout(
      callbacks.recover(context),
      Math.max(30_000, spec.recoveryDeadlineMs),
      `${spec.id} recover`,
    );

    // 4. Measure recovery: service readiness + backlog drainage within recoveryDeadlineMs.
    const healthRecovery = await waitForHealthyReady(
      env.PERF_BASE_URL,
      spec.recoveryDeadlineMs,
    );
    healthyResumedAtMs = healthRecovery.recoveredAtMs;

    if (workloadPromise) {
      await withBoundedTimeout(
        workloadPromise,
        Math.max(60_000, spec.recoveryDeadlineMs),
        `${spec.id} workload completion`,
      );
    }

    const remainingDeadlineMs = Math.max(
      5_000,
      spec.recoveryDeadlineMs - (Date.now() - faultRemovedAtMs),
    );
    const drainResult = await waitForBacklogDrain({
      timeoutMs: remainingDeadlineMs,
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

    // 5. Authoritative post-recovery verification.
    const postBusiness = await captureBusinessStateSnapshot(pool);
    const postSimStats = await fetchSimulatorStats(env.PERF_SIMULATOR_URL);
    const postSimState = await fetchSimulatorState(env.PERF_SIMULATOR_URL);
    const postDbSnapshot = await captureDbAndRedisSnapshot(options.envOverrides);
    const invariantResult = await verifyDatabaseInvariants({
      envOverrides: options.envOverrides,
      simulatorStats: postSimStats,
      simulatorState:
        spec.invariantChecks?.financialAudit === false ? undefined : postSimState,
      allowFutureReconcile:
        spec.invariantChecks?.allowFutureReconcile ??
        spec.workload?.scenario === 'mixed-commerce',
      allowOrphanedSimulatorObjects: spec.invariantChecks?.allowOrphanedSimulatorObjects,
      expectedTerminals: spec.expectedTerminals,
      requireDrained: true,
      allowFailure: true,
    });

    const businessEffects = computeBusinessEffectsDelta(
      preBusiness,
      postBusiness,
      preSimStats,
      postSimStats,
      invariantResult,
    );

    const timeToHealthyMs =
      healthyResumedAtMs !== null
        ? Math.max(0, healthyResumedAtMs - faultRemovedAtMs)
        : null;
    const timeToBacklogDrainMs =
      backlogDrainedAtMs !== null
        ? Math.max(0, backlogDrainedAtMs - faultRemovedAtMs)
        : null;

    const withinDeadline =
      healthRecovery.healthy &&
      drainResult.drained &&
      timeToHealthyMs !== null &&
      timeToBacklogDrainMs !== null &&
      Math.max(timeToHealthyMs, timeToBacklogDrainMs) <= spec.recoveryDeadlineMs;

    const k6Summary = workloadResult?.report?.k6Summary ?? null;
    const workloadOk =
      workloadResult === null ||
      workloadResult?.report?.passed === true ||
      spec.fault.allowWorkloadErrorsDuringFault === true;

    const passed =
      withinDeadline &&
      invariantResult.passed === true &&
      workloadOk;

    const completedAtMs = Date.now();
    const report = {
      schemaVersion: 1,
      experimentId: spec.id,
      hypothesis: spec.hypothesis,
      runId,
      topology: spec.topology,
      dataset: spec.dataset,
      workload: spec.workload,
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
        faultStartAt: new Date(faultStartAtMs).toISOString(),
        faultRemovedAt: new Date(faultRemovedAtMs).toISOString(),
        healthyResumedAt:
          healthyResumedAtMs !== null
            ? new Date(healthyResumedAtMs).toISOString()
            : null,
        backlogDrainedAt:
          backlogDrainedAtMs !== null
            ? new Date(backlogDrainedAtMs).toISOString()
            : null,
        completedAt: new Date(completedAtMs).toISOString(),
      },
      durationsMs: {
        faultDurationMs: faultRemovedAtMs - faultStartAtMs,
        timeToHealthyMs,
        timeToBacklogDrainMs,
        totalRecoveryMs:
          healthyResumedAtMs !== null && backlogDrainedAtMs !== null
            ? Math.max(healthyResumedAtMs, backlogDrainedAtMs) - faultRemovedAtMs
            : null,
        totalExperimentMs: completedAtMs - startedAtMs,
      },
      workloadMetrics: k6Summary
        ? {
            errorsDuringFault: k6Summary.outcomes?.unexpectedFailures ?? 0,
            droppedIterations: k6Summary.outcomes?.droppedIterations ?? 0,
            totalRequests: k6Summary.throughput?.httpRequestsTotal ?? 0,
            workflowIterations: k6Summary.throughput?.workflowIterationsTotal ?? 0,
            successfulCheckouts:
              k6Summary.throughput?.successfulCheckoutsTotal ?? 0,
            k6Passed: workloadResult?.report?.passed ?? null,
          }
        : null,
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
        ungrantedLocks: postDbSnapshot.ungrantedLocks,
        redis: postDbSnapshot.redis,
      },
      preDbSnapshot: {
        pgActivity: preDbSnapshot.pgActivity,
        redis: preDbSnapshot.redis,
      },
      withinDeadline,
      passed,
    };

    writeFileSync(
      resolve(runDir, 'report.json'),
      JSON.stringify(report, null, 2),
    );

    if (!passed && !options.allowFailure) {
      throw new Error(
        `Chaos experiment "${spec.id}" failed (withinDeadline=${withinDeadline}, invariantsPassed=${invariantResult.passed}, failures=${invariantResult.failures.join('; ')}). See ${runDir}/report.json`,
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
