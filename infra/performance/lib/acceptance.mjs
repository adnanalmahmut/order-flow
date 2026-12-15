const capacity = new Set([
  'public-browse',
  'catalog-search',
  'authenticated-reads',
  'cart-and-quote',
  'single-store-checkout',
  'multi-store-checkout',
  'mixed-commerce',
  'full-purchase',
]);
const purchase = new Set(['full-purchase', 'smoke']);
const checkout = new Set([
  'single-store-checkout',
  'multi-store-checkout',
  ...purchase,
]);

export function evaluateRun(summary, scenario, runId) {
  const failures = [];
  const { throughput: t, outcomes: o, latencyMs: l } = summary ?? {};
  if (
    !t ||
    !o ||
    !l ||
    summary.scenario !== scenario ||
    summary.runId !== runId
  ) {
    return { passed: false, failures: ['missing or mismatched summary'] };
  }
  const check = (condition, label) => {
    if (!condition) failures.push(label);
  };
  check(summary.thresholdFailures?.length === 0, 'k6 thresholds');
  check(
    o.checksPassRate === 1 &&
      o.unexpectedFailures === 0 &&
      o.workflowFailures === 0,
    'functional checks',
  );
  check(
    t.httpRequestsTotal > 0 &&
      t.started > 0 &&
      t.workflowIterationsTotal === t.started,
    'workflow completion',
  );
  check(
    Number.isSafeInteger(t.planned) &&
      t.planned > 0 &&
      (capacity.has(scenario) || scenario === 'spike-commerce'
        ? t.started >= t.planned * 0.99 &&
          t.started <= Math.ceil(t.planned * 1.01)
        : t.started === t.planned),
    'target load',
  );
  check(o.droppedIterations === 0, 'dropped iterations');
  if (checkout.has(scenario))
    check(t.successfulCheckoutsTotal === t.started, 'checkout count');
  if (purchase.has(scenario))
    check(t.confirmedPurchases === t.started, 'purchase confirmation');
  if (scenario === 'idempotency-replay')
    check(
      t.started === 40 &&
        t.successfulCheckoutsTotal === 15 &&
        o.businessConflicts === 10,
      'replay totals',
    );
  if (capacity.has(scenario)) {
    const budget = (name, p95, p99) => {
      const trend = l[name];
      check(
        Number.isFinite(trend?.p95) && trend.p95 >= 0 && trend.p95 <= p95,
        name + ' p95',
      );
      check(
        Number.isFinite(trend?.p99) &&
          trend.p99 >= trend.p95 &&
          trend.p99 <= p99,
        name + ' p99',
      );
    };
    budget('http', 150, 300);
    if (checkout.has(scenario) || scenario === 'mixed-commerce')
      budget('checkout', 300, 600);
    if (scenario === 'full-purchase') budget('workflow', 10000, 20000);
    else if (scenario === 'mixed-commerce') budget('workflow', 1000, 20000);
    else budget('workflow', 1000, 2000);
  }
  return { passed: failures.length === 0, failures };
}

export const EXPECTED_STRESS_CASES = [
  { scenario: 'public-browse', rate: 250, write: false },
  { scenario: 'public-browse', rate: 350, write: false },
  { scenario: 'mixed-commerce', rate: 80, write: true },
  { scenario: 'mixed-commerce', rate: 110, write: true },
  { scenario: 'single-store-checkout', rate: 20, write: true },
  { scenario: 'single-store-checkout', rate: 35, write: true },
];

const writeScenarios = new Set([
  'mixed-commerce',
  'single-store-checkout',
  'spike-commerce',
]);

function resolveRunRate(run) {
  const raw =
    run?.rate ??
    run?.workload?.rate ??
    run?.metadata?.workload?.rate ??
    null;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : null;
}

export function overloadExecuted(
  run,
  write = writeScenarios.has(run?.scenario),
) {
  const t = run?.throughput;
  if (!run || run.error || !t) return false;
  if (
    typeof run.exitCode === 'number' &&
    run.exitCode !== 0 &&
    run.exitCode !== 99
  ) {
    return false;
  }
  const executed =
    Number.isSafeInteger(t.httpRequestsTotal) &&
    t.httpRequestsTotal > 0 &&
    Number.isSafeInteger(t.started) &&
    t.started > 0 &&
    Number.isSafeInteger(t.workflowIterationsTotal) &&
    t.workflowIterationsTotal > 0 &&
    t.workflowIterationsTotal <= t.started;
  if (!executed) return false;
  if (!write) return run.invariantsPassed !== false;
  return run.drainResult?.drained === true && run.invariantsPassed === true;
}

