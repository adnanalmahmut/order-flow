import { SpanKind, SpanStatusCode, TraceFlags } from '@opentelemetry/api';
import type { ExportResult } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';
import { describe, expect, it } from 'vitest';
import {
  classifyError,
  isAllowedAttributeKey,
  redactSensitiveText,
  SanitizingSpanExporter,
  sanitizeAttributes,
  sanitizeSpanName,
  summarizeSql,
} from '../telemetry.sanitizer.js';
import { boundedAttributes } from '../telemetry.views.js';

// Opaque markers match no secret pattern: only structural policy stops them.
const MARKER = 'zqOpaqueMarker7Kd9';
const MARKER_WITH_SPACES = `value ${MARKER} here`;

const spanContext = {
  traceId: '0af7651916cd43dd8448eb211c80319c',
  spanId: 'b7ad6b7169203331',
  traceFlags: TraceFlags.SAMPLED,
};

function span(overrides: Partial<ReadableSpan>): ReadableSpan {
  return {
    name: 'span',
    kind: SpanKind.INTERNAL,
    spanContext: () => spanContext,
    parentSpanContext: undefined,
    startTime: [0, 0],
    endTime: [1, 0],
    status: { code: SpanStatusCode.UNSET },
    attributes: {},
    links: [],
    events: [],
    duration: [1, 0],
    ended: true,
    resource: {} as ReadableSpan['resource'],
    instrumentationScope: { name: 'test' },
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
    ...overrides,
  } as ReadableSpan;
}

function exportOne(input: ReadableSpan): ReadableSpan {
  const exported: ReadableSpan[] = [];
  const delegate: SpanExporter = {
    export(spans, done: (result: ExportResult) => void) {
      exported.push(...spans);
      done({ code: 0 });
    },
    shutdown: () => Promise.resolve(),
  };
  new SanitizingSpanExporter(delegate).export([input], () => undefined);
  return exported[0]!;
}

describe('attribute policy', () => {
  it('keeps allowlisted keys with conforming values and drops everything else', () => {
    expect(
      sanitizeAttributes({
        'http.request.method': 'POST',
        'http.request.method_original': MARKER,
        'http.route': '/api/v1/checkouts/:checkoutId',
        'http.response.status_code': 201,
        'url.full': `https://api.test/x?q=${MARKER}`,
        'url.path': `/api/v1/stores/${MARKER}`,
        'user_agent.original': MARKER,
        'client.address': '10.0.0.1',
        'db.user': 'orderflow',
        'orderflow.checkout.outcome': 'created',
        'orderflow.checkout.id': '3fa85f64-5717-4562-b3fc-2c963f66afa6',
        'orderflow.customer.email': 'customer@example.com',
        'orderflow.note': MARKER_WITH_SPACES,
        'bullmq.job.failed.reason': MARKER,
      }),
    ).toEqual({
      'http.request.method': 'POST',
      'http.route': '/api/v1/checkouts/:checkoutId',
      'http.response.status_code': 201,
      'orderflow.checkout.outcome': 'created',
      'orderflow.checkout.id': '3fa85f64-5717-4562-b3fc-2c963f66afa6',
    });
  });

  it('rejects concrete or encoded paths where a route template is expected', () => {
    for (const route of [
      `/api/v1/stores/${MARKER}?token=x`,
      '/api/v1/stores/%2Fsecret%40mail',
      'api/v1/no-leading-slash',
      '//double/slash',
    ]) {
      expect(sanitizeAttributes({ 'http.route': route })).toEqual({});
    }
    expect(sanitizeAttributes({ 'http.route': '(unrouted)' })).toEqual({
      'http.route': '(unrouted)',
    });
  });

  it('collapses non-conforming classifications instead of exporting them', () => {
    expect(
      sanitizeAttributes({
        'error.type': `duplicate key ${MARKER}`,
        'exception.type': 'QueryFailedError',
        'exception.message': MARKER,
      }),
    ).toEqual({ 'error.type': '_OTHER', 'exception.type': 'QueryFailedError' });
  });

  it('replaces SQL with a literal-free summary', () => {
    expect(
      sanitizeAttributes({
        'db.system.name': 'postgresql',
        'db.query.text': `select * from "payments" where note = '${MARKER}'`,
      }),
    ).toEqual({
      'db.system.name': 'postgresql',
      'db.query.summary': 'SELECT payments',
    });
    expect(summarizeSql('INSERT INTO outbox_events (id) VALUES ($1)')).toBe(
      'INSERT outbox_events',
    );
  });

  it('rejects application keys that look like credential or free-text carriers', () => {
    expect(isAllowedAttributeKey('orderflow.payment.outcome')).toBe(true);
    expect(isAllowedAttributeKey('orderflow.webhook.signature')).toBe(false);
    expect(isAllowedAttributeKey('orderflow.request.body')).toBe(false);
    expect(isAllowedAttributeKey('orderflow.provider.message')).toBe(false);
  });

  it('classifies errors without their messages', () => {
    expect(
      classifyError(
        Object.assign(new Error(`connect failed ${MARKER}`), {
          code: 'ECONNREFUSED',
        }),
      ),
    ).toBe('ECONNREFUSED');
    expect(classifyError(new TypeError(MARKER))).toBe('TypeError');
    expect(classifyError(MARKER)).toBe('unknown_error');
  });

  it('keeps regex redaction as defence in depth for log bodies', () => {
    expect(redactSensitiveText('mail customer@example.com')).toBe(
      'mail [redacted-email]',
    );
  });
});

