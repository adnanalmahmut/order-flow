import { recordStart } from '../lib/metrics.js';
import { eligibleQuote } from '../lib/purchase.js';
import { check } from 'k6';
import { batchSignIn } from '../lib/auth.js';
import { getConfig } from '../lib/config.js';
import { validCart, apiRequest, safeJson } from '../lib/http.js';
import { recordWorkflowOutcome } from '../lib/metrics.js';
import {
  buildArrivalRateScenarios,
  buildThresholds,
} from '../lib/scenarios.js';
import { createVuPrng, loadManifest, pickProduct } from '../lib/selection.js';
import { createSummaryHandler } from '../lib/summary.js';

const config = getConfig();
const manifest = loadManifest(config.manifestPath);

export const options = {
  scenarios: buildArrivalRateScenarios({
    exec: 'runCartAndQuote',
    rate: config.rate,
    timeUnit: config.timeUnit,
    warmupDuration: config.warmupDuration,
    measureDuration: config.measureDuration,
    preAllocatedVUs: config.preAllocatedVUs,
    maxVUs: config.maxVUs,
  }),
  thresholds: buildThresholds(),
};

export function setup() {
  const count = Math.min(config.maxVUs, manifest.customers.length);
  const customerSessions = batchSignIn(
    config,
    manifest.customers.slice(0, count),
  );
  return { customerSessions };
}

export function runCartAndQuote(data) {
  recordStart();
  const started = Date.now();
  const prng = createVuPrng(config.seed);
  const customer = data.customerSessions[(__VU - 1) % data.customerSessions.length];
  const product = pickProduct(manifest, prng.nextUint32());

  const putRes = apiRequest(
    config,
    'PUT',
    `/api/v1/cart/items/${product.id}`,
    {
      route: 'PUT /api/v1/cart/items/:productId',
      cookie: customer.cookie,
      body: { quantity: 1 + (prng.nextUint32() % 3) },
      expectedStatuses: [200],
    },
  );
  const readRes = apiRequest(config, 'GET', '/api/v1/cart', {
    route: 'GET /api/v1/cart',
    cookie: customer.cookie,
    expectedStatuses: [200],
  });
  const quoteRes = apiRequest(config, 'POST', '/api/v1/checkout/quote', {
    route: 'POST /api/v1/checkout/quote',
    cookie: customer.cookie,
    body: {},
    expectedStatuses: [200],
  });
  const quoteBody = safeJson(quoteRes);
  const clearRes = apiRequest(config, 'DELETE', '/api/v1/cart/items', {
    route: 'DELETE /api/v1/cart/items',
    cookie: customer.cookie,
    body: {},
    expectedStatuses: [200],
  });

  const ok =
    check(putRes, { 'cart put 200': validCart }) &&
    check(readRes, { 'cart get 200': validCart }) &&
    check(quoteRes, {
      'quote 200': (r) => r.status === 200,
      'quote eligible': () => eligibleQuote(quoteBody),
    }) &&
    check(clearRes, { 'cart clear 200': validCart });

  recordWorkflowOutcome(
    'cart-and-quote',
    ok ? 'ok' : 'error',
    Date.now() - started,
  );
}

export const handleSummary = createSummaryHandler(config, {
  scenario: 'cart-and-quote',
  hasWarmup: true,
});
