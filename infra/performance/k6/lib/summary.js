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

export function createSummaryHandler(config, meta = {}) {
  return function handleSummary(data) {
    const metrics = data.metrics || {};
    const durationSec =
      data.state && data.state.testRunDurationMs
        ? data.state.testRunDurationMs / 1000
        : 0;

    const httpCount = metricCount(metrics, 'orderflow_http_requests_total');
    const workflowCount = metricCount(metrics, 'orderflow_workflow_iterations_total');
    const checkoutCount = metricCount(metrics, 'orderflow_checkout_success_total');
    const conflictsCount = metricCount(metrics, 'orderflow_business_conflicts_total');
    const unexpectedFailures = metricCount(metrics, 'orderflow_unexpected_failures_total');
    const rateLimitedCount = metricCount(metrics, 'orderflow_rate_limited_total');
    const droppedIterations = metricCount(metrics, 'dropped_iterations');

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
      durationSeconds: Number(durationSec.toFixed(3)),
      throughput: {
        httpRequestsTotal: httpCount,
        httpRequestsPerSecond:
          durationSec > 0 ? Number((httpCount / durationSec).toFixed(3)) : 0,
        workflowIterationsTotal: workflowCount,
        workflowsPerSecond:
          durationSec > 0 ? Number((workflowCount / durationSec).toFixed(3)) : 0,
        successfulCheckoutsTotal: checkoutCount,
        successfulCheckoutsPerSecond:
          durationSec > 0 ? Number((checkoutCount / durationSec).toFixed(3)) : 0,
      },
      latencyMs: {
        http: metricTrend(metrics, 'orderflow_http_duration_ms'),
        workflow: metricTrend(metrics, 'orderflow_workflow_duration_ms'),
        checkout: metricTrend(metrics, 'orderflow_checkout_duration_ms'),
        k6HttpReqDuration: metricTrend(metrics, 'http_req_duration'),
      },
      outcomes: {
        checksPassRate: metricRate(metrics, 'checks'),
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
      `Duration: ${summary.durationSeconds}s`,
      `HTTP: ${httpCount} reqs (${summary.throughput.httpRequestsPerSecond}/s)`,
      `Workflows: ${workflowCount} iters (${summary.throughput.workflowsPerSecond}/s)`,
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
