import type { DiagLogger } from '@opentelemetry/api';
import { redactSensitiveText } from './telemetry.sanitizer.js';

type DiagnosticWriter = (line: string) => void;

/**
 * Exporter outages can produce an error per batch; operators need to know the
 * pipeline is degraded, not receive thousands of identical lines. Writes go to
 * stderr directly so a failing log exporter can never feed back into itself.
 */
export class RateLimitedDiagnostics {
  private readonly windows = new Map<
    string,
    { openedAt: number; suppressed: number }
  >();

  constructor(
    private readonly service: string,
    private readonly windowMs: number,
    private readonly write: DiagnosticWriter = (line) =>
      process.stderr.write(`${line}\n`),
    private readonly now: () => number = Date.now,
  ) {}

  report(category: string, detail: unknown): void {
    const at = this.now();
    const window = this.windows.get(category);
    if (window && at - window.openedAt < this.windowMs) {
      window.suppressed += 1;
      return;
    }
    const suppressed = window?.suppressed ?? 0;
    this.windows.set(category, { openedAt: at, suppressed: 0 });
    // Bounded category map: categories are code-defined, but guard anyway.
    if (this.windows.size > 64) {
      const oldest = this.windows.keys().next().value;
      if (oldest !== undefined) this.windows.delete(oldest);
    }
    try {
      this.write(
        JSON.stringify({
          level: 40,
          time: at,
          service: this.service,
          event: 'telemetry_diagnostic',
          category,
          reason: describeDetail(detail),
          suppressedSinceLastReport: suppressed,
        }),
      );
    } catch {
      // Diagnostics must never affect the application.
    }
  }

  asDiagLogger(): DiagLogger {
    const report =
      (category: string) =>
      (message: string, ...args: unknown[]) =>
        this.report(category, args[0] instanceof Error ? args[0] : message);
    const ignore = () => undefined;
    return {
      error: report('sdk_error'),
      warn: report('sdk_warning'),
      info: ignore,
      debug: ignore,
      verbose: ignore,
    };
  }
}

function describeDetail(detail: unknown): string {
  if (detail instanceof Error) {
    return redactSensitiveText(`${detail.name}: ${detail.message}`);
  }
  if (typeof detail === 'string') {
    return redactSensitiveText(detail);
  }
  return 'unknown';
}
