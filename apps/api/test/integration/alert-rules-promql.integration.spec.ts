/**
 * Verifies the generated SLI expressions and alert rules numerically with the
 * real Prometheus engine (`promtool test rules`, same version as the bundled
 * LGTM stack) against controlled series — not just that queries parse.
 *
 * Scenarios: healthy traffic without any 5xx series, traffic with server
 * errors, insufficient traffic, missing/stopped telemetry, stale and
 * never-successful backlog sources, and replicated global gauges.
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const PROMETHEUS_IMAGE = 'prom/prometheus:v3.16.0';
const REPO = resolve(process.cwd(), '../..');
const GRAFANA = join(REPO, 'infra/observability/grafana');
const API = 'job="orderflow/orderflow-api"';
const WORKER = 'job="orderflow/orderflow-worker"';

interface GrafanaRule {
  uid: string;
  for: string;
  noDataState: string;
  data: Array<{
    model: {
      expr?: string;
      conditions?: Array<{ evaluator: { type: string; params: number[] } }>;
    };
  }>;
}

const rules = (
  JSON.parse(
    readFileSync(join(GRAFANA, 'alerting/orderflow-alert-rules.json'), 'utf8'),
  ) as { groups: Array<{ rules: GrafanaRule[] }> }
).groups.flatMap((g) => g.rules);
const ruleByUid = new Map(rules.map((r) => [r.uid, r]));

function panelExpr(file: string, title: string, refIndex = 0): string {
  const dashboard = JSON.parse(
    readFileSync(join(GRAFANA, 'dashboards', file), 'utf8'),
  ) as { panels: Array<{ title: string; targets: Array<{ expr: string }> }> };
  const panel = dashboard.panels.find((p) => p.title === title);
  if (!panel) throw new Error(`panel ${title} not found in ${file}`);
  return panel.targets[refIndex]!.expr.replaceAll('$__rate_interval', '5m');
}

const AVAILABILITY = panelExpr(
  '06-slo-reliability.json',
  'Availability 30d (target 99.5 %)',
);
const BUDGET = panelExpr(
  '06-slo-reliability.json',
  'Error budget remaining (30d)',
);
const BURN_1H = panelExpr(
  '06-slo-reliability.json',
  'Burn rate (1h / 6h) vs 0.5 % budget',
  0,
);
const ERROR_RATIO = panelExpr('01-system-overview.json', '5xx error ratio');
const scaled = (expr: string) => `round((${expr}) * 10000)`;
const ruleExpr = (uid: string) => ruleByUid.get(uid)!.data[0]!.model.expr!;

/** Grafana rule → Prometheus alerting rule with the same threshold and `for`. */
function prometheusRule(rule: GrafanaRule) {
  const evaluator = rule.data[2]!.model.conditions![0]!.evaluator;
  const op = evaluator.type === 'lt' ? '<' : '>';
  return {
    alert: rule.uid,
    expr: `(${rule.data[0]!.model.expr}) ${op} ${evaluator.params[0]}`,
    for: rule.for,
  };
}

const requests = (status: string, values: string) => ({
  series: `http_server_request_duration_seconds_count{${API},http_route="/api/v1/stores",http_request_method="GET",http_response_status_code="${status}"}`,
  values,
});
const apiAlive = {
  series: `process_memory_usage_bytes{${API},instance="api-1"}`,
  values: '1x120',
};

