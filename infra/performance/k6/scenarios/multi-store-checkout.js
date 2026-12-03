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
  pickMultiStoreProducts,
} from '../lib/selection.js';
import { createSummaryHandler } from '../lib/summary.js';

const config = getConfig();
const manifest = loadManifest(config.manifestPath);

export const options = {
  scenarios: buildArrivalRateScenarios({
    exec: 'runMultiStoreCheckout',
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

export function runMultiStoreCheckout(data) {
  const workflowStart = Date.now();
  const prng = createVuPrng(config.seed);
  const customer = data.customerSessions[(__VU - 1) % data.customerSessions.length];
  const products = pickMultiStoreProducts(manifest, prng.nextUint32(), 2);

  let putsOk = true;
  for (let i = 0; i < products.length; i += 1) {
    const putRes = apiRequest(
      config,
      'PUT',
      `/api/v1/cart/items/${products[i].id}`,
      {
        route: 'PUT /api/v1/cart/items/:productId',
        cookie: customer.cookie,
        body: { quantity: 1 },
        expectedStatuses: [200],
      },
    );
    putsOk = putsOk && check(putRes, { 'cart put 200': (r) => r.status === 200 });
  }
  if (!putsOk) {
    recordWorkflowOutcome('multi-store-checkout', 'error', Date.now() - workflowStart);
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
      'multi-store quote 200': (r) => r.status === 200,
      'multi-store quote groups >= 2': () =>
        Boolean(quoteBody && quoteBody.stores && quoteBody.stores.length >= 2),
    }) ||
    !quoteBody ||
    !quoteBody.quoteToken
  ) {
    recordWorkflowOutcome('multi-store-checkout', 'error', Date.now() - workflowStart);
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

  const ok =
    putsOk &&
    check(quoteRes, {
      'multi-store quote 200': (r) => r.status === 200,
      'multi-store quote groups >= 2': () =>
        Boolean(quoteBody && quoteBody.stores && quoteBody.stores.length >= 2),
    }) &&
    check(createRes, {
      'multi-store checkout 201': (r) => r.status === 201,
      'storeOrders == 2': () =>
        Boolean(
          checkoutBody &&
            checkoutBody.storeOrders &&
            checkoutBody.storeOrders.length === 2,
        ),
    });

  if (createRes.status === 201 && ok) {
    recordCheckoutSuccess('multi-store-checkout', checkoutElapsed);
  }

  recordWorkflowOutcome(
    'multi-store-checkout',
    createRes.status === 201 && ok ? 'created' : 'error',
    Date.now() - workflowStart,
  );
}

export const handleSummary = createSummaryHandler(config, {
  scenario: 'multi-store-checkout',
  hasWarmup: true,
});
