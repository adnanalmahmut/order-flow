import { SpanKind, SpanStatusCode, TraceFlags } from '@opentelemetry/api';
import type { ExportResult } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';
import { describe, expect, it } from 'vitest';
import {
  describeError,
  isAllowedAttributeKey,
  redactSensitiveText,
  SanitizingSpanExporter,
  sanitizeAttributes,
  summarizeSql,
} from '../telemetry.sanitizer.js';

const SECRET_VALUES = [
  'postgres://orderflow:hunter2@db.internal:5432/orderflow',
  'redis://:local-redis-password@cache:6379',
  'Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature',
  'sk_live_51Habcdefghijklmnop',
  'whsec_abcdefghijklmnop',
  'pi_3Nabc_secret_xyz123456',
  't=1700000000,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd',
  'customer@example.com',
  '4242 4242 4242 4242',
  'https://app.test/reset-password?token=abcdef123456',
];

describe('telemetry attribute policy', () => {
  it('redacts credentials, payment data and PII from free text', () => {
    for (const secret of SECRET_VALUES) {
      const redacted = redactSensitiveText(`failure: ${secret} end`);
      expect(redacted).not.toContain(secret);
      expect(redacted).toContain('[redacted');
    }
  });

  it('bounds string length', () => {
    expect(redactSensitiveText('x'.repeat(1_000)).length).toBeLessThanOrEqual(
      256,
    );
  });

  it('keeps allowlisted keys and drops everything else', () => {
    const result = sanitizeAttributes({
      'http.request.method': 'POST',
      'http.route': '/api/v1/checkouts',
      'http.response.status_code': 201,
      'url.full': 'https://api.test/api/v1/checkouts?email=a@b.test',
      'url.path': '/api/v1/checkouts/7b0c',
      'url.query': 'token=abc',
      'user_agent.original': 'curl',
      'client.address': '10.0.0.1',
      'db.user': 'orderflow',
      'db.connection_string': SECRET_VALUES[0]!,
      'orderflow.checkout.outcome': 'created',
      'orderflow.customer.email': 'customer@example.com',
      'orderflow.auth.token': 'abc',
      'http.request.header.cookie': 'session=abc',
    });
    expect(result).toEqual({
      'http.request.method': 'POST',
      'http.route': '/api/v1/checkouts',
      'http.response.status_code': 201,
      'orderflow.checkout.outcome': 'created',
    });
  });

  it('replaces SQL statements with a literal-free summary', () => {
    const result = sanitizeAttributes({
      'db.system.name': 'postgresql',
      'db.query.text':
        'select * from "payments" where customer_email = \'a@b.test\' and id = $1',
    });
    expect(result).toEqual({
      'db.system.name': 'postgresql',
      'db.query.summary': 'SELECT payments',
    });
    expect(summarizeSql('INSERT INTO outbox_events (id) VALUES ($1)')).toBe(
      'INSERT outbox_events',
    );
    expect(summarizeSql('BEGIN')).toBe('BEGIN');
  });

  it('rejects application keys that look like credential carriers', () => {
    expect(isAllowedAttributeKey('orderflow.payment.outcome')).toBe(true);
    expect(isAllowedAttributeKey('orderflow.webhook.signature')).toBe(false);
    expect(isAllowedAttributeKey('orderflow.request.body')).toBe(false);
  });

  it('describes errors with a bounded type and redacted message', () => {
    const error = Object.assign(
      new Error('connect failed for postgres://u:p@h/db'),
      { code: 'ECONNREFUSED' },
    );
    expect(describeError(error)).toEqual({
      type: 'ECONNREFUSED',
      message: 'connect failed for [redacted-url]',
    });
    expect(describeError('boom')).toEqual({
      type: 'unknown_error',
      message: 'unknown_error',
    });
  });
});

describe('SanitizingSpanExporter', () => {
  it('sanitizes attributes, events, links and status before export', () => {
    const exported: ReadableSpan[] = [];
    const delegate: SpanExporter = {
      export(spans, done: (result: ExportResult) => void) {
        exported.push(...spans);
        done({ code: 0 });
      },
      shutdown: () => Promise.resolve(),
    };
    const spanContext = {
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      traceFlags: TraceFlags.SAMPLED,
    };
    const span = {
      name: 'POST /api/v1/checkouts',
      kind: SpanKind.SERVER,
      spanContext: () => spanContext,
      parentSpanContext: undefined,
      startTime: [0, 0],
      endTime: [1, 0],
      status: {
        code: SpanStatusCode.ERROR,
        message: 'card 4242424242424242 declined for customer@example.com',
      },
      attributes: { 'http.route': '/x', 'http.request.body': '{"a":1}' },
      links: [{ context: spanContext, attributes: { 'stripe.secret': 's' } }],
      events: [
        {
          name: 'exception',
          time: [0, 1],
          attributes: {
            'exception.type': 'Error',
            'exception.message': 'token=abc for customer@example.com',
            'exception.stacktrace': 'at secret (/app/x.ts:1:1)',
          },
        },
      ],
      duration: [1, 0],
      ended: true,
      resource: {} as ReadableSpan['resource'],
      instrumentationScope: { name: 'test' },
      droppedAttributesCount: 0,
      droppedEventsCount: 0,
      droppedLinksCount: 0,
    } as unknown as ReadableSpan;

    new SanitizingSpanExporter(delegate).export([span], () => undefined);

    const [result] = exported;
    expect(result?.attributes).toEqual({ 'http.route': '/x' });
    expect(result?.links[0]?.attributes).toEqual({});
    expect(result?.events[0]?.attributes).toEqual({
      'exception.type': 'Error',
      'exception.message': 'token=abc for [redacted-email]',
    });
    expect(result?.status.message).not.toContain('4242424242424242');
    expect(result?.status.message).not.toContain('customer@example.com');
    expect(result?.spanContext()).toBe(spanContext);
  });
});
