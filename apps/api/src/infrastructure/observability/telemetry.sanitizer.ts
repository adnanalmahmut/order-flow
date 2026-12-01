import type { Attributes, AttributeValue, Link } from '@opentelemetry/api';
import type { ExportResult } from '@opentelemetry/core';
import type {
  ReadableSpan,
  SpanExporter,
  TimedEvent,
} from '@opentelemetry/sdk-trace';

/*
 * Telemetry attribute policy (docs/observability/telemetry-security.md).
 *
 * Privacy is enforced structurally, not by guessing which strings look like
 * secrets: every exported key is on an allowlist, and every string value must
 * match the shape declared for that key (bounded token, identifier, route
 * template, host, SQL summary). Values that do not fit are dropped, so free
 * text such as exception messages, provider responses, SQL parameters, raw
 * paths or user input never leaves the process. Regex redaction only remains
 * as defence in depth for the few log bodies that are exported.
 */

/** Bounded classification token: codes, enum values, names, operations. */
const TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;
/** Opaque identifiers: UUIDs, job IDs (`del--<uuid>--g2`), request IDs. */
const IDENTIFIER = /^[A-Za-z0-9_.:-]{1,128}$/;
/** Framework route templates only; never a concrete path or query string. */
const ROUTE = /^\/[A-Za-z0-9_\-/:.{}*]{0,200}$/;
const HOST = /^[A-Za-z0-9.-]{1,253}$/;
const SQL_SUMMARY = /^[A-Z]{1,20}( [a-z_][a-z0-9_]{0,62})?$/;
/** Span names: method + route template, instrumentation operation names. */
const SPAN_NAME = /^[A-Za-z0-9 _.:/{}*()-]{1,128}$/;

/** Route label for requests that never matched a route (404 or rejected before routing). */
export const UNROUTED = '(unrouted)';
/** Replacement for a classification value that does not fit its shape. */
export const OTHER = '_OTHER';

type ValueKind =
  | 'token'
  | 'classification'
  | 'identifier'
  | 'route'
  | 'host'
  | 'summary'
  | 'number'
  | 'boolean';

const ATTRIBUTE_POLICY: ReadonlyMap<string, ValueKind> = new Map<
  string,
  ValueKind
>([
  // HTTP. Raw URLs, paths, query strings, headers, client addresses, user
  // agents and the original (user-supplied) method are intentionally absent.
  ['http.request.method', 'classification'],
  ['http.response.status_code', 'number'],
  ['http.route', 'route'],
  ['http.method', 'classification'],
  ['http.status_code', 'number'],
  ['http.scheme', 'token'],
  ['http.flavor', 'token'],
  ['url.scheme', 'token'],
  ['server.address', 'host'],
  ['server.port', 'number'],
  ['network.protocol.name', 'token'],
  ['network.protocol.version', 'token'],
  ['network.transport', 'token'],
  ['net.peer.name', 'host'],
  ['net.peer.port', 'number'],
  ['net.host.port', 'number'],
  // Errors: classifications only. exception.message/stacktrace are never exported.
  ['error.type', 'classification'],
  ['exception.type', 'classification'],
  ['exception.escaped', 'boolean'],
  // Databases: summaries only.
  ['db.system', 'token'],
  ['db.system.name', 'token'],
  ['db.namespace', 'token'],
  ['db.name', 'token'],
  ['db.operation', 'token'],
  ['db.operation.name', 'token'],
  ['db.collection.name', 'token'],
  ['db.sql.table', 'token'],
  ['db.query.summary', 'summary'],
  ['db.response.status_code', 'token'],
  ['db.client.connection.state', 'token'],
  // Messaging / BullMQ (failure reasons and job data are free text: excluded).
  ['messaging.system', 'token'],
  ['messaging.operation', 'token'],
  ['messaging.operation.name', 'token'],
  ['messaging.operation.type', 'token'],
  ['messaging.destination.name', 'token'],
  ['messaging.message.id', 'identifier'],
  ['messaging.batch.message_count', 'number'],
  ['bullmq.queue.name', 'token'],
  ['bullmq.queue.operation', 'token'],
  ['bullmq.job.name', 'token'],
  ['bullmq.job.id', 'identifier'],
  ['bullmq.job.attempts.made', 'number'],
  ['bullmq.job.attempts.started', 'number'],
  ['bullmq.job.delay', 'number'],
  ['bullmq.worker.name', 'token'],
  ['bullmq.worker.concurrency', 'number'],
]);

/** Application-owned attributes are bounded by construction in the registry. */
const APPLICATION_PREFIX = 'orderflow.';

