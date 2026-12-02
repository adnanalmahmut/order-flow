import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = resolve(process.cwd(), '../..');
const GRAFANA = join(REPO, 'infra/observability/grafana');

interface Panel {
  title: string;
  type: string;
  targets?: Array<{ expr: string; datasource?: { uid: string } }>;
}

const dashboards = readdirSync(join(GRAFANA, 'dashboards'))
  .filter((file) => file.endsWith('.json'))
  .sort()
  .map((file) => ({
    file,
    json: JSON.parse(
      readFileSync(join(GRAFANA, 'dashboards', file), 'utf8'),
    ) as {
      uid: string;
      title: string;
      panels: Panel[];
    },
  }));

const alertRules = JSON.parse(
  readFileSync(join(GRAFANA, 'alerting/orderflow-alert-rules.json'), 'utf8'),
) as {
  groups: Array<{
    rules: Array<{
      title: string;
      for: string;
      noDataState: string;
      labels: Record<string, string>;
      annotations: Record<string, string>;
      data: Array<{ model: { expr?: string } }>;
    }>;
  }>;
};
const rules = alertRules.groups.flatMap((group) => group.rules);

const exprs = [
  ...dashboards.flatMap((d) =>
    d.json.panels.flatMap((p) => (p.targets ?? []).map((t) => t.expr)),
  ),
  ...rules.map((r) => r.data[0]!.model.expr!),
];

const PROMQL_WORDS = new Set([
  'sum',
  'last_over_time',
  'max',
  'min',
  'avg',
  'count',
  'rate',
  'increase',
  'irate',
  'topk',
  'histogram_quantile',
  'time',
  'vector',
  'absent',
  'absent_over_time',
  'and',
  'or',
  'unless',
  'bool',
  'offset',
  'le',
]);

function metricNames(expr: string): string[] {
  const stripped = expr
    .replace(/\$__\w+/g, '')
    .replace(/\{[^}]*\}/g, '{}')
    .replace(/"[^"]*"/g, '""')
    .replace(/\b(by|without|on|ignoring)\s*\([^)]*\)/g, '');
  const names = new Set<string>();
  for (const match of stripped.matchAll(/\b([a-z_][a-z0-9_]*)\b/g)) {
    const name = match[1]!;
    if (!PROMQL_WORDS.has(name) && name.includes('_')) names.add(name);
  }
  return [...names];
}

function baseName(name: string): string {
  return name.replace(/_+$/, '').replace(/_(bucket|count|sum)$/, '');
}

