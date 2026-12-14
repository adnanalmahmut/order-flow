import { recordStart } from '../lib/metrics.js';
import { check } from 'k6';
import { getConfig } from '../lib/config.js';
import { apiRequest } from '../lib/http.js';
import { recordWorkflowOutcome } from '../lib/metrics.js';
import {
  buildFixedConcurrencyScenario,
  buildThresholds,
} from '../lib/scenarios.js';
import { createSummaryHandler } from '../lib/summary.js';

const config = getConfig();
const REQUEST_BURST = Number(__ENV.PERF_RATE_LIMIT_BURST || '130');

export const options = {
  scenarios: buildFixedConcurrencyScenario({
    exec: 'runRateLimitCheck',
    vus: 1,
    iterations: 1,
    maxDuration: '1m',
  }),
  thresholds: buildThresholds({
    orderflow_rate_limited_total: ['count>=10'],
  }),
};

export function runRateLimitCheck() {
  recordStart();
  const started = Date.now();
  let okCount = 0;
  let throttledCount = 0;
  let otherCount = 0;

  for (let i = 0; i < REQUEST_BURST; i += 1) {
    const res = apiRequest(config, 'GET', '/api/v1/products?limit=5', {
      route: 'GET /api/v1/products',
      expectedStatuses: [200, 429],
      allowRateLimit: true,
    });
    if (res.status === 200) okCount += 1;
    else if (res.status === 429) throttledCount += 1;
    else otherCount += 1;
  }

  check(
    { okCount, throttledCount, otherCount },
    {
      'initial requests succeeded with 200': (s) => s.okCount >= 1,
      'normal limiter enforced 429 responses': (s) => s.throttledCount >= 10,
      'zero unexpected status codes': (s) => s.otherCount === 0,
    },
  );

  recordWorkflowOutcome(
    'rate-limit-policy',
    throttledCount >= 10 && otherCount === 0 ? 'enforced' : 'failed',
    Date.now() - started,
  );
}

export const handleSummary = createSummaryHandler(config, {
  planned: 1,
  scenario: 'rate-limit-policy',
});
