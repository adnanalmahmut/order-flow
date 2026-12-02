import { check, sleep } from 'k6';
import { getCustomerSession, getMerchantSession } from '../lib/auth.js';
import { getConfig } from '../lib/config.js';
import { apiRequest, safeJson, simulatorControlRequest } from '../lib/http.js';
import {
  checkoutDurationMs,
  checkoutSuccessTotal,
  recordWorkflowOutcome,
} from '../lib/metrics.js';
import {
  buildFixedConcurrencyScenario,
  buildThresholds,
} from '../lib/scenarios.js';
import {
  createIdempotencyKey,
  loadManifest,
  pickCustomer,
  pickMerchant,
  pickProduct,
  pickStore,
} from '../lib/selection.js';
import { createSummaryHandler } from '../lib/summary.js';

const config = getConfig();
const manifest = loadManifest(config.manifestPath);

export const options = {
  scenarios: buildFixedConcurrencyScenario({
    exec: 'runSmoke',
    vus: config.vus,
    iterations: config.iterations,
    maxDuration: '3m',
  }),
  thresholds: buildThresholds({
    orderflow_checkout_success_total: [
      `count>=${config.vus * config.iterations}`,
    ],
  }),
};

export function runSmoke() {
  const workflowStart = Date.now();
  const slot = (__VU - 1) * config.iterations + __ITER;
  const customer = pickCustomer(manifest, slot);
  const store = pickStore(manifest, slot);
  const product = pickProduct(manifest, slot);
  const merchant =
    manifest.merchants.find((m) => m.storeId === product.storeId) ||
    pickMerchant(manifest, slot);

  // 1. Public browsing checks
  const storesRes = apiRequest(config, 'GET', '/api/v1/stores?limit=10', {
    route: 'GET /api/v1/stores',
    expectedStatuses: [200],
  });
  check(storesRes, {
    'public stores list 200': (r) => r.status === 200,
  });

  const storeRes = apiRequest(config, 'GET', `/api/v1/stores/${store.slug}`, {
    route: 'GET /api/v1/stores/:slug',
    expectedStatuses: [200],
  });
  check(storeRes, {
    'public store read 200': (r) => r.status === 200,
  });

  const categoriesRes = apiRequest(
    config,
    'GET',
    '/api/v1/categories?limit=10',
    {
      route: 'GET /api/v1/categories',
      expectedStatuses: [200],
    },
  );
  check(categoriesRes, {
    'public categories list 200': (r) => r.status === 200,
  });

  const productsRes = apiRequest(config, 'GET', '/api/v1/products?limit=10', {
    route: 'GET /api/v1/products',
    expectedStatuses: [200],
  });
  check(productsRes, {
    'public products list 200': (r) => r.status === 200,
  });

  const productRes = apiRequest(config, 'GET', `/api/v1/products/${product.id}`, {
    route: 'GET /api/v1/products/:id',
    expectedStatuses: [200],
  });
  check(productRes, {
    'public product read 200': (r) => r.status === 200,
  });

  // 2. Customer cart, quote, checkout, payment initiation, capture & confirmation
  const customerSession = getCustomerSession(config, customer, {
    trafficClass: 'app',
  });

  const putCartRes = apiRequest(
    config,
    'PUT',
    `/api/v1/cart/items/${product.id}`,
    {
      route: 'PUT /api/v1/cart/items/:productId',
      cookie: customerSession.cookie,
      body: { quantity: 1 },
      expectedStatuses: [200],
    },
  );
  check(putCartRes, {
    'cart put 200': (r) => r.status === 200,
  });

  const getCartRes = apiRequest(config, 'GET', '/api/v1/cart', {
    route: 'GET /api/v1/cart',
    cookie: customerSession.cookie,
    expectedStatuses: [200],
  });
  check(getCartRes, {
    'cart read 200': (r) => r.status === 200,
  });

  const quoteRes = apiRequest(config, 'POST', '/api/v1/checkout/quote', {
    route: 'POST /api/v1/checkout/quote',
    cookie: customerSession.cookie,
    body: {},
    expectedStatuses: [200],
  });
  const quoteBody = safeJson(quoteRes);
  check(quoteRes, {
    'checkout quote 200': (r) => r.status === 200,
    'quote token present': () => Boolean(quoteBody && quoteBody.quoteToken),
  });

  const checkoutStart = Date.now();
  const createCheckoutRes = apiRequest(config, 'POST', '/api/v1/checkouts', {
    route: 'POST /api/v1/checkouts',
    cookie: customerSession.cookie,
    idempotencyKey: createIdempotencyKey(),
    body: { quoteToken: quoteBody ? quoteBody.quoteToken : '' },
    expectedStatuses: [201],
  });
  const checkoutBody = safeJson(createCheckoutRes);
  const checkoutId = checkoutBody ? checkoutBody.id : null;
  check(createCheckoutRes, {
    'checkout created 201': (r) => r.status === 201,
    'checkout id present': () => Boolean(checkoutId),
  });

  const payRes = apiRequest(
    config,
    'POST',
    `/api/v1/checkouts/${checkoutId}/payment`,
    {
      route: 'POST /api/v1/checkouts/:checkoutId/payment',
      cookie: customerSession.cookie,
      body: {},
      expectedStatuses: [200, 202],
    },
  );
  const payBody = safeJson(payRes);
  check(payRes, {
    'payment initiated': (r) => r.status === 200 || r.status === 202,
    'payment id present': () => Boolean(payBody && payBody.payment && payBody.payment.id),
  });

  // Trigger deterministic capture in the isolated payment simulator
  const captureRes = simulatorControlRequest(
    config,
    'POST',
    '/control/intents/capture-by-correlation',
    { checkoutId },
  );
  check(captureRes, {
    'simulator capture 200': (r) => r.status === 200,
  });

  // Poll until background worker reconciles payment and confirms checkout
  let confirmed = false;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const readRes = apiRequest(
      config,
      'GET',
      `/api/v1/checkouts/${checkoutId}`,
      {
        route: 'GET /api/v1/checkouts/:checkoutId',
        cookie: customerSession.cookie,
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
  check(confirmed, {
    'checkout confirmed after worker reconciliation': (ok) => ok === true,
  });

  if (confirmed) {
    checkoutSuccessTotal.add(1, { workflow: 'smoke' });
    checkoutDurationMs.add(Date.now() - checkoutStart, { workflow: 'smoke' });
  }

  // 3. Merchant authenticated reads
  const merchantSession = getMerchantSession(config, merchant, {
    trafficClass: 'app',
  });
  const merchantOrdersRes = apiRequest(
    config,
    'GET',
    `/api/v1/organizations/${merchant.organizationId}/orders?limit=10`,
    {
      route: 'GET /api/v1/organizations/:organizationId/orders',
      cookie: merchantSession.cookie,
      expectedStatuses: [200],
    },
  );
  check(merchantOrdersRes, {
    'merchant orders read 200': (r) => r.status === 200,
  });

  const merchantInvRes = apiRequest(
    config,
    'GET',
    `/api/v1/organizations/${merchant.organizationId}/inventory?limit=10`,
    {
      route: 'GET /api/v1/organizations/:organizationId/inventory',
      cookie: merchantSession.cookie,
      expectedStatuses: [200],
    },
  );
  check(merchantInvRes, {
    'merchant inventory read 200': (r) => r.status === 200,
  });

  recordWorkflowOutcome(
    'smoke',
    confirmed ? 'confirmed' : 'unconfirmed',
    Date.now() - workflowStart,
  );
}

export const handleSummary = createSummaryHandler(config, {
  scenario: 'smoke',
});
