import { check } from 'k6';
import { batchSignIn } from '../lib/auth.js';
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
  pickMultiStoreProducts,
  pickProduct,
  pickSearchTerm,
  pickStore,
} from '../lib/selection.js';
import { createSummaryHandler } from '../lib/summary.js';

const config = getConfig();
const manifest = loadManifest(config.manifestPath);

export const options = {
  setupTimeout: '3m',
  scenarios: buildArrivalRateScenarios({
    exec: 'runMixedCommerce',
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
    4,
  );
  const merchantSessions = batchSignIn(
    config,
    manifest.merchants.slice(0, merchantCount),
    4,
  );
  return { customerSessions, merchantSessions };
}

export function runMixedCommerce(data) {
  const started = Date.now();
  const prng = createVuPrng(config.seed);
  const roll = prng.nextUint32() % 100;
  const slot = prng.nextUint32();
  const customer = data.customerSessions[(__VU - 1) % data.customerSessions.length];
  const merchant = data.merchantSessions[(__VU - 1) % data.merchantSessions.length];

  if (roll < 55) {
    // 55%: Public browse & search
    if (roll < 20) {
      const res = apiRequest(config, 'GET', '/api/v1/products?limit=20', {
        route: 'GET /api/v1/products',
        expectedStatuses: [200],
      });
      const ok = check(res, { 'mixed public products 200': (r) => r.status === 200 });
      recordWorkflowOutcome('mixed-commerce', ok ? 'browse' : 'error', Date.now() - started);
    } else if (roll < 40) {
      const product = pickProduct(manifest, slot);
      const res = apiRequest(config, 'GET', `/api/v1/products/${product.id}`, {
        route: 'GET /api/v1/products/:id',
        expectedStatuses: [200],
      });
      const ok = check(res, { 'mixed product detail 200': (r) => r.status === 200 });
      recordWorkflowOutcome('mixed-commerce', ok ? 'browse' : 'error', Date.now() - started);
    } else {
      const term = pickSearchTerm(manifest, slot);
      const store = pickStore(manifest, slot);
      const res = apiRequest(
        config,
        'GET',
        `/api/v1/stores/${store.slug}/products?search=${encodeURIComponent(term)}&limit=10`,
        {
          route: 'GET /api/v1/stores/:slug/products',
          expectedStatuses: [200],
        },
      );
      const ok = check(res, { 'mixed store search 200': (r) => r.status === 200 });
      recordWorkflowOutcome('mixed-commerce', ok ? 'search' : 'error', Date.now() - started);
    }
    return;
  }

  if (roll < 75) {
    // 20%: Authenticated customer / merchant reads
    if (roll < 65) {
      const cartRes = apiRequest(config, 'GET', '/api/v1/cart', {
        route: 'GET /api/v1/cart',
        cookie: customer.cookie,
        expectedStatuses: [200],
      });
      const ordersRes = apiRequest(config, 'GET', '/api/v1/checkouts?limit=10', {
        route: 'GET /api/v1/checkouts',
        cookie: customer.cookie,
        expectedStatuses: [200],
      });
      const ok =
        check(cartRes, { 'mixed customer cart 200': (r) => r.status === 200 }) &&
        check(ordersRes, { 'mixed customer checkouts 200': (r) => r.status === 200 });
      recordWorkflowOutcome('mixed-commerce', ok ? 'auth_read' : 'error', Date.now() - started);
    } else {
      const ordRes = apiRequest(
        config,
        'GET',
        `/api/v1/organizations/${merchant.organizationId}/orders?limit=10`,
        {
          route: 'GET /api/v1/organizations/:organizationId/orders',
          cookie: merchant.cookie,
          expectedStatuses: [200],
        },
      );
      const invRes = apiRequest(
        config,
        'GET',
        `/api/v1/organizations/${merchant.organizationId}/inventory?limit=10`,
        {
          route: 'GET /api/v1/organizations/:organizationId/inventory',
          cookie: merchant.cookie,
          expectedStatuses: [200],
        },
      );
      const ok =
        check(ordRes, { 'mixed merchant orders 200': (r) => r.status === 200 }) &&
        check(invRes, { 'mixed merchant inventory 200': (r) => r.status === 200 });
      recordWorkflowOutcome('mixed-commerce', ok ? 'auth_read' : 'error', Date.now() - started);
    }
    return;
  }

  if (roll < 90) {
    // 15%: Cart update & quote
    const product = pickProduct(manifest, slot);
    const putRes = apiRequest(config, 'PUT', `/api/v1/cart/items/${product.id}`, {
      route: 'PUT /api/v1/cart/items/:productId',
      cookie: customer.cookie,
      body: { quantity: 1 },
      expectedStatuses: [200],
    });
    const quoteRes = apiRequest(config, 'POST', '/api/v1/checkout/quote', {
      route: 'POST /api/v1/checkout/quote',
      cookie: customer.cookie,
      body: {},
      expectedStatuses: [200],
    });
    const clearRes = apiRequest(config, 'DELETE', '/api/v1/cart/items', {
      route: 'DELETE /api/v1/cart/items',
      cookie: customer.cookie,
      body: {},
      expectedStatuses: [200],
    });
    const ok =
      check(putRes, { 'mixed cart put 200': (r) => r.status === 200 }) &&
      check(quoteRes, { 'mixed quote 200': (r) => r.status === 200 }) &&
      check(clearRes, { 'mixed cart clear 200': (r) => r.status === 200 });
    recordWorkflowOutcome('mixed-commerce', ok ? 'cart_quote' : 'error', Date.now() - started);
    return;
  }

  // 10%: Checkout (7% checkout-only single/multi-store, 3% checkout + payment + capture)
  const isMultiStore = roll >= 93 && roll < 97;
  const products = isMultiStore
    ? pickMultiStoreProducts(manifest, slot, 2)
    : [pickProduct(manifest, slot)];

  let putsOk = true;
  for (let i = 0; i < products.length; i += 1) {
    const putRes = apiRequest(config, 'PUT', `/api/v1/cart/items/${products[i].id}`, {
      route: 'PUT /api/v1/cart/items/:productId',
      cookie: customer.cookie,
      body: { quantity: 1 },
      expectedStatuses: [200],
    });
    putsOk = putsOk && check(putRes, { 'mixed checkout cart put 200': (r) => r.status === 200 });
  }

  const quoteRes = apiRequest(config, 'POST', '/api/v1/checkout/quote', {
    route: 'POST /api/v1/checkout/quote',
    cookie: customer.cookie,
    body: {},
    expectedStatuses: [200],
  });
  const quoteBody = safeJson(quoteRes);

  const checkoutStart = Date.now();
  const createRes = apiRequest(config, 'POST', '/api/v1/checkouts', {
    route: 'POST /api/v1/checkouts',
    cookie: customer.cookie,
    idempotencyKey: createIdempotencyKey(),
    body: { quoteToken: quoteBody ? quoteBody.quoteToken : '' },
    expectedStatuses: [201],
    conflictStatuses: [409],
  });
  const checkoutElapsed = Date.now() - checkoutStart;
  const checkoutBody = safeJson(createRes);

  let ok =
    putsOk &&
    check(quoteRes, { 'mixed checkout quote 200': (r) => r.status === 200 }) &&
    check(createRes, { 'mixed checkout 201': (r) => r.status === 201 });

  if (createRes.status === 201 && checkoutBody && checkoutBody.id) {
    recordCheckoutSuccess('mixed-commerce', checkoutElapsed);
    if (roll >= 97) {
      const payRes = apiRequest(
        config,
        'POST',
        `/api/v1/checkouts/${checkoutBody.id}/payment`,
        {
          route: 'POST /api/v1/checkouts/:checkoutId/payment',
          cookie: customer.cookie,
          body: {},
          expectedStatuses: [200, 202],
        },
      );
      ok = ok && check(payRes, { 'mixed payment initiated': (r) => r.status === 200 || r.status === 202 });
      if (payRes.status === 200 || payRes.status === 202) {
        const capRes = simulatorControlRequest(
          config,
          'POST',
          '/control/intents/capture-by-correlation',
          { checkoutId: checkoutBody.id },
        );
        ok = ok && check(capRes, { 'mixed simulator capture 200': (r) => r.status === 200 });
      }
    }
  }

  recordWorkflowOutcome('mixed-commerce', ok ? 'checkout' : 'error', Date.now() - started);
}

export const handleSummary = createSummaryHandler(config, {
  scenario: 'mixed-commerce',
  hasWarmup: true,
});