export function evaluateStressEvidence(runs) {
  const failures = [];
  if (!Array.isArray(runs) || runs.length !== EXPECTED_STRESS_CASES.length) {
    failures.push(
      `expected ${EXPECTED_STRESS_CASES.length} stress runs, got ${Array.isArray(runs) ? runs.length : 0}`,
    );
    return { passed: false, failures };
  }

  const seenRunIds = new Set();
  for (const run of runs) {
    if (!run || typeof run.runId !== 'string' || !run.runId) {
      failures.push('missing runId');
      continue;
    }
    if (seenRunIds.has(run.runId)) {
      failures.push(`duplicate runId: ${run.runId}`);
    }
    seenRunIds.add(run.runId);
  }

  const matchedIndices = new Set();
  for (const expected of EXPECTED_STRESS_CASES) {
    const label = `${expected.scenario}@${expected.rate}`;
    const matches = [];
    runs.forEach((run, index) => {
      if (
        run?.scenario === expected.scenario &&
        resolveRunRate(run) === expected.rate
      ) {
        matches.push({ run, index });
      }
    });
    if (matches.length === 0) {
      failures.push(`missing stress case ${label}`);
      continue;
    }
    if (matches.length > 1) {
      failures.push(`duplicate stress case ${label} (${matches.length}x)`);
      continue;
    }
    const { run, index } = matches[0];
    matchedIndices.add(index);
    if (!overloadExecuted(run, expected.write)) {
      failures.push(`invalid execution/recovery for ${label}`);
      continue;
    }
    const planned = Number(run.throughput?.planned ?? 0);
    const minStarted = Math.max(
      10,
      Number.isFinite(planned) && planned > 0 ? Math.floor(planned * 0.1) : 0,
    );
    if (run.throughput.started < minStarted) {
      failures.push(
        `insufficient started workflows for ${label} (${run.throughput.started} < ${minStarted})`,
      );
    }
  }

  for (let i = 0; i < runs.length; i += 1) {
    if (!matchedIndices.has(i)) {
      const r = runs[i];
      failures.push(
        `unexpected stress case ${r?.scenario ?? 'unknown'}@${resolveRunRate(r) ?? 'missing'}`,
      );
    }
  }

  return { passed: failures.length === 0, failures };
}

export function evaluateSpikeRecovery(run) {
  const failures = [];
  if (!run || run.scenario !== 'spike-commerce') {
    return { passed: false, failures: ['missing or mismatched spike-commerce run'] };
  }
  if (!overloadExecuted(run, true)) {
    failures.push('spike execution, drain or invariants failed');
  }
  const phases = run.spikePhases ?? run.k6Summary?.spikePhases ?? null;
  if (!phases || !phases.baseline || !phases.peak || !phases.recovery) {
    failures.push('missing baseline/peak/recovery phase measurements');
    return { passed: false, failures };
  }

  const baseRate = Number(phases.baseRate);
  const peakRate = Number(phases.peakRate);
  if (
    !Number.isFinite(baseRate) ||
    !Number.isFinite(peakRate) ||
    baseRate <= 0 ||
    peakRate <= baseRate
  ) {
    failures.push('invalid spike baseRate/peakRate configuration');
  }

  const validPhase = (phase, name) => {
    const p50 = phase?.durationMs?.p50;
    const p95 = phase?.durationMs?.p95;
    if (
      !Number.isFinite(phase?.workflows) ||
      phase.workflows <= 0 ||
      !Number.isFinite(phase?.workflowsPerSecond) ||
      phase.workflowsPerSecond <= 0 ||
      !Number.isFinite(phase?.failureRate) ||
      phase.failureRate < 0 ||
      !Number.isFinite(p50) ||
      p50 < 0 ||
      !Number.isFinite(p95) ||
      p95 < 0
    ) {
      failures.push(`missing or invalid ${name} metrics`);
      return false;
    }
    return true;
  };

  const { baseline, peak, recovery } = phases;
  const hasAll =
    validPhase(baseline, 'baseline') &&
    validPhase(peak, 'peak') &&
    validPhase(recovery, 'recovery');
  if (!hasAll) {
    return { passed: false, failures };
  }

  const minBaseline = Math.max(
    10,
    Math.floor((Number(baseline.plannedWorkflows) || 0) * 0.8),
  );
  if (baseline.workflows < minBaseline) {
    failures.push(
      `baseline workflows too low (${baseline.workflows} < ${minBaseline})`,
    );
  }
  if (baseline.failureRate > 0.05) {
    failures.push(`baseline failureRate too high (${baseline.failureRate})`);
  }

  const minPeak = Math.max(
    20,
    Math.floor((Number(peak.plannedWorkflows) || 0) * 0.25),
  );
  if (peak.workflows < minPeak || peak.workflows <= baseline.workflows) {
    failures.push(
      `peak did not surge (${peak.workflows} workflows vs baseline ${baseline.workflows})`,
    );
  }
  if (peak.workflowsPerSecond < baseline.workflowsPerSecond * 1.5) {
    failures.push(
      `peak rate did not reach surge (${peak.workflowsPerSecond}/s < 1.5x baseline ${baseline.workflowsPerSecond}/s)`,
    );
  }

  const minRecovery = Math.max(
    10,
    Math.floor((Number(recovery.plannedWorkflows) || 0) * 0.85),
  );
  if (recovery.workflows < minRecovery) {
    failures.push(
      `recovery workflows too low (${recovery.workflows} < ${minRecovery})`,
    );
  }
  if (recovery.workflowsPerSecond < baseline.workflowsPerSecond * 0.85) {
    failures.push(
      `recovery throughput did not return to baseline (${recovery.workflowsPerSecond}/s < 0.85x ${baseline.workflowsPerSecond}/s)`,
    );
  }
  const maxRecoveryFailureRate = Math.max(0.02, baseline.failureRate + 0.01);
  if (recovery.failureRate > maxRecoveryFailureRate) {
    failures.push(
      `recovery failureRate did not recover (${recovery.failureRate} > ${maxRecoveryFailureRate})`,
    );
  }
  const maxRecoveryP50 = Math.max(
    baseline.durationMs.p50 * 2,
    baseline.durationMs.p50 + 100,
  );
  if (recovery.durationMs.p50 > 500 || recovery.durationMs.p50 > maxRecoveryP50) {
    failures.push(
      `recovery p50 latency did not recover (${recovery.durationMs.p50}ms vs baseline ${baseline.durationMs.p50}ms)`,
    );
  }
  const maxRecoveryP95 = Math.max(
    baseline.durationMs.p95 * 2,
    baseline.durationMs.p95 + 250,
  );
  if (recovery.durationMs.p95 > 2000 || recovery.durationMs.p95 > maxRecoveryP95) {
    failures.push(
      `recovery p95 latency did not recover (${recovery.durationMs.p95}ms vs baseline ${baseline.durationMs.p95}ms)`,
    );
  }

  return { passed: failures.length === 0, failures };
}

