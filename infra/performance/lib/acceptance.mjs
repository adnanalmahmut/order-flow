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

const writeScenarios = new Set([
  'mixed-commerce',
  'single-store-checkout',
  'spike-commerce',
]);

export function overloadExecuted(
  run,
  write = writeScenarios.has(run?.scenario),
) {
  const t = run?.throughput;
  if (!run || run.error || !t) return false;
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

export function evaluateCampaign(summary, options) {
  const selected = (name) => !options.only || options.only.has(name);
  const failures = [];
  const check = (name, ok) => {
    if (!ok) failures.push(name);
  };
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
  // Overload is exploratory: latency budgets and thresholds may fail, but the run must have executed real
  // traffic, and write scenarios must drain and keep invariants. Missing or empty evidence fails.
  if (selected('stress')) {
    const runs = Array.isArray(summary.stressBreakpoint)
      ? summary.stressBreakpoint
      : [];
    check(
      'stress evidence',
      runs.length === 6 && runs.every((r) => overloadExecuted(r)),
    );
  }
  if (selected('spike'))
    check('spike recovery', overloadExecuted(summary.spike, true));
  return { passed: failures.length === 0, failures };
}

export function requireAcceptance(result) {
  if (!result.passed)
    throw new Error('Required checks failed: ' + result.failures.join(', '));
}
