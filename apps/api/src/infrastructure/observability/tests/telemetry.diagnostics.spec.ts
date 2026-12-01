import { describe, expect, it } from 'vitest';
import { RateLimitedDiagnostics } from '../telemetry.diagnostics.js';

describe('RateLimitedDiagnostics', () => {
  it('emits at most one line per category per window and counts suppressions', () => {
    const lines: string[] = [];
    let now = 0;
    const diagnostics = new RateLimitedDiagnostics(
      'orderflow-api',
      60_000,
      (line) => lines.push(line),
      () => now,
    );

    for (let i = 0; i < 100; i++) {
      diagnostics.report('export_failure', new Error('ECONNREFUSED'));
    }
    diagnostics.report('sdk_warning', 'other category');
    expect(lines).toHaveLength(2);

    now = 60_001;
    diagnostics.report('export_failure', new Error('ECONNREFUSED'));
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[2]!)).toMatchObject({
      event: 'telemetry_diagnostic',
      category: 'export_failure',
      suppressedSinceLastReport: 99,
    });
  });

  it('redacts credentials from diagnostic reasons and never throws', () => {
    const lines: string[] = [];
    const diagnostics = new RateLimitedDiagnostics('svc', 1, (line) =>
      lines.push(line),
    );
    diagnostics.report('x', new Error('failed postgres://u:secret@h/db'));
    expect(lines[0]).not.toContain('secret@');

    const throwing = new RateLimitedDiagnostics('svc', 1, () => {
      throw new Error('stderr closed');
    });
    expect(() => throwing.report('x', 'detail')).not.toThrow();
  });
});
