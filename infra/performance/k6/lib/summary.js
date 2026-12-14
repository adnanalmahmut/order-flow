function metricCount(metrics, name) {
  return metrics[name] && metrics[name].values ? metrics[name].values.count || 0 : 0;
}

function metricRate(metrics, name) {
  return metrics[name] && metrics[name].values ? metrics[name].values.rate || 0 : 0;
}

function metricTrend(metrics, name) {
  const vals = metrics[name] && metrics[name].values ? metrics[name].values : null;
  if (!vals) return null;
  return {
    avg: vals.avg ?? null,
    min: vals.min ?? null,
    p50: vals.med ?? null,
    p90: vals['p(90)'] ?? null,
    p95: vals['p(95)'] ?? null,
    p99: vals['p(99)'] ?? null,
    max: vals.max ?? null,
  };
}

export function parseDurationToSeconds(raw) {
  if (!raw || typeof raw !== 'string') return 0;
  let total = 0;
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h)/gi;
  let match;
  while ((match = re.exec(raw)) !== null) {
    const num = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (unit === 'ms') total += num / 1000;
    else if (unit === 's') total += num;
    else if (unit === 'm') total += num * 60;
    else if (unit === 'h') total += num * 3600;
  }
  return total;
}

export function createSummaryHandler(config, meta = {}) {
  return function handleSummary(data) {
    const metrics = data.metrics || {};
    const totalDurationSec =
      data.state && data.state.testRunDurationMs
        ? data.state.testRunDurationMs / 1000
        : 0;
    const configuredMeasureSec = meta.hasWarmup
      ? parseDurationToSeconds(config.measureDuration)
      : 0;
    const measureDurationSec =
      configuredMeasureSec > 0 ? configuredMeasureSec : totalDurationSec;

    const httpCount = metricCount(metrics, 'orderflow_http_requests_total');
    const workflowCount = metricCount(metrics, 'orderflow_workflow_iterations_total');
    const checkoutCount = metricCount(metrics, 'orderflow_checkout_success_total');
    const conflictsCount = metricCount(metrics, 'orderflow_business_conflicts_total');
    const unexpectedFailures = metricCount(metrics, 'orderflow_unexpected_failures_total');
    const rateLimitedCount = metricCount(metrics, 'orderflow_rate_limited_total');
    const droppedIterations = metricCount(metrics, 'dropped_iterations{phase:measure}');
    const confirmedPurchases = metricCount(metrics, 'orderflow_confirmed_purchases_total');
    const started = metricCount(metrics, 'orderflow_workflows_started_total');
    const planned = meta.hasWarmup
      ? Math.round(config.rate * configuredMeasureSec / parseDurationToSeconds(config.timeUnit))
      : meta.planned ?? null;

    const thresholdFailures = [];
    for (const metricName of Object.keys(metrics)) {
      const thresholds = metrics[metricName].thresholds;
      if (!thresholds) continue;
      for (const expr of Object.keys(thresholds)) {
        if (!thresholds[expr].ok) {
          thresholdFailures.push({ metric: metricName, threshold: expr });
        }
      }
    }

    const summary = {
      schemaVersion: 1,
      runId: config.runId,
      scenario: meta.scenario || config.scenarioName,
      durationSeconds: Number(totalDurationSec.toFixed(3)),
      measureDurationSeconds: Number(measureDurationSec.toFixed(3)),
      throughput: {
        httpRequestsTotal: httpCount,
        httpRequestsPerSecond:
          measureDurationSec > 0
            ? Number((httpCount / measureDurationSec).toFixed(3))
            : 0,
        planned,
        started,
        workflowIterationsTotal: workflowCount,
        confirmedPurchases,
        confirmedPurchasesPerSecond: measureDurationSec > 0 ? confirmedPurchases / measureDurationSec : 0,
        workflowsPerSecond:
          measureDurationSec > 0
            ? Number((workflowCount / measureDurationSec).toFixed(3))
            : 0,
        successfulCheckoutsTotal: checkoutCount,
        successfulCheckoutsPerSecond:
          measureDurationSec > 0
            ? Number((checkoutCount / measureDurationSec).toFixed(3))
            : 0,
      },
      latencyMs: {
        http: metricTrend(metrics, 'orderflow_http_duration_ms'),
        workflow: metricTrend(metrics, 'orderflow_workflow_duration_ms'),
        checkout: metricTrend(metrics, 'orderflow_checkout_duration_ms'),
        allTrafficHttp: metricTrend(metrics, 'http_req_duration'),
      },
      outcomes: {
        checksPassRate: metricRate(metrics, 'checks{phase:measure}'),
        workflowFailures: metricCount(metrics, 'orderflow_workflow_failures_total'),
        warmupDroppedIterations: metricCount(metrics, 'dropped_iterations{phase:warmup}'),
        businessConflicts: conflictsCount,
        unexpectedFailures,
        rateLimitedRequests: rateLimitedCount,
        droppedIterations,
      },
      thresholdFailures,
      rawMetrics: metrics,
    };

    const outputPath = `${config.resultsDir}/${config.runId}/k6-summary.json`;
    const lines = [
      `=== OrderFlow k6 Summary (${summary.scenario} | run=${config.runId}) ===`,
      `Total: ${summary.durationSeconds}s | Measure window: ${summary.measureDurationSeconds}s`,
      `HTTP: ${httpCount} reqs (${summary.throughput.httpRequestsPerSecond}/s)`,
      `Workflows: ${workflowCount} iters (${summary.throughput.workflowsPerSecond}/s)`,
      `Confirmed purchases: ${confirmedPurchases}`,
      `Successful Checkouts: ${checkoutCount} (${summary.throughput.successfulCheckoutsPerSecond}/s)`,
      `Conflicts: ${conflictsCount} | Rate-limited (429): ${rateLimitedCount} | Dropped: ${droppedIterations} | Unexpected failures: ${unexpectedFailures}`,
      `Thresholds failed: ${thresholdFailures.length}`,
    ];

    return {
      [outputPath]: JSON.stringify(summary, null, 2),
      stdout: `${lines.join('\n')}\n`,
    };
  };
}
