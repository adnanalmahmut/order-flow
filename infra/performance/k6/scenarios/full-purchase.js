import { check, sleep } from 'k6';
import {
  batchSignIn,
  notifySetupComplete,
  selectCustomerSlice,
} from '../lib/auth.js';
import { getConfig } from '../lib/config.js';
import { apiRequest, safeJson, simulatorControlRequest } from '../lib/http.js';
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
const effectiveMaxVUs = Math.min(
  manifest.customers.length,
  Math.max(config.maxVUs, config.rate * 15),
);

export const options = {
  scenarios: buildArrivalRateScenarios({
    exec: 'runFullPurchase',
    rate: config.rate,
    timeUnit: config.timeUnit,
    warmupDuration: config.warmupDuration,
    measureDuration: config.measureDuration,
    preAllocatedVUs: Math.min(effectiveMaxVUs, Math.max(config.preAllocatedVUs, config.rate * 6)),
    maxVUs: effectiveMaxVUs,
  }),
  thresholds: buildThresholds(),
};

export function setup() {
  const count = Math.min(effectiveMaxVUs, manifest.customers.length);
  const customerSessions = batchSignIn(
    config,
    selectCustomerSlice(manifest, count),
  );
  notifySetupComplete();
  return { customerSessions };
}

export function runFullPurchase(data) {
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
    recordWorkflowOutcome('full-purchase', 'error', Date.now() - workflowStart);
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
    !check(quoteRes, { 'quote 200': (r) => r.status === 200 }) ||
    !quoteBody ||
    !quoteBody.quoteToken
  ) {
    recordWorkflowOutcome('full-purchase', 'error', Date.now() - workflowStart);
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
  const checkoutId = checkoutBody ? checkoutBody.id : null;

  let confirmed = false;
  let payOk = false;
  let capOk = false;

  if (createRes.status === 201 && checkoutId) {
    recordCheckoutSuccess('full-purchase', checkoutElapsed);

    const payRes = apiRequest(
      config,
      'POST',
      `/api/v1/checkouts/${checkoutId}/payment`,
      {
        route: 'POST /api/v1/checkouts/:checkoutId/payment',
        cookie: customer.cookie,
        body: {},
        expectedStatuses: [200, 202],
      },
    );
    payOk = check(payRes, {
      'payment initiated': (r) => r.status === 200 || r.status === 202,
    });

    if (payRes.status === 200) {
      const capRes = simulatorControlRequest(
        config,
        'POST',
        '/control/intents/capture-by-correlation',
        { checkoutId },
      );
      capOk = check(capRes, {
        'simulator capture 200': (r) => r.status === 200,
      });

      if (capOk) {
        const maxPollAttempts = Math.max(
          5,
          Number(__ENV.PERF_CONFIRM_POLL_ATTEMPTS || 40),
        );
        for (let attempt = 0; attempt < maxPollAttempts; attempt += 1) {
          const readRes = apiRequest(
            config,
            'GET',
            `/api/v1/checkouts/${checkoutId}`,
            {
              route: 'GET /api/v1/checkouts/:checkoutId',
              cookie: customer.cookie,
              expectedStatuses: [200],
            },
          );
          const body = safeJson(readRes);
          if (body && body.status === 'confirmed') {
            confirmed = true;
            break;
          }
          sleep(0.5);
        }
      }
    }
  }

  const ok =
    check(putRes, { 'cart put 200': (r) => r.status === 200 }) &&
    check(quoteRes, { 'quote 200': (r) => r.status === 200 }) &&
    check(createRes, { 'checkout 201': (r) => r.status === 201 }) &&
    payOk &&
    capOk &&
    check(confirmed, {
      'full purchase confirmed': (v) => v === true,
    });

  recordWorkflowOutcome(
    'full-purchase',
    ok ? 'confirmed' : 'error',
    Date.now() - workflowStart,
  );
}

export const handleSummary = createSummaryHandler(config, {
  scenario: 'full-purchase',
  hasWarmup: true,
});
