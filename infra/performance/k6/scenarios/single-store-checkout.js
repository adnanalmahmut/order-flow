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
  pickProduct,
} from '../lib/selection.js';
import { createSummaryHandler } from '../lib/summary.js';

const config = getConfig();
const manifest = loadManifest(config.manifestPath);

export const options = {
  scenarios: buildArrivalRateScenarios({
    exec: 'runSingleStoreCheckout',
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

export function runSingleStoreCheckout(data) {
  recordStart();
  const prng = createVuPrng(config.seed);
  const customer = data.customerSessions[(__VU - 1) % data.customerSessions.length];
  const product = pickProduct(manifest, prng.nextUint32());
  runPurchase(config, customer, [product], 'single-store-checkout', { readBack: true });
}

export const handleSummary = createSummaryHandler(config, {
  scenario: 'single-store-checkout',
  hasWarmup: true,
});
