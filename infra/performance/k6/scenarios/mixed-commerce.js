import { recordStart } from '../lib/metrics.js';
import { getConfig } from '../lib/config.js';
import {
  executeMixedCommerceIteration,
  setupMixedCommerceSessions,
} from '../lib/mixed-workflow.js';
import {
  buildArrivalRateScenarios,
  buildThresholds,
} from '../lib/scenarios.js';
import { loadManifest } from '../lib/selection.js';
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
  return setupMixedCommerceSessions(config, manifest);
}

export function runMixedCommerce(data) {
  recordStart();
  executeMixedCommerceIteration(config, manifest, data, 'mixed-commerce');
}

export const handleSummary = createSummaryHandler(config, {
  scenario: 'mixed-commerce',
  hasWarmup: true,
});
