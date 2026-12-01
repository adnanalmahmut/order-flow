import type { Attributes, AttributeValue, Link } from '@opentelemetry/api';
import type { ExportResult } from '@opentelemetry/core';
import type {
  ReadableSpan,
  SpanExporter,
  TimedEvent,
} from '@opentelemetry/sdk-trace';

/**
 * Telemetry attribute policy. Exporters only ever see attributes on this
 * allowlist; everything else is dropped in-process so privacy never depends on
 * downstream Collector redaction. See docs/observability/telemetry-security.md.
 */
const ALLOWED_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set([
  // HTTP (stable + legacy semantic conventions). Raw URLs, paths, query
  // strings, headers, client addresses and user agents are intentionally absent.
  'http.request.method',
  'http.request.method_original',
  'http.response.status_code',
  'http.route',
  'http.method',
  'http.status_code',
  'http.scheme',
  'http.flavor',
  'url.scheme',
  'server.address',
  'server.port',
  'network.protocol.name',
  'network.protocol.version',
  'network.transport',
  'net.peer.name',
  'net.peer.port',
  'net.host.port',
  // Errors: type is a bounded classification; message is sanitized separately.
  'error.type',
  'exception.type',
  'exception.message',
  'exception.escaped',
  // Databases: summaries only, never statements, parameters or credentials.
  'db.system',
  'db.system.name',
  'db.namespace',
  'db.name',
  'db.operation',
  'db.operation.name',
  'db.collection.name',
  'db.sql.table',
  'db.query.summary',
  'db.response.status_code',
  'db.client.connection.pool.name',
  'db.client.connection.state',
  'db.postgresql.idle.timeout.millis',
  'db.postgresql.max.client',
  // Messaging / BullMQ
  'messaging.system',
  'messaging.operation',
  'messaging.operation.name',
  'messaging.operation.type',
  'messaging.destination.name',
  'messaging.message.id',
  'messaging.batch.message_count',
  'messaging.consumer.group.name',
  'bullmq.queue.name',
  'bullmq.queue.operation',
  'bullmq.job.name',
  'bullmq.job.id',
  'bullmq.job.attempts.made',
  'bullmq.job.attempts.started',
  'bullmq.job.delay',
  'bullmq.job.failed.reason',
  'bullmq.job.finished.timestamp',
  'bullmq.job.processed.timestamp',
  'bullmq.worker.name',
  'bullmq.worker.concurrency',
  'bullmq.worker.do.not.wait.active',
  'bullmq.worker.force.close',
  'bullmq.worker.rate.limit',
  'bullmq.job.stalled',
  'bullmq.deduplication.key',
]);

/** Application-owned attributes are bounded by construction in the registry. */
const ALLOWED_ATTRIBUTE_PREFIXES: readonly string[] = ['orderflow.'];

const SENSITIVE_KEY_PATTERN =
  /(pass(word)?|secret|token|cookie|authori[sz]ation|signature|api[-_]?key|session|card|cvc|cvv|iban|email|e-mail|phone|dsn|connection[-_]?string|database[-_]?url|redis[-_]?url|statement|query\.text|body|payload|headers?|params?|args)/i;

const MAX_STRING_LENGTH = 256;

const TEXT_REDACTIONS: ReadonlyArray<[RegExp, string]> = [
  // URLs carrying credentials (postgres://user:pass@host, redis://:pass@host).
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]*:[^\s/@]*@[^\s]*/gi, '[redacted-url]'],
  [/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '[redacted-credential]'],
  // Stripe keys, webhook secrets and client secrets.
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/g, '[redacted-key]'],
  [/\bwhsec_[A-Za-z0-9]{8,}/g, '[redacted-key]'],
  [/\b[a-z]{2,4}_[A-Za-z0-9]+_secret_[A-Za-z0-9]+/g, '[redacted-secret]'],
  [/\bt=\d+,v1=[a-f0-9]{16,}/gi, '[redacted-signature]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]'],
  // Card-number-like digit runs (13-19 digits, optional separators).
  [/\b(?:\d[ -]?){12,18}\d\b/g, '[redacted-number]'],
  // Password reset / verification links with tokens in the query string.
  [/([?&](?:token|code|key|secret|signature)=)[^&\s]+/gi, '$1[redacted]'],
];

