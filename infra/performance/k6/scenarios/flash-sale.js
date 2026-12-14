import { recordStart } from '../lib/metrics.js';
import { validCheckout } from '../lib/purchase.js';
import { check } from 'k6';
import { SharedArray } from 'k6/data';
import exec from 'k6/execution';
import { getConfig } from '../lib/config.js';
import { apiRequest, safeJson } from '../lib/http.js';
import {
  recordCheckoutSuccess,
  recordWorkflowOutcome,
} from '../lib/metrics.js';
import {
  buildSharedIterationsScenario,
  buildThresholds,
} from '../lib/scenarios.js';
import { createSummaryHandler } from '../lib/summary.js';

const config = getConfig();
const preparedData = new SharedArray(
  `flash-sale:${config.preparedManifestPath}`,
  () => [JSON.parse(open(config.preparedManifestPath))],
)[0];

const TOTAL_CUSTOMERS = preparedData.customers.length;

export const options = {
  scenarios: buildSharedIterationsScenario({
    exec: 'runFlashSale',
    vus: Number(__ENV.PERF_VUS || '50'),
    iterations: TOTAL_CUSTOMERS,
    maxDuration: '3m',
  }),
  thresholds: buildThresholds({
    orderflow_checkout_success_total: [
      `count<=${preparedData.expectedStock}`,
      `count==${preparedData.expectedStock}`,
    ],
  }),
};

export function runFlashSale() {
  recordStart();
  const started = Date.now();
  const idx = exec.scenario.iterationInTest;
  const entry = preparedData.customers[idx];

  const res = apiRequest(config, 'POST', '/api/v1/checkouts', {
    route: 'POST /api/v1/checkouts',
    cookie: entry.cookie,
    idempotencyKey: entry.idempotencyKey,
    body: { quoteToken: entry.quoteToken },
    expectedStatuses: [201],
    conflictStatuses: [409],
  });

  const body = safeJson(res);
  const ok = check(res, {
    'flash-sale checkout returned 201 or 409': (r) =>
      (r.status === 201 && validCheckout(body)) || r.status === 409,
    'flash-sale 409 is insufficient stock': (r) =>
      r.status !== 409 ||
      Boolean(body && body.code === 'CHECKOUT_INSUFFICIENT_STOCK'),
  });

  if (ok && res.status === 201) {
    recordCheckoutSuccess('flash-sale', Date.now() - started);
  }

  recordWorkflowOutcome(
    'flash-sale',
    !ok ? 'error' : res.status === 201
      ? 'reserved'
      : res.status === 409
        ? 'stock_conflict'
        : 'error',
    Date.now() - started,
  );
}

export const handleSummary = createSummaryHandler(config, {
  planned: TOTAL_CUSTOMERS,
  scenario: 'flash-sale',
  hasWarmup: false,
});
