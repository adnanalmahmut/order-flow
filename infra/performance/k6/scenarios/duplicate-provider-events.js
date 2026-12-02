import { check } from 'k6';
import { SharedArray } from 'k6/data';
import exec from 'k6/execution';
import { getConfig } from '../lib/config.js';
import { apiRequest } from '../lib/http.js';
import { recordWorkflowOutcome } from '../lib/metrics.js';
import {
  buildSharedIterationsScenario,
  buildThresholds,
} from '../lib/scenarios.js';
import { createSummaryHandler } from '../lib/summary.js';

const config = getConfig();
const preparedData = new SharedArray(
  `dup-events:${config.preparedManifestPath}`,
  () => [JSON.parse(open(config.preparedManifestPath))],
)[0];

export const options = {
  scenarios: buildSharedIterationsScenario({
    exec: 'runDuplicateEventsBurst',
    vus: Number(__ENV.PERF_VUS || '10'),
    iterations: Number(__ENV.PERF_ITERATIONS || '60'),
    maxDuration: '2m',
  }),
  thresholds: buildThresholds(),
};

export function runDuplicateEventsBurst() {
  const started = Date.now();
  const idx = exec.scenario.iterationInTest;
  const target = preparedData.payments[idx % preparedData.payments.length];

  const res = apiRequest(
    config,
    'POST',
    `/api/v1/admin/payments/${target.paymentId}/reconcile`,
    {
      route: 'POST /api/v1/admin/payments/:paymentId/reconcile',
      cookie: preparedData.adminCookie,
      body: {},
      expectedStatuses: [202],
      conflictStatuses: [409],
    },
  );

  const ok = check(res, {
    'admin reconcile accepted 202': (r) => r.status === 202 || r.status === 409,
  });

  recordWorkflowOutcome(
    'duplicate-provider-events',
    ok ? 'enqueued' : 'error',
    Date.now() - started,
  );
}

export const handleSummary = createSummaryHandler(config, {
  scenario: 'duplicate-provider-events',
  hasWarmup: false,
});
