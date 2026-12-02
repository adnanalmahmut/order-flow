import { check } from 'k6';
import { batchSignIn } from '../lib/auth.js';
import { getConfig } from '../lib/config.js';
import { apiRequest, safeJson } from '../lib/http.js';
import {
  recordCheckoutSuccess,
  recordWorkflowOutcome,
} from '../lib/metrics.js';
import {
  buildFixedConcurrencyScenario,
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

export const options = {
  scenarios: buildFixedConcurrencyScenario({
    exec: 'runIdempotencyReplay',
    vus: 20,
    iterations: 2,
    maxDuration: '2m',
  }),
  thresholds: buildThresholds({
    orderflow_business_conflicts_total: ['count>=10'],
  }),
};

export function setup() {
  const accounts = manifest.customers.slice(0, 15);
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
    if (quoteRes.status !== 200 || !quoteBody?.quoteToken) {
      throw new Error(`Setup quote failed: HTTP ${quoteRes.status}`);
    }
    prepared.push({
      cookie: sessions[i].cookie,
      quoteToken: quoteBody.quoteToken,
      idempotencyKey: createIdempotencyKey(),
    });
  }

  return {
    replayEntries: prepared.slice(0, 5),
    conflictEntries: prepared.slice(5, 15),
  };
}

const seenCheckoutByVu = {};

export function runIdempotencyReplay(data) {
  const started = Date.now();
  const vuIndex = __VU - 1;

  if (vuIndex < 10) {
    // 10 VUs race across 5 shared (customer, idempotencyKey, quoteToken) entries
    const entry = data.replayEntries[vuIndex % data.replayEntries.length];
    const checkoutStart = Date.now();
    const res = apiRequest(config, 'POST', '/api/v1/checkouts', {
      route: 'POST /api/v1/checkouts',
      cookie: entry.cookie,
      idempotencyKey: entry.idempotencyKey,
      body: { quoteToken: entry.quoteToken },
      expectedStatuses: [201],
    });
    const body = safeJson(res);
    const checkoutId = body ? body.id : null;
    if (!seenCheckoutByVu[__VU] && checkoutId) {
      seenCheckoutByVu[__VU] = checkoutId;
    }
    const ok = check(res, {
      'idempotent replay returns 201': (r) => r.status === 201,
      'idempotent replay returns identical checkoutId': () =>
        Boolean(checkoutId && checkoutId === seenCheckoutByVu[__VU]),
    });
    if (res.status === 201 && __ITER === 0 && vuIndex < 5) {
      recordCheckoutSuccess('idempotency-replay', Date.now() - checkoutStart);
    }
    recordWorkflowOutcome(
      'idempotency-replay',
      ok ? 'replayed' : 'error',
      Date.now() - started,
    );
    return;
  }

  // VUs 11..20: iter 0 creates checkout, iter 1 replays same key with mismatched quoteToken -> 409 conflict
  const entry = data.conflictEntries[vuIndex - 10];
  if (__ITER === 0) {
    const checkoutStart = Date.now();
    const res = apiRequest(config, 'POST', '/api/v1/checkouts', {
      route: 'POST /api/v1/checkouts',
      cookie: entry.cookie,
      idempotencyKey: entry.idempotencyKey,
      body: { quoteToken: entry.quoteToken },
      expectedStatuses: [201],
    });
    const ok = check(res, {
      'initial checkout 201': (r) => r.status === 201,
    });
    if (res.status === 201) {
      recordCheckoutSuccess('idempotency-replay', Date.now() - checkoutStart);
    }
    recordWorkflowOutcome(
      'idempotency-replay',
      ok ? 'created' : 'error',
      Date.now() - started,
    );
  } else {
    const mismatchedToken = `qt_v1_${'f'.repeat(64)}`;
    const res = apiRequest(config, 'POST', '/api/v1/checkouts', {
      route: 'POST /api/v1/checkouts',
      cookie: entry.cookie,
      idempotencyKey: entry.idempotencyKey,
      body: { quoteToken: mismatchedToken },
      expectedStatuses: [],
      conflictStatuses: [409],
    });
    const body = safeJson(res);
    const ok = check(res, {
      'idempotency mismatch returns 409': (r) => r.status === 409,
      'conflict code is CHECKOUT_IDEMPOTENCY_CONFLICT': () =>
        Boolean(body && body.code === 'CHECKOUT_IDEMPOTENCY_CONFLICT'),
    });
    recordWorkflowOutcome(
      'idempotency-replay',
      ok ? 'conflict_rejected' : 'error',
      Date.now() - started,
    );
  }
}

export const handleSummary = createSummaryHandler(config, {
  scenario: 'idempotency-replay',
  hasWarmup: false,
});
