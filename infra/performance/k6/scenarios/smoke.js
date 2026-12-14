import { recordStart } from '../lib/metrics.js';
import { check } from 'k6';
import { getCustomerSession, getMerchantSession } from '../lib/auth.js';
import { getConfig } from '../lib/config.js';
import { validCart, validPage, apiRequest } from '../lib/http.js';
import { runPurchase } from '../lib/purchase.js';
import {
  buildFixedConcurrencyScenario,
  buildThresholds,
} from '../lib/scenarios.js';
import {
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
  recordStart();
  const slot = (__VU - 1) * config.iterations + __ITER;
  const customer = pickCustomer(manifest, slot);
  const store = pickStore(manifest, slot);
  const product = pickProduct(manifest, slot);
  const merchant =
    manifest.merchants.find((m) => m.storeId === product.storeId) ||
    pickMerchant(manifest, slot);

  const storesRes = apiRequest(config, 'GET', '/api/v1/stores?limit=10', {
    route: 'GET /api/v1/stores',
    expectedStatuses: [200],
  });
  check(storesRes, {
    'public stores list 200': validPage,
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
    'public categories list 200': validPage,
  });

  const productsRes = apiRequest(config, 'GET', '/api/v1/products?limit=10', {
    route: 'GET /api/v1/products',
    expectedStatuses: [200],
  });
  check(productsRes, {
    'public products list 200': validPage,
  });

  const productRes = apiRequest(config, 'GET', `/api/v1/products/${product.id}`, {
    route: 'GET /api/v1/products/:id',
    expectedStatuses: [200],
  });
  check(productRes, {
    'public product read 200': (r) => r.status === 200,
  });

  const customerSession = getCustomerSession(config, customer);
  const cart = apiRequest(config, 'GET', '/api/v1/cart', { cookie: customerSession.cookie });
  check(cart, { 'cart read 200': validCart });
  if (!runPurchase(config, customerSession, [product], 'smoke', { pay: true })) return;

  const merchantSession = getMerchantSession(config, merchant);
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
    'merchant orders read 200': validPage,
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
    'merchant inventory read 200': validPage,
  });

}

export const handleSummary = createSummaryHandler(config, {
  planned: config.vus * config.iterations,
  scenario: 'smoke',
});
