import { recordStart } from '../lib/metrics.js';
import { getConfig } from '../lib/config.js';
import {
  executeMixedCommerceIteration,
  setupMixedCommerceSessions,
} from '../lib/mixed-workflow.js';
import { buildThresholds } from '../lib/scenarios.js';
import { loadManifest } from '../lib/selection.js';
import { createSummaryHandler } from '../lib/summary.js';

const config = getConfig();
const manifest = loadManifest(config.manifestPath);
const baseRate = Math.max(5, Number(config.rate || 15));
const peakRate = Math.max(baseRate * 4, Number(__ENV.PERF_SPIKE_RATE || 90));

export const options = {
  setupTimeout: '3m',
  scenarios: {
    spike: {
      executor: 'ramping-arrival-rate',
      exec: 'runSpikeCommerce',
      startRate: baseRate,
      timeUnit: '1s',
      preAllocatedVUs: config.preAllocatedVUs || 40,
      maxVUs: config.maxVUs || 180,
      stages: [
        { duration: '15s', target: baseRate },
        { duration: '10s', target: peakRate },
        { duration: '30s', target: peakRate },
        { duration: '10s', target: baseRate },
        { duration: '30s', target: baseRate },
      ],
      tags: { phase: 'measure' },
    },
  },
  thresholds: buildThresholds(),
};

export function setup() {
  return setupMixedCommerceSessions(config, manifest);
}

export function runSpikeCommerce(data) {
  recordStart();
  executeMixedCommerceIteration(config, manifest, data, 'spike-commerce');
}

export const handleSummary = createSummaryHandler(config, {
  planned: 55 * baseRate + 40 * peakRate,
  scenario: 'spike-commerce',
  hasWarmup: false,
});
