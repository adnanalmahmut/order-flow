import { Counter, Trend } from 'k6/metrics';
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

const spikePhaseMetrics = {
  baseline: {
    workflows: new Counter('orderflow_spike_baseline_workflows_total'),
    failures: new Counter('orderflow_spike_baseline_failures_total'),
    durationMs: new Trend('orderflow_spike_baseline_duration_ms', true),
  },
  peak: {
    workflows: new Counter('orderflow_spike_peak_workflows_total'),
    failures: new Counter('orderflow_spike_peak_failures_total'),
    durationMs: new Trend('orderflow_spike_peak_duration_ms', true),
  },
  recovery: {
    workflows: new Counter('orderflow_spike_recovery_workflows_total'),
    failures: new Counter('orderflow_spike_recovery_failures_total'),
    durationMs: new Trend('orderflow_spike_recovery_duration_ms', true),
  },
};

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
  const sessions = setupMixedCommerceSessions(config, manifest);
  return { ...sessions, spikeStartedAtMs: Date.now() };
}

function classifySpikePhase(elapsedSec) {
  if (elapsedSec < 15) return 'baseline';
  if (elapsedSec >= 25 && elapsedSec < 55) return 'peak';
  if (elapsedSec >= 65) return 'recovery';
  return null;
}

export function runSpikeCommerce(data) {
  recordStart();
  const elapsedSec = (Date.now() - (data.spikeStartedAtMs || Date.now())) / 1000;
  const phase = classifySpikePhase(elapsedSec);
  const result = executeMixedCommerceIteration(
    config,
    manifest,
    data,
    'spike-commerce',
  );
  if (phase && spikePhaseMetrics[phase]) {
    const bucket = spikePhaseMetrics[phase];
    bucket.workflows.add(1);
    if (!result?.ok) bucket.failures.add(1);
    if (typeof result?.durationMs === 'number' && result.durationMs >= 0) {
      bucket.durationMs.add(result.durationMs);
    }
  }
}

function summarizeSpikePhase(metrics, phase, durationSeconds, plannedWorkflows) {
  const wfMetric = metrics[`orderflow_spike_${phase}_workflows_total`];
  const failMetric = metrics[`orderflow_spike_${phase}_failures_total`];
  const durMetric = metrics[`orderflow_spike_${phase}_duration_ms`];
  const workflows = wfMetric?.values?.count ?? 0;
  const failures = failMetric?.values?.count ?? 0;
  const vals = durMetric?.values ?? null;
  return {
    durationSeconds,
    plannedWorkflows,
    workflows,
    workflowsPerSecond:
      durationSeconds > 0
        ? Number((workflows / durationSeconds).toFixed(3))
        : 0,
    failures,
    failureRate:
      workflows > 0 ? Number((failures / workflows).toFixed(4)) : 1,
    durationMs: vals
      ? {
          avg: vals.avg ?? null,
          min: vals.min ?? null,
          p50: vals.med ?? null,
          p90: vals['p(90)'] ?? null,
          p95: vals['p(95)'] ?? null,
          p99: vals['p(99)'] ?? null,
          max: vals.max ?? null,
        }
      : null,
  };
}

const baseHandleSummary = createSummaryHandler(config, {
  planned: 55 * baseRate + 40 * peakRate,
  scenario: 'spike-commerce',
  hasWarmup: false,
});

export const handleSummary = (data) => {
  const result = baseHandleSummary(data);
  const outputPath = `${config.resultsDir}/${config.runId}/k6-summary.json`;
  const summary = JSON.parse(result[outputPath]);
  const metrics = data.metrics || {};
  summary.spikePhases = {
    baseRate,
    peakRate,
    baseline: summarizeSpikePhase(metrics, 'baseline', 15, 15 * baseRate),
    peak: summarizeSpikePhase(metrics, 'peak', 30, 30 * peakRate),
    recovery: summarizeSpikePhase(metrics, 'recovery', 30, 30 * baseRate),
  };
  result[outputPath] = JSON.stringify(summary, null, 2);
  return result;
};
