import exec from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';

export const httpRequestsTotal = new Counter('orderflow_http_requests_total');
export const httpDurationMs = new Trend('orderflow_http_duration_ms', true);

const started = new Counter('orderflow_workflows_started_total');
export function recordStart() {
  if (!isWarmupPhase()) started.add(1);
}

const workflowFailures = new Counter('orderflow_workflow_failures_total');
const confirmedPurchases = new Counter('orderflow_confirmed_purchases_total');

export const workflowIterationsTotal = new Counter(
  'orderflow_workflow_iterations_total',
);
export const workflowDurationMs = new Trend(
  'orderflow_workflow_duration_ms',
  true,
);

export const checkoutSuccessTotal = new Counter(
  'orderflow_checkout_success_total',
);
export const checkoutDurationMs = new Trend(
  'orderflow_checkout_duration_ms',
  true,
);

export const businessConflictsTotal = new Counter(
  'orderflow_business_conflicts_total',
);
export const unexpectedFailuresTotal = new Counter(
  'orderflow_unexpected_failures_total',
);
export const rateLimitedTotal = new Counter('orderflow_rate_limited_total');

export function isWarmupPhase() {
  try {
    return Boolean(exec.scenario && exec.scenario.name === 'warmup');
  } catch {
    return false;
  }
}

export function statusFamily(status) {
  if (!status || status <= 0) return 'network_error';
  if (status >= 200 && status < 300) return '2xx';
  if (status >= 300 && status < 400) return '3xx';
  if (status === 429) return '429';
  if (status >= 400 && status < 500) return '4xx';
  return '5xx';
}

export function recordWorkflowOutcome(workflow, outcome, durationMs) {
  if (isWarmupPhase()) return;
  if (outcome === 'error' || outcome === 'failed') workflowFailures.add(1, { workflow });
  if (outcome === 'confirmed') confirmedPurchases.add(1, { workflow });
  workflowIterationsTotal.add(1, { workflow, outcome });
  if (typeof durationMs === 'number' && durationMs >= 0) {
    workflowDurationMs.add(durationMs, { workflow, outcome });
  }
}

export function recordCheckoutSuccess(workflow, durationMs) {
  if (isWarmupPhase()) return;
  checkoutSuccessTotal.add(1, { workflow });
  if (typeof durationMs === 'number' && durationMs >= 0) {
    checkoutDurationMs.add(durationMs, { workflow });
  }
}
