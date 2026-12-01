import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

type OtlpAnyValue = {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
  arrayValue?: { values?: OtlpAnyValue[] };
};
type OtlpKeyValue = { key: string; value: OtlpAnyValue };

export type FlatAttributes = Record<string, string | number | boolean>;

export interface ReceivedSpan {
  resource: FlatAttributes;
  scope: string;
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  status: { code?: number; message?: string };
  attributes: FlatAttributes;
  events: Array<{ name: string; attributes: FlatAttributes }>;
  links: Array<{ traceId: string; spanId: string; attributes: FlatAttributes }>;
}

export interface ReceivedLog {
  resource: FlatAttributes;
  traceId: string;
  spanId: string;
  severityText: string;
  body: string;
  attributes: FlatAttributes;
}

export interface ReceivedMetricPoint {
  resource: FlatAttributes;
  name: string;
  type: 'sum' | 'gauge' | 'histogram';
  attributes: FlatAttributes;
  value: number;
  count?: number;
  bucketCounts?: number[];
  explicitBounds?: number[];
}

function scalar(value: OtlpAnyValue | undefined): string | number | boolean {
  if (!value) return '';
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.intValue !== undefined) return Number(value.intValue);
  if (value.doubleValue !== undefined) return value.doubleValue;
  if (value.boolValue !== undefined) return value.boolValue;
  if (value.arrayValue) {
    return JSON.stringify((value.arrayValue.values ?? []).map(scalar));
  }
  return '';
}

export function flatten(
  attributes: OtlpKeyValue[] | undefined,
): FlatAttributes {
  return Object.fromEntries(
    (attributes ?? []).map((kv) => [kv.key, scalar(kv.value)]),
  );
}

/** Hex IDs: the JSON encoding of OTLP uses hex for trace/span IDs. */
function id(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * Minimal OTLP/HTTP JSON receiver used as an isolated, deterministic test
 * backend. Stores decoded telemetry (not just request counts) so tests assert
 * on what was actually exported.
 */
export class OtlpTestReceiver {
  readonly spans: ReceivedSpan[] = [];
  readonly logs: ReceivedLog[] = [];
  readonly metrics: ReceivedMetricPoint[] = [];
  readonly rawBodies: string[] = [];
  requestCount = 0;
  private server: Server | null = null;

  async start(): Promise<string> {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        this.requestCount += 1;
        const raw = Buffer.concat(chunks).toString('utf8');
        this.rawBodies.push(raw);
        try {
          this.ingest(request.url ?? '', JSON.parse(raw) as never);
        } catch {
          // Non-JSON payloads are recorded raw only.
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
      });
    });
    await new Promise<void>((resolve) =>
      this.server!.listen(0, '127.0.0.1', resolve),
    );
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  clear(): void {
    this.spans.length = 0;
    this.logs.length = 0;
    this.metrics.length = 0;
    this.rawBodies.length = 0;
    this.requestCount = 0;
  }

  private ingest(path: string, body: Record<string, unknown[]>): void {
    if (path === '/v1/traces') {
      for (const rs of (body.resourceSpans ?? []) as never[]) {
        const resource = flatten(
          (rs as { resource?: { attributes?: OtlpKeyValue[] } }).resource
            ?.attributes,
        );
        for (const ss of ((rs as { scopeSpans?: unknown[] }).scopeSpans ??
          []) as never[]) {
          const scope = (ss as { scope?: { name?: string } }).scope?.name ?? '';
          for (const s of ((ss as { spans?: unknown[] }).spans ?? []) as Array<
            Record<string, never>
          >) {
            this.spans.push({
              resource,
              scope,
              traceId: id(s.traceId),
              spanId: id(s.spanId),
              parentSpanId: id(s.parentSpanId),
              name: String(s.name),
              kind: Number(s.kind),
              startTimeUnixNano: String(s.startTimeUnixNano),
              endTimeUnixNano: String(s.endTimeUnixNano),
              status: (s.status ?? {}) as { code?: number; message?: string },
              attributes: flatten(s.attributes),
              events: ((s.events ?? []) as Array<Record<string, never>>).map(
                (e) => ({
                  name: String(e.name),
                  attributes: flatten(e.attributes),
                }),
              ),
              links: ((s.links ?? []) as Array<Record<string, never>>).map(
                (l) => ({
                  traceId: id(l.traceId),
                  spanId: id(l.spanId),
                  attributes: flatten(l.attributes),
                }),
              ),
            });
          }
        }
      }
    } else if (path === '/v1/logs') {
      for (const rl of (body.resourceLogs ?? []) as never[]) {
        const resource = flatten(
          (rl as { resource?: { attributes?: OtlpKeyValue[] } }).resource
            ?.attributes,
        );
        for (const sl of ((rl as { scopeLogs?: unknown[] }).scopeLogs ??
          []) as never[]) {
          for (const r of ((sl as { logRecords?: unknown[] }).logRecords ??
            []) as Array<Record<string, never>>) {
            this.logs.push({
              resource,
              traceId: id(r.traceId),
              spanId: id(r.spanId),
              severityText: String(r.severityText ?? ''),
              body: String(scalar(r.body)),
              attributes: flatten(r.attributes),
            });
          }
        }
      }
    } else if (path === '/v1/metrics') {
      for (const rm of (body.resourceMetrics ?? []) as never[]) {
        const resource = flatten(
          (rm as { resource?: { attributes?: OtlpKeyValue[] } }).resource
            ?.attributes,
        );
        for (const sm of ((rm as { scopeMetrics?: unknown[] }).scopeMetrics ??
          []) as never[]) {
          for (const m of ((sm as { metrics?: unknown[] }).metrics ??
            []) as Array<Record<string, never>>) {
            this.ingestMetric(resource, m);
          }
        }
      }
    }
  }

  private ingestMetric(
    resource: FlatAttributes,
    metric: Record<string, never>,
  ): void {
    const name = String(metric.name);
    const kinds = [
      ['sum', metric.sum],
      ['gauge', metric.gauge],
      ['histogram', metric.histogram],
    ] as const;
    for (const [type, data] of kinds) {
      if (!data) continue;
      for (const p of ((data as { dataPoints?: unknown[] }).dataPoints ??
        []) as Array<Record<string, unknown>>) {
        this.metrics.push({
          resource,
          name,
          type,
          attributes: flatten(p.attributes as OtlpKeyValue[]),
          value:
            type === 'histogram'
              ? Number(p.sum ?? 0)
              : Number(p.asDouble ?? p.asInt ?? 0),
          ...(type === 'histogram'
            ? {
                count: Number(p.count ?? 0),
                bucketCounts: ((p.bucketCounts ?? []) as unknown[]).map(Number),
                explicitBounds: ((p.explicitBounds ?? []) as unknown[]).map(
                  Number,
                ),
              }
            : {}),
        });
      }
    }
  }
}