export function evaluateCampaign(summary, options) {
  const selected = (name) => !options.only || options.only.has(name);
  const failures = [];
  const check = (name, ok) => {
    if (!ok) failures.push(name);
  };
  if (summary?.failureReason) {
    failures.push(`campaign failure: ${summary.failureReason}`);
  }
  if (selected('smoke')) {
    check('smoke', summary.smoke?.passed);
    check('rate limit', summary.rateLimit?.passed);
  }
  if (selected('sustainable')) {
    check(
      'sustainable',
      summary.sustainable?.length === 6 &&
        summary.sustainable.every((r) => r.passed === true),
    );
  }
  if (selected('soak') && !options.skipSoak) {
    const soak = summary.soak;
    check(
      'soak',
      soak?.k6?.passed && soak.drainResult?.drained && soak.invariantsPassed,
    );
  }
  if (selected('correctness')) {
    const c = summary.correctness ?? {};
    for (const name of [
      'idempotencyReplay',
      'multiStoreCheckout',
      'fullPurchase',
    ])
      check(name, c[name]?.passed);
    const flash = c.flashSale;
    check(
      'flash sale',
      flash?.postContentionInvariants?.passed &&
        flash.postCaptureInvariants?.passed &&
        flash.capturePhase?.drain?.drained &&
        flash.capturePhase.winners === flash.expectedUnits,
    );
    check(
      'duplicate events',
      c.duplicateEvents?.duplicateConstraintBlocked &&
        c.duplicateEvents.finalInvariants?.passed,
    );
    const exp = c.expirationBurst;
    check(
      'expiration',
      exp?.drain?.drained &&
        exp.invariants?.passed &&
        exp.latenessSeconds?.count === exp.targetCount &&
        Number.isFinite(exp.latenessSeconds?.p95_sec) &&
        exp.latenessSeconds.p95_sec <= 30,
    );
  }
  // Overload is exploratory: latency budgets and thresholds may fail, but the run must execute the
  // configured workloads, drain write paths, keep invariants, and prove spike baseline->peak->recovery.
  if (selected('stress')) {
    const stress = evaluateStressEvidence(summary.stressBreakpoint);
    if (!stress.passed) {
      failures.push(`stress evidence (${stress.failures.join('; ')})`);
    }
  }
  if (selected('spike')) {
    const spike = evaluateSpikeRecovery(summary.spike);
    if (!spike.passed) {
      failures.push(`spike recovery (${spike.failures.join('; ')})`);
    }
  }
  return { passed: failures.length === 0, failures };
}

export function requireAcceptance(result) {
  if (!result.passed)
    throw new Error('Required checks failed: ' + result.failures.join(', '));
}