const tests = [
  {
    name: 'healthy traffic without any 5xx series is 100 % available, not "no data"',
    interval: '1m',
    input_series: [requests('200', '0+60x120'), apiAlive],
    promql_expr_test: [
      {
        expr: ERROR_RATIO,
        eval_time: '60m',
        exp_samples: [{ labels: '{}', value: 0 }],
      },
      {
        expr: AVAILABILITY,
        eval_time: '60m',
        exp_samples: [{ labels: '{}', value: 1 }],
      },
      {
        expr: BUDGET,
        eval_time: '60m',
        exp_samples: [{ labels: '{}', value: 1 }],
      },
      {
        expr: BURN_1H,
        eval_time: '90m',
        exp_samples: [{ labels: '{}', value: 0 }],
      },
    ],
    alert_rule_test: [
      { alertname: 'of-api-error-rate', eval_time: '60m', exp_alerts: [] },
      { alertname: 'of-api-burn-fast', eval_time: '90m', exp_alerts: [] },
      {
        alertname: 'of-api-telemetry-missing',
        eval_time: '60m',
        exp_alerts: [],
      },
    ],
  },
  {
    name: 'server errors: 2 % ratio, consumed budget, burn rate and a firing alert',
    interval: '1m',
    input_series: [
      requests('200', '0+58.8x120'),
      requests('500', '0+1.2x120'),
      apiAlive,
    ],
    promql_expr_test: [
      // Scaled and rounded to compare exactly despite floating-point noise.
      {
        expr: scaled(ERROR_RATIO),
        eval_time: '60m',
        exp_samples: [{ labels: '{}', value: 200 }],
      },
      {
        expr: scaled(AVAILABILITY),
        eval_time: '60m',
        exp_samples: [{ labels: '{}', value: 9800 }],
      },
      {
        expr: scaled(BUDGET),
        eval_time: '60m',
        exp_samples: [{ labels: '{}', value: -30000 }],
      },
      {
        expr: scaled(BURN_1H),
        eval_time: '90m',
        exp_samples: [{ labels: '{}', value: 40000 }],
      },
    ],
    alert_rule_test: [
      {
        alertname: 'of-api-error-rate',
        eval_time: '30m',
        exp_alerts: [{ exp_labels: {} }],
      },
      // 4x burn is below the 14.4x fast-burn threshold.
      { alertname: 'of-api-burn-fast', eval_time: '90m', exp_alerts: [] },
    ],
  },
  {
    name: 'fast burn fires when both windows exceed 14.4x',
    interval: '1m',
    input_series: [
      requests('200', '0+50x120'),
      requests('500', '0+10x120'),
      apiAlive,
    ],
    alert_rule_test: [
      {
        alertname: 'of-api-burn-fast',
        eval_time: '90m',
        exp_alerts: [{ exp_labels: {} }],
      },
    ],
  },
  {
    name: 'insufficient traffic: guards suppress alerts and SLO compliance',
    interval: '1m',
    // 2 requests/minute, half of them failing.
    input_series: [
      requests('200', '0+1x120'),
      requests('500', '0+1x120'),
      apiAlive,
    ],
    promql_expr_test: [
      {
        expr: ERROR_RATIO,
        eval_time: '60m',
        exp_samples: [{ labels: '{}', value: 0.5 }],
      },
      {
        expr: ruleExpr('of-api-error-rate'),
        eval_time: '60m',
        exp_samples: [],
      },
      { expr: AVAILABILITY, eval_time: '60m', exp_samples: [] },
    ],
    alert_rule_test: [
      { alertname: 'of-api-error-rate', eval_time: '60m', exp_alerts: [] },
    ],
  },
  {
    name: 'missing telemetry is unknown, never available; API telemetry loss is detected',
    interval: '1m',
    input_series: [
      // API stops reporting after 30 minutes.
      {
        series: `process_memory_usage_bytes{${API},instance="api-1"}`,
        values: '1x30',
      },
    ],
    promql_expr_test: [
      { expr: AVAILABILITY, eval_time: '60m', exp_samples: [] },
      { expr: ERROR_RATIO, eval_time: '60m', exp_samples: [] },
      { expr: BUDGET, eval_time: '60m', exp_samples: [] },
      // Empty result: Grafana evaluates NoData as Alerting for this rule.
      {
        expr: ruleExpr('of-api-telemetry-missing'),
        eval_time: '60m',
        exp_samples: [],
      },
      {
        expr: ruleExpr('of-api-telemetry-missing'),
        eval_time: '20m',
        exp_samples: [{ labels: '{}', value: 1 }],
      },
    ],
  },
  {
    name: 'backlog observation: fresh sources pass; never-successful and absent sources alert',
    interval: '1m',
    input_series: [
      ...['outbox', 'checkout', 'payments'].map((source) => ({
        series: `orderflow_backlog_observation_last_success_seconds{${WORKER},instance="w1",orderflow_backlog_source="${source}"}`,
        values: '0+60x120',
      })),
      {
        series: `orderflow_backlog_observation_last_success_seconds{${WORKER},instance="w1",orderflow_backlog_source="invariants"}`,
        values: '0x120',
      },
    ],
    promql_expr_test: [
      {
        expr: ruleExpr('of-backlog-observation-stale'),
        eval_time: '60m',
        exp_samples: [{ labels: '{}', value: 3600 }],
      },
    ],
    alert_rule_test: [
      {
        alertname: 'of-backlog-observation-stale',
        eval_time: '60m',
        exp_alerts: [{ exp_labels: {} }],
      },
    ],
  },
  {
    name: 'backlog observation: a source with no series at all alerts',
    interval: '1m',
    input_series: ['outbox', 'checkout', 'invariants'].map((source) => ({
      series: `orderflow_backlog_observation_last_success_seconds{${WORKER},instance="w1",orderflow_backlog_source="${source}"}`,
      values: '0+60x120',
    })),
    promql_expr_test: [
      {
        expr: ruleExpr('of-backlog-observation-stale'),
        eval_time: '60m',
        exp_samples: [{ labels: '{}', value: 1e9 }],
      },
    ],
  },
  {
    name: 'backlog observation: all sources fresh does not alert',
    interval: '1m',
    input_series: ['outbox', 'checkout', 'payments', 'invariants'].map(
      (source) => ({
        series: `orderflow_backlog_observation_last_success_seconds{${WORKER},instance="w1",orderflow_backlog_source="${source}"}`,
        values: '0+60x120',
      }),
    ),
    alert_rule_test: [
      {
        alertname: 'of-backlog-observation-stale',
        eval_time: '60m',
        exp_alerts: [],
      },
    ],
  },
  {
    name: 'worker heartbeat: a stuck heartbeat alerts (absent data is Grafana NoData -> Alerting)',
    interval: '1m',
    input_series: [
      // Loops stop at 60m while the process keeps exporting the old timestamp.
      {
        series: `orderflow_worker_heartbeat_seconds{${WORKER},instance="w1"}`,
        values: '0+60x60 3600x60',
      },
    ],
    promql_expr_test: [
      {
        expr: ruleExpr('of-worker-telemetry-missing'),
        eval_time: '64m',
        exp_samples: [{ labels: '{}', value: 240 }],
      },
    ],
    alert_rule_test: [
      // Condition true from 63m; fires once it has held for `for: 2m`.
      {
        alertname: 'of-worker-telemetry-missing',
        eval_time: '62m',
        exp_alerts: [],
      },
      {
        alertname: 'of-worker-telemetry-missing',
        eval_time: '66m',
        exp_alerts: [{ exp_labels: {} }],
      },
    ],
  },
  {
    name: 'replicated global backlog gauges are aggregated with max, not summed',
    interval: '1m',
    input_series: ['w1', 'w2'].map((instance) => ({
      series: `orderflow_outbox_oldest_eligible_age_seconds{${WORKER},instance="${instance}",orderflow_observation_scope="global"}`,
      values: '40x30',
    })),
    promql_expr_test: [
      {
        expr: ruleExpr('of-outbox-overdue'),
        eval_time: '10m',
        exp_samples: [{ labels: '{}', value: 40 }],
      },
    ],
    alert_rule_test: [
      {
        alertname: 'of-outbox-overdue',
        eval_time: '10m',
        exp_alerts: [{ exp_labels: {} }],
      },
    ],
  },
];