export function redactSensitiveText(
  value: string,
  maxLength = MAX_STRING_LENGTH,
): string {
  let result =
    value.length > maxLength * 4 ? value.slice(0, maxLength * 4) : value;
  for (const [pattern, replacement] of TEXT_REDACTIONS) {
    result = result.replace(pattern, replacement);
  }
  return result.length > maxLength
    ? `${result.slice(0, maxLength - 1)}…`
    : result;
}

export function isAllowedAttributeKey(key: string): boolean {
  if (ALLOWED_ATTRIBUTE_KEYS.has(key)) {
    return true;
  }
  if (!ALLOWED_ATTRIBUTE_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return false;
  }
  // Even application keys are rejected when they look like credential carriers.
  return !SENSITIVE_KEY_PATTERN.test(key.slice(key.indexOf('.') + 1));
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

type ExportableValue =
  string | number | boolean | Array<string | number | boolean>;

function sanitizeValue(value: AttributeValue): ExportableValue | undefined {
  if (typeof value === 'string') {
    return redactSensitiveText(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 16)
      .filter(
        (item): item is string | number | boolean =>
          typeof item === 'string' ||
          typeof item === 'number' ||
          typeof item === 'boolean',
      )
      .map((item) =>
        typeof item === 'string' ? redactSensitiveText(item) : item,
      );
  }
  return undefined;
}

/**
 * Reduces SQL text to "<OPERATION> <table>" so neither literals nor full
 * statement shapes leave the process.
 */
export function summarizeSql(statement: string): string {
  const normalized = statement.replace(/\s+/g, ' ').trim();
  const operation = /^\s*([A-Za-z]+)/.exec(normalized)?.[1]?.toUpperCase();
  if (!operation) {
    return 'UNKNOWN';
  }
  const target =
    /\b(?:from|into|update|join)\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i.exec(
      normalized,
    )?.[1];
  return target ? `${operation} ${target.toLowerCase()}` : operation;
}

export function sanitizeAttributes(
  attributes: Attributes | undefined,
): Attributes {
  const result: Attributes = {};
  if (!attributes) {
    return result;
  }
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === null) {
      continue;
    }
    if (
      (key === 'db.statement' || key === 'db.query.text') &&
      typeof value === 'string' &&
      result['db.query.summary'] === undefined &&
      attributes['db.query.summary'] === undefined
    ) {
      result['db.query.summary'] = summarizeSql(value);
      continue;
    }
    if (!isAllowedAttributeKey(key)) {
      continue;
    }
    const sanitized = sanitizeValue(value);
    if (sanitized !== undefined) {
      result[key] = sanitized;
    }
  }
  return result;
}

/** Bounded, credential-free description of an error for spans and logs. */
export function describeError(error: unknown): {
  type: string;
  message: string;
} {
  if (error instanceof Error) {
    const code =
      'code' in error && typeof error.code === 'string' ? error.code : null;
    return {
      type: code && /^[A-Z0-9_]{1,64}$/.test(code) ? code : error.name,
      message: redactSensitiveText(error.message),
    };
  }
  return { type: 'unknown_error', message: 'unknown_error' };
}

function sanitizeEvent(event: TimedEvent): TimedEvent {
  return {
    name: redactSensitiveText(event.name),
    time: event.time,
    attributes: sanitizeAttributes(event.attributes),
    droppedAttributesCount: event.droppedAttributesCount,
  };
}

function sanitizeLink(link: Link): Link {
  return {
    context: link.context,
    attributes: sanitizeAttributes(link.attributes),
    droppedAttributesCount: link.droppedAttributesCount,
  };
}

export function sanitizeSpan(span: ReadableSpan): ReadableSpan {
  return {
    name: redactSensitiveText(span.name),
    kind: span.kind,
    spanContext: () => span.spanContext(),
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    status: {
      code: span.status.code,
      ...(span.status.message !== undefined
        ? { message: redactSensitiveText(span.status.message) }
        : {}),
    },
    attributes: sanitizeAttributes(span.attributes),
    links: span.links.map(sanitizeLink),
    events: span.events.map(sanitizeEvent),
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}

/**
 * Enforces the attribute policy at the last in-process boundary before any
 * span leaves the runtime, regardless of which instrumentation produced it.
 */
export class SanitizingSpanExporter implements SpanExporter {
  constructor(private readonly delegate: SpanExporter) {}

  export(
    spans: ReadableSpan[],
    resultCallback: (result: ExportResult) => void,
  ): void {
    this.delegate.export(spans.map(sanitizeSpan), resultCallback);
  }

  shutdown(): Promise<void> {
    return this.delegate.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.delegate.forceFlush?.() ?? Promise.resolve();
  }
}
