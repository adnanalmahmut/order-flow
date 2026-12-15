import { check } from 'k6';
import exec from 'k6/execution';
import { eligibleQuote, runPurchase } from './purchase.js';
import {
  batchSignIn,
  notifySetupComplete,
  selectCustomerSlice,
} from './auth.js';
import { validCart, validPage, apiRequest, safeJson } from './http.js';
import {
  recordWorkflowOutcome,
} from './metrics.js';
import {
  createVuPrng,
  pickMultiStoreProducts,
  pickProduct,
  pickSearchTerm,
  pickStore,
} from './selection.js';

export function setupMixedCommerceSessions(config, manifest) {
  const customerCount = Math.min(config.maxVUs, manifest.customers.length);
  const merchantCount = Math.min(20, manifest.merchants.length);
  const customerSessions = batchSignIn(
    config,
    selectCustomerSlice(manifest, customerCount),
    4,
  );
  const merchantSessions = batchSignIn(
    config,
    manifest.merchants.slice(0, merchantCount),
    4,
  );
  notifySetupComplete();
  return { customerSessions, merchantSessions };
}

export function executeMixedCommerceIteration(
  config,
  manifest,
  data,
  workflowLabel = 'mixed-commerce',
) {
  const started = Date.now();
  const iterIndex = exec?.scenario?.iterationInTest;
  const prng =
    iterIndex !== undefined
      ? createVuPrng(config.seed, 1, iterIndex)
      : createVuPrng(config.seed);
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
      const ok = check(res, { 'mixed public products 200': validPage });
      const durationMs = Date.now() - started;
      recordWorkflowOutcome(workflowLabel, ok ? 'browse' : 'error', durationMs);
      return { ok, durationMs };
    } else if (roll < 40) {
      const product = pickProduct(manifest, slot);
      const res = apiRequest(config, 'GET', `/api/v1/products/${product.id}`, {
        route: 'GET /api/v1/products/:id',
        expectedStatuses: [200],
      });
      const ok = check(res, { 'mixed product detail 200': (r) => r.status === 200 });
      const durationMs = Date.now() - started;
      recordWorkflowOutcome(workflowLabel, ok ? 'browse' : 'error', durationMs);
      return { ok, durationMs };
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
      const ok = check(res, { 'mixed store search 200': validPage });
      const durationMs = Date.now() - started;
      recordWorkflowOutcome(workflowLabel, ok ? 'search' : 'error', durationMs);
      return { ok, durationMs };
    }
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
        check(cartRes, { 'mixed customer cart 200': validCart }) &&
        check(ordersRes, { 'mixed customer checkouts 200': validPage });
      const durationMs = Date.now() - started;
      recordWorkflowOutcome(workflowLabel, ok ? 'auth_read' : 'error', durationMs);
      return { ok, durationMs };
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
        check(ordRes, { 'mixed merchant orders 200': validPage }) &&
        check(invRes, { 'mixed merchant inventory 200': validPage });
      const durationMs = Date.now() - started;
      recordWorkflowOutcome(workflowLabel, ok ? 'auth_read' : 'error', durationMs);
      return { ok, durationMs };
    }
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
    if (!check(putRes, { 'mixed cart put 200': validCart })) {
      const durationMs = Date.now() - started;
      recordWorkflowOutcome(workflowLabel, 'error', durationMs);
      return { ok: false, durationMs };
    }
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
      check(quoteRes, { 'mixed quote eligible': (r) => r.status === 200 && eligibleQuote(safeJson(r)) }) &&
      check(clearRes, { 'mixed cart clear 200': validCart });
    const durationMs = Date.now() - started;
    recordWorkflowOutcome(workflowLabel, ok ? 'cart_quote' : 'error', durationMs);
    return { ok, durationMs };
  }

  // 10%: Checkout (7% checkout-only single/multi-store, 3% checkout + payment + capture)
  const isMultiStore = roll >= 93 && roll < 97;
  const products = isMultiStore
    ? pickMultiStoreProducts(manifest, slot, 2)
    : [pickProduct(manifest, slot)];

  const ok = runPurchase(config, customer, products, workflowLabel, {
    pay: roll >= 97,
    stores: isMultiStore ? 2 : 1,
  });
  return { ok, durationMs: Date.now() - started };
}