/** Series documented in the metrics catalog, normalized to base names. */
const catalog = (() => {
  const doc = readFileSync(
    join(REPO, 'docs/observability/metrics-catalog.md'),
    'utf8',
  );
  const names = new Set<string>(['target_info']);
  for (const match of doc.matchAll(
    /`([a-z][a-z0-9_]+)(?:_\{[^}]*\}|_\*)?(?:\{[^`]*\})?`/g,
  )) {
    names.add(baseName(match[1]!));
  }
  return names;
})();

const GLOBAL_BACKLOG_GAUGES = [
  'orderflow_outbox_eligible',
  'orderflow_outbox_oldest_eligible_age_seconds',
  'orderflow_outbox_oldest_overdue_age_seconds',
  'orderflow_outbox_dead_lettered',
  'orderflow_checkout_expiration_overdue',
  'orderflow_checkout_expiration_oldest_overdue_age_seconds',
  'orderflow_payment_operations_pending',
  'orderflow_payment_operations_overdue',
  'orderflow_payment_review_required',
  'orderflow_refund_pending',
  'orderflow_refund_oldest_unresolved_age_seconds',
  'orderflow_refunds',
  'orderflow_outbox_deliveries',
  'orderflow_outbox_oldest_expired_lease_age_seconds',
  'orderflow_payment_operations',
  'orderflow_payment_operations_oldest_due_age_seconds',
  'orderflow_payment_provider_events',
  'orderflow_payment_provider_events_exhausted',
  'orderflow_payment_provider_events_oldest_due_age_seconds',
  'orderflow_backlog_capped',
  'orderflow_queue_jobs',
  'orderflow_invariant_unguarded',
];

describe('Grafana provisioning', () => {
  it('provisions the seven dashboards with stable unique identifiers', () => {
    expect(dashboards.map((d) => d.json.title)).toEqual([
      '01 — System Overview',
      '02 — HTTP API',
      '03 — Database & Redis',
      '04 — Workers & Messaging',
      '05 — Commerce & Payments',
      '06 — SLO & Reliability',
      '07 — Performance & Load Testing',
    ]);
    const uids = dashboards.map((d) => d.json.uid);
    expect(new Set(uids).size).toBe(7);
    for (const { json } of dashboards) {
      expect(json.panels.length).toBeGreaterThan(0);
      for (const panel of json.panels) {
        for (const target of panel.targets ?? []) {
          expect(target.datasource?.uid).toBe('prometheus');
        }
      }
    }
  });

  it('only queries metrics that are documented in the catalog', () => {
    const unknown = new Set<string>();
    for (const expr of exprs) {
      for (const name of metricNames(expr)) {
        if (!catalog.has(baseName(name))) unknown.add(name);
      }
    }
    expect([...unknown]).toEqual([]);
  });

  it('never sums replicated global backlog observations', () => {
    for (const expr of exprs) {
      for (const gauge of GLOBAL_BACKLOG_GAUGES) {
        const summed = new RegExp(
          `\\bsum\\b(\\s+by\\s*\\([^)]*\\))?\\s*\\(\\s*${gauge}\\b`,
        );
        expect(summed.test(expr), `${gauge} in: ${expr}`).toBe(false);
      }
    }
  });

  it('defines actionable alerts with severity, no-data handling and runbooks', () => {
    expect(rules.map((r) => r.title).sort()).toEqual(
      [
        'API error budget fast burn',
        'API error rate high',
        'API telemetry missing',
        'Backlog observation stale',
        'Checkout expiration overdue',
        'Checkout latency high',
        'Database pool saturation',
        'Dead-letter backlog',
        'Financial invariant violation',
        'Gateway circuit open',
        'Outbox backlog overdue',
        'Payment reconciliation overdue',
        'Refund overdue',
        'Worker telemetry missing',
      ].sort(),
    );
    for (const rule of rules) {
      expect(['warning', 'critical']).toContain(rule.labels.severity);
      expect(['OK', 'Alerting', 'NoData']).toContain(rule.noDataState);
      expect(rule.for).toMatch(/^\d+[smh]$/);
      expect(rule.annotations.summary).toBeTruthy();
      const runbook = /runbooks\/([a-z-]+)\.md$/.exec(
        rule.annotations.runbook_url!,
      );
      expect(runbook, rule.title).not.toBeNull();
      expect(
        existsSync(
          join(REPO, 'docs/observability/runbooks', `${runbook![1]}.md`),
        ),
        rule.annotations.runbook_url,
      ).toBe(true);
    }
    // Missing heartbeat or observation data must page rather than stay silent.
    for (const title of [
      'Worker telemetry missing',
      'API telemetry missing',
      'Backlog observation stale',
    ]) {
      expect(rules.find((r) => r.title === title)?.noDataState).toBe(
        'Alerting',
      );
    }
  });

  it('pins the local stack image and binds ports to loopback only', () => {
    const compose = readFileSync(
      join(REPO, 'infra/compose/compose.observability.yaml'),
      'utf8',
    );
    expect(compose).toMatch(/image: grafana\/otel-lgtm:\d+\.\d+\.\d+/);
    const ports = [...compose.matchAll(/- '([^']+:\d+)'/g)].map((m) => m[1]!);
    expect(ports.length).toBeGreaterThan(0);
    for (const port of ports) expect(port.startsWith('127.0.0.1:')).toBe(true);
    for (const match of compose.matchAll(/- \.\.\/(observability\/[^:]+):/g)) {
      expect(existsSync(join(REPO, 'infra', match[1]!)), match[1]).toBe(true);
    }
  });
});