describe('SLI expressions and alert rules (promtool)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orderflow-promtool-'));

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('produces the expected values and alert states for controlled series', () => {
    // JSON is valid YAML; promtool reads both.
    writeFileSync(
      join(dir, 'rules.yml'),
      JSON.stringify({
        groups: [
          {
            name: 'orderflow',
            interval: '1m',
            rules: rules.map(prometheusRule),
          },
        ],
      }),
    );
    writeFileSync(
      join(dir, 'tests.yml'),
      JSON.stringify({
        rule_files: ['rules.yml'],
        evaluation_interval: '1m',
        tests,
      }),
    );
    // The Prometheus image runs as an unprivileged user.
    chmodSync(dir, 0o755);
    for (const file of ['rules.yml', 'tests.yml'])
      chmodSync(join(dir, file), 0o644);
    let output = '';
    try {
      output = execFileSync(
        'docker',
        [
          'run',
          '--rm',
          '-v',
          `${dir}:/w:ro`,
          '-w',
          '/w',
          '--entrypoint',
          'promtool',
          PROMETHEUS_IMAGE,
          'test',
          'rules',
          'tests.yml',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      throw new Error(
        `promtool failed:\n${failure.stdout ?? ''}\n${failure.stderr ?? ''}`,
      );
    }
    expect(output).toContain('SUCCESS');
  });

  it('pages on missing data for telemetry-liveness rules', () => {
    for (const uid of [
      'of-api-telemetry-missing',
      'of-worker-telemetry-missing',
      'of-backlog-observation-stale',
    ]) {
      expect(ruleByUid.get(uid)?.noDataState, uid).toBe('Alerting');
    }
    // Insufficient traffic or no requests must not page as an error-rate alert.
    expect(ruleByUid.get('of-api-error-rate')?.noDataState).toBe('OK');
  });
});
