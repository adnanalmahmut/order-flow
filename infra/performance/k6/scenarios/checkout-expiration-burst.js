import { recordStart } from '../lib/metrics.js';
import { eligibleQuote, validCheckout } from '../lib/purchase.js';
import { check } from 'k6';
import exec from 'k6/execution';
import { batchSignIn } from '../lib/auth.js';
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
import {
  createIdempotencyKey,
  loadManifest,
  pickProduct,
} from '../lib/selection.js';
import { createSummaryHandler } from '../lib/summary.js';

const config = getConfig();
const manifest = loadManifest(config.manifestPath);
const TOTAL_EXPIRATIONS = Math.min(
  Number(__ENV.PERF_ITERATIONS || '60'),
  manifest.customers.length,
);

export const options = {
  scenarios: buildSharedIterationsScenario({
    exec: 'runExpirationBurst',
    vus: Number(__ENV.PERF_VUS || '12'),
    iterations: TOTAL_EXPIRATIONS,
    maxDuration: '2m',
  }),
  thresholds: buildThresholds({
    orderflow_checkout_success_total: [`count==${TOTAL_EXPIRATIONS}`],
  }),
};

export function setup() {
  const accounts = manifest.customers.slice(0, TOTAL_EXPIRATIONS);
  const sessions = batchSignIn(config, accounts);
  const prepared = [];

  for (let i = 0; i < sessions.length; i += 1) {
    const product = pickProduct(manifest, i);
    const putRes = apiRequest(
      config,
      'PUT',
      `/api/v1/cart/items/${product.id}`,
      {
        route: 'PUT /api/v1/cart/items/:productId',
        trafficClass: 'setup',
        phase: 'setup',
        cookie: sessions[i].cookie,
        body: { quantity: 1 },
        expectedStatuses: [200],
      },
    );
    if (putRes.status !== 200) {
      throw new Error(`Setup cart put failed: HTTP ${putRes.status}`);
    }
    const quoteRes = apiRequest(config, 'POST', '/api/v1/checkout/quote', {
      route: 'POST /api/v1/checkout/quote',
      trafficClass: 'setup',
      phase: 'setup',
      cookie: sessions[i].cookie,
      body: {},
      expectedStatuses: [200],
    });
    const quoteBody = safeJson(quoteRes);
    if (quoteRes.status !== 200 || !eligibleQuote(quoteBody)) {
      throw new Error(`Setup quote failed: HTTP ${quoteRes.status}`);
    }
    prepared.push({
      cookie: sessions[i].cookie,
      quoteToken: quoteBody.quoteToken,
      idempotencyKey: createIdempotencyKey(),
    });
  }

  return { prepared };
}

export function runExpirationBurst(data) {
  recordStart();
  const started = Date.now();
  const idx = exec.scenario.iterationInTest;
  const entry = data.prepared[idx];

  const res = apiRequest(config, 'POST', '/api/v1/checkouts', {
    route: 'POST /api/v1/checkouts',
    cookie: entry.cookie,
    idempotencyKey: entry.idempotencyKey,
    body: { quoteToken: entry.quoteToken },
    expectedStatuses: [201],
  });
  const ok = check(res, {
    'expiration-burst checkout 201': (r) => r.status === 201 && validCheckout(safeJson(r)),
  });

  if (ok && res.status === 201) {
    recordCheckoutSuccess('checkout-expiration-burst', Date.now() - started);
  }
  recordWorkflowOutcome(
    'checkout-expiration-burst',
    ok ? 'created' : 'error',
    Date.now() - started,
  );
}

export const handleSummary = createSummaryHandler(config, {
  planned: TOTAL_EXPIRATIONS,
  scenario: 'checkout-expiration-burst',
  hasWarmup: false,
});
