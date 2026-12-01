import {
  type AnyValue,
  context,
  type Logger,
  SeverityNumber,
} from '@opentelemetry/api';
import { isSensitiveKey, redactSensitiveText } from './telemetry.sanitizer.js';

type AnyValueMap = Record<string, AnyValue>;

const SEVERITY_BY_PINO_LEVEL: Record<number, [SeverityNumber, string]> = {
  10: [SeverityNumber.TRACE, 'TRACE'],
  20: [SeverityNumber.DEBUG, 'DEBUG'],
  30: [SeverityNumber.INFO, 'INFO'],
  40: [SeverityNumber.WARN, 'WARN'],
  50: [SeverityNumber.ERROR, 'ERROR'],
  60: [SeverityNumber.FATAL, 'FATAL'],
};

// Carried natively by the log record (body, timestamp, trace context) or noise.
const RESERVED_KEYS = new Set([
  'level',
  'time',
  'msg',
  'pid',
  'hostname',
  'trace_id',
  'span_id',
  'trace_flags',
  'req',
  'res',
  'err',
  // Duplicated by resource attributes (service.name, deployment.environment.name).
  'service',
  'environment',
]);

const MAX_ATTRIBUTES = 32;
const MAX_BODY_LENGTH = 2_048;

function scalar(value: unknown): string | number | boolean | undefined {
  if (typeof value === 'string') return redactSensitiveText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  return undefined;
}

function pick(
  target: AnyValueMap,
  prefix: string,
  source: unknown,
  keys: readonly string[],
): void {
  if (!source || typeof source !== 'object') return;
  for (const key of keys) {
    const value = scalar((source as Record<string, unknown>)[key]);
    if (value !== undefined) target[`${prefix}.${key}`] = value;
  }
}

/**
 * Converts an already serialized (and therefore already Pino-redacted) log
 * line into an OpenTelemetry log record. Runs synchronously inside the Pino
 * write, so `context.active()` is the caller's context and the record carries
 * the same trace/span IDs that the mixin wrote into the stdout line.
 */
export function createPinoLogBridge(logger: Logger): (line: string) => void {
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
    let count = 0;
    for (const [key, raw] of Object.entries(entry)) {
      if (count >= MAX_ATTRIBUTES) break;
      if (RESERVED_KEYS.has(key) || isSensitiveKey(key)) continue;
      const value = scalar(raw);
      if (value === undefined) continue;
      attributes[key] = value;
      count += 1;
    }
    pick(attributes, 'req', entry.req, ['method', 'url']);
    pick(attributes, 'res', entry.res, ['statusCode']);
    pick(attributes, 'err', entry.err, ['type', 'message', 'code']);

    logger.emit({
      timestamp: typeof entry.time === 'number' ? entry.time : Date.now(),
      severityNumber,
      severityText,
      body:
        typeof entry.msg === 'string'
          ? redactSensitiveText(entry.msg, MAX_BODY_LENGTH)
          : '',
      attributes,
      context: context.active(),
    });
  };
}
