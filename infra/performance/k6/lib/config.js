const APPROVED_HOSTS = {
  '127.0.0.1': true,
  localhost: true,
  '::1': true,
  '[::1]': true,
  'perf-lb': true,
  'perf-api': true,
  'perf-payment-sim': true,
};

function parseHttpUrl(rawUrl, label) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error(`Fail-closed: missing ${label} URL`);
  }
  const match = rawUrl.match(/^(https?):\/\/(\[[^\]]+\]|[^/:]+)(?::(\d+))?(\/.*)?$/i);
  if (!match) {
    throw new Error(`Fail-closed: invalid ${label} URL "${rawUrl}"`);
  }
  const host = match[2].toLowerCase();
  if (!APPROVED_HOSTS[host]) {
    throw new Error(
      `Fail-closed: ${label} host "${match[2]}" is not an approved local/isolated target`,
    );
  }
  return rawUrl.replace(/\/+$/, '');
}

export function getConfig() {
  if (__ENV.ORDERFLOW_PERF_ENV !== 'isolated') {
    throw new Error(
      'Fail-closed: ORDERFLOW_PERF_ENV=isolated is required inside k6 scripts',
    );
  }

  const baseUrl = parseHttpUrl(
    __ENV.PERF_BASE_URL || 'http://perf-lb:4100',
    'PERF_BASE_URL',
  );
  const simulatorUrl = parseHttpUrl(
    __ENV.PERF_SIMULATOR_URL || 'http://perf-payment-sim:4195',
    'PERF_SIMULATOR_URL',
  );

  const rate = Number(__ENV.PERF_RATE || '10');
  const preAllocatedVUs = __ENV.PERF_PREALLOCATED_VUS
    ? Number(__ENV.PERF_PREALLOCATED_VUS)
    : Math.max(4, Math.min(200, Math.ceil(rate * 1.5)));
  const maxVUs = __ENV.PERF_MAX_VUS
    ? Number(__ENV.PERF_MAX_VUS)
    : Math.max(10, Math.min(400, rate * 4));

  return {
    baseUrl,
    simulatorUrl,
    trustedOrigin: __ENV.PERF_TRUSTED_ORIGIN || 'http://127.0.0.1:4100',
    manifestPath:
      __ENV.PERF_MANIFEST_PATH || '/results/manifests/smoke.json',
    preparedManifestPath:
      __ENV.PERF_PREPARED_MANIFEST_PATH ||
      '/results/manifests/flash-sale-prepared.json',
    seed: Number(__ENV.PERF_SEED || '20261202'),
    warmupDuration: __ENV.PERF_WARMUP_DURATION || '10s',
    measureDuration: __ENV.PERF_MEASURE_DURATION || '30s',
    rate,
    timeUnit: __ENV.PERF_TIME_UNIT || '1s',
    preAllocatedVUs,
    maxVUs,
    vus: Number(__ENV.PERF_VUS || '2'),
    iterations: Number(__ENV.PERF_ITERATIONS || '2'),
    runId: __ENV.PERF_RUN_ID || 'manual-run',
    resultsDir: __ENV.PERF_RESULTS_DIR || '/results',
    scenarioName: __ENV.PERF_SCENARIO || 'smoke',
    rateLimitProfile: __ENV.PERF_RATE_LIMIT_PROFILE || 'benchmark',
  };
}
