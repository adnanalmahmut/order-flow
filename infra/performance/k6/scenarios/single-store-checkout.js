import { check } from 'k6';
import {
  batchSignIn,
  notifySetupComplete,
  selectCustomerSlice,
} from '../lib/auth.js';
import { getConfig } from '../lib/config.js';
import { apiRequest, safeJson } from '../lib/http.js';
import {
  recordCheckoutSuccess,
  recordWorkflowOutcome,
} from '../lib/metrics.js';
import {
  buildArrivalRateScenarios,
  buildThresholds,
} from '../lib/scenarios.js';
import {
  createIdempotencyKey,
  createVuPrng,
  loadManifest,
  pickProduct,
} from '../lib/selection.js';
import { createSummaryHandler } from '../lib/summary.js';

const config = getConfig();
const manifest = loadManifest(config.manifestPath);

export const options = {
  scenarios: buildArrivalRateScenarios({
    exec: 'runSingleStoreCheckout',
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
    selectCustomerSlice(manifest, count),
  );
  notifySetupComplete();
  return { customerSessions };
}

export function runSingleStoreCheckout(data) {
  const workflowStart = Date.now();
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
      body: { quantity: 1 },
      expectedStatuses: [200],
    },
  );
  if (!check(putRes, { 'cart put 200': (r) => r.status === 200 })) {
    recordWorkflowOutcome('single-store-checkout', 'error', Date.now() - workflowStart);
    return;
  }

  const quoteRes = apiRequest(config, 'POST', '/api/v1/checkout/quote', {
    route: 'POST /api/v1/checkout/quote',
    cookie: customer.cookie,
    body: {},
    expectedStatuses: [200],
  });
  const quoteBody = safeJson(quoteRes);
  if (
    !check(quoteRes, {
      'quote 200': (r) => r.status === 200,
      'quote token present': () => Boolean(quoteBody && quoteBody.quoteToken),
    })
  ) {
    recordWorkflowOutcome('single-store-checkout', 'error', Date.now() - workflowStart);
    return;
  }

  const checkoutStart = Date.now();
  const createRes = apiRequest(config, 'POST', '/api/v1/checkouts', {
    route: 'POST /api/v1/checkouts',
    cookie: customer.cookie,
    idempotencyKey: createIdempotencyKey(),
    body: { quoteToken: quoteBody.quoteToken },
    expectedStatuses: [201],
    conflictStatuses: [409],
  });
  const checkoutElapsed = Date.now() - checkoutStart;
  const checkoutBody = safeJson(createRes);

  let ok =
    check(putRes, { 'cart put 200': (r) => r.status === 200 }) &&
    check(quoteRes, {
      'quote 200': (r) => r.status === 200,
      'quote token present': () => Boolean(quoteBody && quoteBody.quoteToken),
    }) &&
    check(createRes, {
      'checkout created 201': (r) => r.status === 201,
    });

  if (createRes.status === 201 && checkoutBody && checkoutBody.id) {
    recordCheckoutSuccess('single-store-checkout', checkoutElapsed);
    const readRes = apiRequest(
      config,
      'GET',
      `/api/v1/checkouts/${checkoutBody.id}`,
      {
        route: 'GET /api/v1/checkouts/:checkoutId',
        cookie: customer.cookie,
        expectedStatuses: [200],
      },
    );
    ok = ok && check(readRes, { 'checkout read 200': (r) => r.status === 200 });
  }

  recordWorkflowOutcome(
    'single-store-checkout',
    createRes.status === 201 && ok ? 'created' : 'error',
    Date.now() - workflowStart,
  );
}

export const handleSummary = createSummaryHandler(config, {
  scenario: 'single-store-checkout',
  hasWarmup: true,
});
