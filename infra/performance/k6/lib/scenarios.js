export function buildArrivalRateScenarios(options) {
  const {
    exec = 'runWorkload',
    rate,
    timeUnit = '1s',
    warmupDuration = '10s',
    measureDuration = '30s',
    preAllocatedVUs = Math.max(4, Math.min(200, Math.ceil(rate * 1.5))),
    maxVUs = Math.max(10, Math.min(400, rate * 4)),
  } = options;

  return {
    warmup: {
      executor: 'constant-arrival-rate',
      exec,
      rate,
      timeUnit,
      duration: warmupDuration,
      preAllocatedVUs,
      maxVUs,
      tags: { phase: 'warmup' },
    },
    measure: {
      executor: 'constant-arrival-rate',
      exec,
      startTime: warmupDuration,
      rate,
      timeUnit,
      duration: measureDuration,
      preAllocatedVUs,
      maxVUs,
      tags: { phase: 'measure' },
    },
  };
}

export function buildFixedConcurrencyScenario(options) {
  const {
    exec = 'runWorkload',
    vus = 2,
    iterations = 2,
    maxDuration = '2m',
  } = options;

  return {
    fixed_run: {
      executor: 'per-vu-iterations',
      exec,
      vus,
      iterations,
      maxDuration,
      tags: { phase: 'measure' },
    },
  };
}

export function buildSharedIterationsScenario(options) {
  const {
    exec = 'runWorkload',
    vus = 50,
    iterations = 1000,
    maxDuration = '3m',
  } = options;

  return {
    shared_run: {
      executor: 'shared-iterations',
      exec,
      vus,
      iterations,
      maxDuration,
      tags: { phase: 'measure' },
    },
  };
}

export function buildThresholds(extra = {}) {
  return {
    checks: ['rate==1.0'],
    'checks{phase:measure}': ['rate==1.0'],
    'dropped_iterations{phase:measure}': ['count==0'],
    'dropped_iterations{phase:warmup}': ['count>=0'],
    orderflow_workflow_failures_total: ['count==0'],
    orderflow_workflow_iterations_total: ['count>0'],
    orderflow_unexpected_failures_total: ['count==0'],
    ...extra,
  };
}
