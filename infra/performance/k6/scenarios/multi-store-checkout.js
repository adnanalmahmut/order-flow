import { recordStart } from '../lib/metrics.js';
import { runPurchase } from '../lib/purchase.js';
import {
  batchSignIn,
  notifySetupComplete,
  selectCustomerSlice,
} from '../lib/auth.js';
import { getConfig } from '../lib/config.js';
import {
  buildArrivalRateScenarios,
  buildThresholds,
} from '../lib/scenarios.js';
import {
  createVuPrng,
  loadManifest,
  pickMultiStoreProducts,
} from '../lib/selection.js';
import { createSummaryHandler } from '../lib/summary.js';

const config = getConfig();
const manifest = loadManifest(config.manifestPath);

export const options = {
  scenarios: buildArrivalRateScenarios({
    exec: 'runMultiStoreCheckout',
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
  const count = Math.min(config.maxVUs, manifest.customers.length);
  const customerSessions = batchSignIn(
    config,
    selectCustomerSlice(manifest, count),
  );
  notifySetupComplete();
  return { customerSessions };
}

export function runMultiStoreCheckout(data) {
  recordStart();
  const prng = createVuPrng(config.seed);
  const customer = data.customerSessions[(__VU - 1) % data.customerSessions.length];
  const products = pickMultiStoreProducts(manifest, prng.nextUint32(), 2);
  runPurchase(config, customer, products, 'multi-store-checkout', { stores: 2 });
}

export const handleSummary = createSummaryHandler(config, {
  scenario: 'multi-store-checkout',
  hasWarmup: true,
});
