import type { MeterProvider } from '@opentelemetry/api';
import { TELEMETRY_SCOPE_NAME } from './telemetry.constants.js';

/**
 * Process CPU and resident memory using the semantic-convention names
 * (`process.cpu.time`, `process.memory.usage`). Node runtime internals
 * (event loop, heap, GC) come from instrumentation-runtime-node.
 */
export function registerProcessMetrics(provider: MeterProvider): void {
  const meter = provider.getMeter(TELEMETRY_SCOPE_NAME);
  meter
    .createObservableCounter('process.cpu.time', {
      description: 'Total CPU seconds consumed by the process.',
      unit: 's',
    })
    .addCallback((result) => {
      const usage = process.cpuUsage();
      result.observe(usage.user / 1e6, { 'cpu.mode': 'user' });
      result.observe(usage.system / 1e6, { 'cpu.mode': 'system' });
    });
  meter
    .createObservableUpDownCounter('process.memory.usage', {
      description: 'Resident set size of the process.',
      unit: 'By',
    })
    .addCallback((result) => {
      result.observe(process.memoryUsage.rss());
    });
}
