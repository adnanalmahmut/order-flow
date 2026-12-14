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
  pickSearchTerm,
  pickStore,
} from '../lib/selection.js';
import { createSummaryHandler } from '../lib/summary.js';

const config = getConfig();
const manifest = loadManifest(config.manifestPath);

export const options = {
  scenarios: buildArrivalRateScenarios({
    exec: 'runCatalogSearch',
    rate: config.rate,
    timeUnit: config.timeUnit,
    warmupDuration: config.warmupDuration,
    measureDuration: config.measureDuration,
    preAllocatedVUs: config.preAllocatedVUs,
    maxVUs: config.maxVUs,
  }),
  thresholds: buildThresholds(),
};

export function runCatalogSearch() {
  recordStart();
  const started = Date.now();
  const prng = createVuPrng(config.seed);
  const slot = prng.nextUint32();
  const term = pickSearchTerm(manifest, slot);
  const category = manifest.categories[slot % manifest.categories.length];
  const store = pickStore(manifest, slot);

  let ok = true;
  if (slot % 3 === 0) {
    // Filtered by category + cursor pagination up to 2 pages
    const page1 = apiRequest(
      config,
      'GET',
      `/api/v1/products?categoryId=${category.id}&limit=10`,
      {
        route: 'GET /api/v1/products',
        expectedStatuses: [200],
      },
    );
    const body1 = safeJson(page1);
    ok = check(page1, {
      'category page 1 200': validPage,
    });
    if (body1 && body1.nextCursor) {
      const page2 = apiRequest(
        config,
        'GET',
        `/api/v1/products?categoryId=${category.id}&limit=10&cursor=${body1.nextCursor}`,
        {
          route: 'GET /api/v1/products',
          expectedStatuses: [200],
        },
      );
      ok = ok && check(page2, { 'category page 2 200': validPage });
    }
  } else if (slot % 3 === 1) {
    // Full-text search + cursor pagination up to 3 pages
    let cursor = null;
    for (let p = 0; p < 3; p += 1) {
      const qs = cursor
        ? `search=${encodeURIComponent(term)}&limit=10&cursor=${cursor}`
        : `search=${encodeURIComponent(term)}&limit=10`;
      const res = apiRequest(config, 'GET', `/api/v1/products?${qs}`, {
        route: 'GET /api/v1/products',
        expectedStatuses: [200],
      });
      const body = safeJson(res);
      ok = ok && check(res, { 'search page 200': validPage });
      if (!body || !body.nextCursor) break;
      cursor = body.nextCursor;
    }
  } else {
    // Store-scoped filtered search
    const res = apiRequest(
      config,
      'GET',
      `/api/v1/stores/${store.slug}/products?search=${encodeURIComponent(term)}&limit=10`,
      {
        route: 'GET /api/v1/stores/:slug/products',
        expectedStatuses: [200],
      },
    );
    ok = check(res, { 'store search 200': validPage });
  }

  recordWorkflowOutcome(
    'catalog-search',
    ok ? 'ok' : 'error',
    Date.now() - started,
  );
}

export const handleSummary = createSummaryHandler(config, {
  scenario: 'catalog-search',
  hasWarmup: true,
});
