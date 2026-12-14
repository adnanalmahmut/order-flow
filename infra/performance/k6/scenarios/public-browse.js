import { recordStart } from '../lib/metrics.js';
import { check } from 'k6';
import { getConfig } from '../lib/config.js';
import { validPage, apiRequest, safeJson } from '../lib/http.js';
import { recordWorkflowOutcome } from '../lib/metrics.js';
import {
  buildArrivalRateScenarios,
  buildThresholds,
} from '../lib/scenarios.js';
import {
  createVuPrng,
  loadManifest,
  pickProduct,
  pickStore,
} from '../lib/selection.js';
import { createSummaryHandler } from '../lib/summary.js';

const config = getConfig();
const manifest = loadManifest(config.manifestPath);

export const options = {
  scenarios: buildArrivalRateScenarios({
    exec: 'runPublicBrowse',
    rate: config.rate,
    timeUnit: config.timeUnit,
    warmupDuration: config.warmupDuration,
    measureDuration: config.measureDuration,
    preAllocatedVUs: config.preAllocatedVUs,
    maxVUs: config.maxVUs,
  }),
  thresholds: buildThresholds(),
};

export function runPublicBrowse() {
  recordStart();
  const started = Date.now();
  const prng = createVuPrng(config.seed);
  const roll = prng.nextUint32() % 100;
  const slot = prng.nextUint32();

  let ok = false;
  if (roll < 20) {
    const res = apiRequest(config, 'GET', '/api/v1/stores?limit=20', {
      route: 'GET /api/v1/stores',
      expectedStatuses: [200],
    });
    ok = check(res, { 'stores list 200': validPage });
  } else if (roll < 35) {
    const store = pickStore(manifest, slot);
    const res = apiRequest(config, 'GET', `/api/v1/stores/${store.slug}`, {
      route: 'GET /api/v1/stores/:slug',
      expectedStatuses: [200],
    });
    ok = check(res, { 'store detail 200': (r) => r.status === 200 });
  } else if (roll < 45) {
    const res = apiRequest(config, 'GET', '/api/v1/categories?limit=20', {
      route: 'GET /api/v1/categories',
      expectedStatuses: [200],
    });
    ok = check(res, { 'categories list 200': validPage });
  } else if (roll < 70) {
    const res = apiRequest(config, 'GET', '/api/v1/products?limit=20', {
      route: 'GET /api/v1/products',
      expectedStatuses: [200],
    });
    const body = safeJson(res);
    ok = check(res, {
      'products list 200': validPage,
      'products list items': () => Boolean(body && Array.isArray(body.items)),
    });
  } else if (roll < 85) {
    const product = pickProduct(manifest, slot);
    const res = apiRequest(config, 'GET', `/api/v1/products/${product.id}`, {
      route: 'GET /api/v1/products/:id',
      expectedStatuses: [200],
    });
    ok = check(res, { 'product detail 200': (r) => r.status === 200 });
  } else {
    const store = pickStore(manifest, slot);
    const res = apiRequest(
      config,
      'GET',
      `/api/v1/stores/${store.slug}/products?limit=20`,
      {
        route: 'GET /api/v1/stores/:slug/products',
        expectedStatuses: [200],
      },
    );
    ok = check(res, { 'store products list 200': validPage });
  }

  recordWorkflowOutcome(
    'public-browse',
    ok ? 'ok' : 'error',
    Date.now() - started,
  );
}

export const handleSummary = createSummaryHandler(config, {
  scenario: 'public-browse',
  hasWarmup: true,
});
