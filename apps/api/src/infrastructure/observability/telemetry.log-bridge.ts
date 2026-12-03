import {
  type AnyValue,
  context,
  type Logger,
  SeverityNumber,
} from '@opentelemetry/api';
import { getRPCMetadata, RPCType } from '@opentelemetry/core';
import {
  conformValue,
  OTHER,
  redactSensitiveText,
  UNROUTED,
} from './telemetry.sanitizer.js';

type AnyValueMap = Record<string, AnyValue>;
type FieldKind = 'token' | 'identifier' | 'number';

const SEVERITY_BY_PINO_LEVEL: Record<number, [SeverityNumber, string]> = {
  10: [SeverityNumber.TRACE, 'TRACE'],
  20: [SeverityNumber.DEBUG, 'DEBUG'],
  30: [SeverityNumber.INFO, 'INFO'],
  40: [SeverityNumber.WARN, 'WARN'],
  50: [SeverityNumber.ERROR, 'ERROR'],
  60: [SeverityNumber.FATAL, 'FATAL'],
};

/**
 * Explicit allowlist of exported log fields and the shape each value must
 * have. Everything else in the Pino line (request/response objects, error
 * messages, stack traces, free-text reasons, user identifiers) stays on stdout
 * only. A string that does not fit its shape is dropped, so e.g. a `reason`
 * holding an exception message is never exported while `reason: "timeout"` is.
 */
const EXPORTED_FIELDS: ReadonlyMap<string, FieldKind> = new Map<
  string,
  FieldKind
>([
  ['event', 'token'],
  ['context', 'token'],
  ['outcome', 'token'],
  ['code', 'token'],
  ['errorCode', 'token'],
  ['reason', 'token'],
  ['consumer', 'token'],
  ['queue', 'token'],
  ['loop', 'token'],
  ['source', 'token'],
  ['signal', 'token'],
  ['provider', 'token'],
  ['from', 'token'],
  ['to', 'token'],
  ['role', 'token'],
  ['status', 'token'],
  ['jobName', 'token'],
  ['eventType', 'token'],
  // Correlation identifiers (opaque UUIDs / bounded request IDs).
  ['requestId', 'identifier'],
  ['deliveryId', 'identifier'],
  ['eventId', 'identifier'],
  ['checkoutId', 'identifier'],
  ['paymentId', 'identifier'],
  ['operationId', 'identifier'],
  ['refundId', 'identifier'],
  ['jobId', 'identifier'],
  ['providerEventRecordId', 'identifier'],
  // Measurements.
  ['responseTime', 'number'],
  ['durationMs', 'number'],
  ['count', 'number'],
  ['attempts', 'number'],
  ['attemptCount', 'number'],
  ['generation', 'number'],
  ['previousGeneration', 'number'],
  ['newGeneration', 'number'],
  ['storeCount', 'number'],
]);

/**
 * Bodies of structured application logs (those with an `event`) and of
 * framework/pino-http lines are code-defined constants. Other bodies, notably
 * framework error lines that embed exception messages, are not exported.
 */
const CONSTANT_BODY_CONTEXTS = new Set([
  'NestFactory',
  'NestApplication',
  'InstanceLoader',
  'RoutesResolver',
  'RouterExplorer',
]);
const PINO_HTTP_BODIES = new Set([
  'request completed',
  'request errored',
  'request aborted',
]);
const MAX_BODY_LENGTH = 512;

function exportedBody(entry: Record<string, unknown>): string {
  const msg = typeof entry.msg === 'string' ? entry.msg : '';
  const constant =
    typeof entry.event === 'string' ||
    (typeof entry.context === 'string' &&
      CONSTANT_BODY_CONTEXTS.has(entry.context)) ||
    (entry.req !== undefined && PINO_HTTP_BODIES.has(msg));
  return constant ? redactSensitiveText(msg, MAX_BODY_LENGTH) : '';
}

function field(
  target: AnyValueMap,
  key: string,
  kind: FieldKind,
  raw: unknown,
) {
  const value = conformValue(kind, raw);
  if (value !== undefined) target[key] = value;
}

/** Route template from the active request context, or the unrouted class. */
function activeRoute(): string | undefined {
  const metadata = getRPCMetadata(context.active());
  if (metadata?.type !== RPCType.HTTP) return undefined;
  return conformValue('route', metadata.route ?? UNROUTED) as
    string | undefined;
}

/**
 * Converts an already serialized (and therefore already Pino-redacted) log
 * line into an OpenTelemetry log record. Runs synchronously inside the Pino
 * write, so `context.active()` is the caller's context and the record carries
 * the same trace/span IDs that the mixin wrote into the stdout line.
 */
export function createPinoLogBridge(
  logger: Logger,
  strict = false,
): (line: string) => void {
  return (line: string) => {
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const [severityNumber, severityText] = SEVERITY_BY_PINO_LEVEL[
      Number(entry.level)
    ] ?? [SeverityNumber.UNSPECIFIED, 'UNSPECIFIED'];

    const attributes: AnyValueMap = {};
    if (!strict) {
      for (const [key, kind] of EXPORTED_FIELDS) {
        if (key in entry) field(attributes, key, kind, entry[key]);
      }
    }

    const req = entry.req as Record<string, unknown> | undefined;
    const res = entry.res as Record<string, unknown> | undefined;
    const err = entry.err as Record<string, unknown> | undefined;
    if (!strict && req && typeof req === 'object') {
      // The raw URL is never exported: only the matched route template.
      const method = conformValue('classification', req.method);
      if (method !== undefined) attributes['http.request.method'] = method;
      const route = activeRoute();
      if (route !== undefined) attributes['http.route'] = route;
    }
    if (res && typeof res === 'object') {
      field(attributes, 'http.response.status_code', 'number', res.statusCode);
    }
    if (!strict && err && typeof err === 'object') {
      // Error class and code only; messages and stacks stay on stdout.
      attributes['error.type'] =
        (conformValue('token', err.code) as string | undefined) ??
        (conformValue('token', err.type) as string | undefined) ??
        OTHER;
    }

    const message = typeof entry.msg === 'string' ? entry.msg : '';
    const body = strict
      ? req && PINO_HTTP_BODIES.has(message)
        ? message
        : 'OrderFlow application event'
      : exportedBody(entry);
    logger.emit({
      timestamp: typeof entry.time === 'number' ? entry.time : Date.now(),
      severityNumber,
      severityText,
      body,
      attributes,
      context: context.active(),
    });
  };
}