describe('library-produced spans', () => {
  it('strips PostgreSQL driver error text from status, events and attributes', () => {
    const pgError = `duplicate key value violates unique constraint "user_email_key" Key (email)=(${MARKER}@example.com) already exists.`;
    const result = exportOne(
      span({
        name: 'pg.query:INSERT order_flow',
        kind: SpanKind.CLIENT,
        status: { code: SpanStatusCode.ERROR, message: pgError },
        attributes: {
          'db.system.name': 'postgresql',
          'db.query.text': `INSERT INTO "user" (email) VALUES ('${MARKER}')`,
          'db.response.status_code': '23505',
          'error.type': '23505',
        },
        events: [
          {
            name: 'exception',
            time: [0, 1],
            attributes: {
              'exception.type': 'DatabaseError',
              'exception.message': pgError,
              'exception.stacktrace': `at ${MARKER}`,
            },
          },
        ],
      }),
    );
    expect(result.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(result.attributes).toEqual({
      'db.system.name': 'postgresql',
      'db.query.summary': 'INSERT user',
      'db.response.status_code': '23505',
      'error.type': '23505',
    });
    expect(result.events[0]?.attributes).toEqual({
      'exception.type': 'DatabaseError',
    });
    expect(JSON.stringify(result)).not.toContain(MARKER);
  });

  it('strips provider error responses from client spans', () => {
    const providerError = `{"error":{"message":"No such payment_intent: '${MARKER}'","type":"invalid_request_error"}}`;
    const result = exportOne(
      span({
        name: 'POST',
        kind: SpanKind.CLIENT,
        status: { code: SpanStatusCode.ERROR, message: providerError },
        attributes: {
          'http.request.method': 'POST',
          'http.response.status_code': 404,
          'server.address': 'api.stripe.com',
          'url.full': `https://api.stripe.com/v1/payment_intents/${MARKER}`,
          'error.type': providerError,
        },
      }),
    );
    expect(result.attributes).toEqual({
      'http.request.method': 'POST',
      'http.response.status_code': 404,
      'server.address': 'api.stripe.com',
      'error.type': '_OTHER',
    });
    expect(JSON.stringify(result)).not.toContain(MARKER);
  });

  it('replaces span names that are not route-template shaped', () => {
    expect(sanitizeSpanName('GET /api/v1/stores/:slug')).toBe(
      'GET /api/v1/stores/:slug',
    );
    expect(sanitizeSpanName(`GET /api/v1/stores/x?token=${MARKER}`)).toBe(
      'span',
    );
    expect(sanitizeSpanName(`GET /x/%2F${MARKER}`)).toBe('span');
  });
});

describe('metric attribute values', () => {
  it('validates library-produced values, not only keys', () => {
    const processor = boundedAttributes([
      'http.request.method',
      'http.route',
      'http.response.status_code',
      'error.type',
      'db.operation.name',
    ]);
    expect(
      processor.process({
        'http.request.method': 'GET',
        'http.route': `/api/v1/stores/${MARKER}?x=1`,
        'http.response.status_code': 500,
        'error.type': `boom ${MARKER}`,
        'db.operation.name': `SELECT ${MARKER}`,
        'url.path': MARKER,
      }),
    ).toEqual({
      'http.request.method': 'GET',
      'http.response.status_code': 500,
      'error.type': '_OTHER',
    });
  });
});
