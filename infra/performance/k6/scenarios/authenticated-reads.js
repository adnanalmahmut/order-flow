import { recordStart } from '../lib/metrics.js';
import { check } from 'k6';
import { batchSignIn } from '../lib/auth.js';
import { getConfig } from '../lib/config.js';
import { validCart, validPage, apiRequest, safeJson } from '../lib/http.js';
import { recordWorkflowOutcome } from '../lib/metrics.js';
import {
  buildArrivalRateScenarios,
  buildThresholds,
} from '../lib/scenarios.js';
import { createVuPrng, loadManifest } from '../lib/selection.js';
import { createSummaryHandler } from '../lib/summary.js';

const config = getConfig();
const manifest = loadManifest(config.manifestPath);

export const options = {
  scenarios: buildArrivalRateScenarios({
    exec: 'runAuthenticatedReads',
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
  const customerCount = Math.min(config.maxVUs, manifest.customers.length);
  const merchantCount = Math.min(20, manifest.merchants.length);
  const customerSessions = batchSignIn(
    config,
    manifest.customers.slice(0, customerCount),
  );
  const merchantSessions = batchSignIn(
    config,
    manifest.merchants.slice(0, merchantCount),
  );
  return { customerSessions, merchantSessions };
}

export function runAuthenticatedReads(data) {
  recordStart();
  const started = Date.now();
  const prng = createVuPrng(config.seed);
  const slot = prng.nextUint32();
  const customer = data.customerSessions[(__VU - 1) % data.customerSessions.length];
  const merchant = data.merchantSessions[(__VU - 1) % data.merchantSessions.length];

  let ok = false;
  if (slot % 2 === 0) {
    // Customer read flow: cart + checkout history + optional detail
    const cartRes = apiRequest(config, 'GET', '/api/v1/cart', {
      route: 'GET /api/v1/cart',
      cookie: customer.cookie,
      expectedStatuses: [200],
    });
    const listRes = apiRequest(config, 'GET', '/api/v1/checkouts?limit=10', {
      route: 'GET /api/v1/checkouts',
      cookie: customer.cookie,
      expectedStatuses: [200],
    });
    const listBody = safeJson(listRes);
    ok = check(cartRes, { 'customer cart 200': validCart }) &&
      check(listRes, { 'customer checkouts 200': validPage });

    if (listBody && Array.isArray(listBody.items) && listBody.items.length > 0) {
      const detailRes = apiRequest(
        config,
        'GET',
        `/api/v1/checkouts/${listBody.items[0].id}`,
        {
          route: 'GET /api/v1/checkouts/:checkoutId',
          cookie: customer.cookie,
          expectedStatuses: [200],
        },
      );
      ok = ok && check(detailRes, { 'checkout detail 200': (r) => r.status === 200 });
    }
  } else {
    // Merchant read flow: store, products, inventory, orders
    const orgId = merchant.organizationId;
    const storeRes = apiRequest(
      config,
      'GET',
      `/api/v1/organizations/${orgId}/store`,
      {
        route: 'GET /api/v1/organizations/:organizationId/store',
        cookie: merchant.cookie,
        expectedStatuses: [200],
      },
    );
    const invRes = apiRequest(
      config,
      'GET',
      `/api/v1/organizations/${orgId}/inventory?limit=20`,
      {
        route: 'GET /api/v1/organizations/:organizationId/inventory',
        cookie: merchant.cookie,
        expectedStatuses: [200],
      },
    );
    const ordRes = apiRequest(
      config,
      'GET',
      `/api/v1/organizations/${orgId}/orders?limit=20`,
      {
        route: 'GET /api/v1/organizations/:organizationId/orders',
        cookie: merchant.cookie,
        expectedStatuses: [200],
      },
    );
    ok =
      check(storeRes, { 'merchant store 200': (r) => r.status === 200 }) &&
      check(invRes, { 'merchant inventory 200': validPage }) &&
      check(ordRes, { 'merchant orders 200': validPage });
  }

  recordWorkflowOutcome(
    'authenticated-reads',
    ok ? 'ok' : 'error',
    Date.now() - started,
  );
}

export const handleSummary = createSummaryHandler(config, {
  scenario: 'authenticated-reads',
  hasWarmup: true,
});