/** Defence in depth for application keys that sound like credential carriers. */
const SENSITIVE_KEY_PATTERN =
  /(pass(word)?|secret|token|cookie|authori[sz]ation|signature|api[-_]?key|session|card|cvc|cvv|iban|email|e-mail|phone|dsn|connection[-_]?string|database[-_]?url|redis[-_]?url|statement|query\.text|body|payload|headers?|params?|args|message)/i;

function applicationKind(key: string): ValueKind | undefined {
  const suffix = key.slice(APPLICATION_PREFIX.length);
  if (SENSITIVE_KEY_PATTERN.test(suffix)) return undefined;
  return /(^|[._])id$/.test(suffix) ? 'identifier' : 'token';
}

export function attributeKind(key: string): ValueKind | undefined {
  return (
    ATTRIBUTE_POLICY.get(key) ??
    (key.startsWith(APPLICATION_PREFIX) ? applicationKind(key) : undefined)
  );
}

export function isAllowedAttributeKey(key: string): boolean {
  return attributeKind(key) !== undefined;
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

type ExportableValue = string | number | boolean;

/** Validates one value against its declared shape; undefined drops it. */
export function conformValue(
  kind: ValueKind,
  value: unknown,
): ExportableValue | undefined {
  switch (kind) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
        ? value
        : undefined;
    case 'boolean':
      return typeof value === 'boolean' ? value : undefined;
    case 'classification':
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      return typeof value === 'string'
        ? TOKEN.test(value)
          ? value
          : OTHER
        : undefined;
    case 'route':
      if (value === UNROUTED) return value;
      return typeof value === 'string' &&
        ROUTE.test(value) &&
        !value.includes('//')
        ? value
        : undefined;
    default: {
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value === 'boolean') return value;
      if (typeof value !== 'string') return undefined;
      const pattern =
        kind === 'identifier'
          ? IDENTIFIER
          : kind === 'host'
            ? HOST
            : kind === 'summary'
              ? SQL_SUMMARY
              : TOKEN;
      return pattern.test(value) ? value : undefined;
    }
  }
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
    if (value === undefined || value === null) continue;
    if (
      (key === 'db.statement' || key === 'db.query.text') &&
      typeof value === 'string'
    ) {
      if (attributes['db.query.summary'] === undefined) {
        const summary = conformValue('summary', summarizeSql(value));
        if (summary !== undefined) result['db.query.summary'] = summary;
      }
      continue;
    }
    const kind = attributeKind(key);
    if (!kind) continue;
    const conformed = conformValue(kind, value as AttributeValue);
    if (conformed !== undefined) result[key] = conformed;
  }
  return result;
}

/**
 * Bounded classification of an error: a code-defined code or class name.
 * The message is deliberately not returned; it may carry user input,
 * provider responses or SQL parameter values.
 */
export function classifyError(error: unknown): string {
  if (error instanceof Error) {
    const code =
      'code' in error && typeof error.code === 'string' ? error.code : null;
    const candidate =
      code && /^[A-Z0-9_]{1,64}$/.test(code) ? code : error.name;
    return TOKEN.test(candidate) ? candidate : OTHER;
  }
  return 'unknown_error';
}

const EXPORTED_EVENT_NAMES = new Set([
  'exception',
  'db.transaction.retry',
  'queue.job.coalesced',
  'payment.gateway.circuit_rejected',
]);

function sanitizeEvent(event: TimedEvent): TimedEvent {
  return {
    name: EXPORTED_EVENT_NAMES.has(event.name)
      ? event.name
      : TOKEN.test(event.name)
        ? event.name
        : 'event',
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

export function sanitizeSpanName(name: string): string {
  return SPAN_NAME.test(name) && !name.includes('?') ? name : 'span';
}

export function sanitizeSpan(span: ReadableSpan): ReadableSpan {
  return {
    name: sanitizeSpanName(span.name),
    kind: span.kind,
    spanContext: () => span.spanContext(),
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    // Status messages are library-produced free text (driver errors,
    // provider responses); only the status code is exported.
    status: { code: span.status.code },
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

// --- Text redaction (defence in depth for exported log bodies and stderr) ----

const MAX_STRING_LENGTH = 256;

const TEXT_REDACTIONS: ReadonlyArray<[RegExp, string]> = [
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]*:[^\s/@]*@[^\s]*/gi, '[redacted-url]'],
  [/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '[redacted-credential]'],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/g, '[redacted-key]'],
  [/\bwhsec_[A-Za-z0-9]{8,}/g, '[redacted-key]'],
  [/\b[a-z]{2,4}_[A-Za-z0-9]+_secret_[A-Za-z0-9]+/g, '[redacted-secret]'],
  [/\bt=\d+,v1=[a-f0-9]{16,}/gi, '[redacted-signature]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]'],
  [/\b(?:\d[ -]?){12,18}\d\b/g, '[redacted-number]'],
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
