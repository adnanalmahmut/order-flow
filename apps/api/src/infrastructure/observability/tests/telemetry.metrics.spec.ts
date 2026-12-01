import { metrics } from '@opentelemetry/api';
import {
  DataPointType,
  MeterProvider,
  MetricReader,
} from '@opentelemetry/sdk-metrics';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Metrics, trackCircuitState } from '../telemetry.metrics.js';

class Reader extends MetricReader {
  protected onForceFlush() {
    return Promise.resolve();
  }
  protected onShutdown() {
    return Promise.resolve();
  }
}

describe('metrics registry', () => {
  const reader = new Reader();

  beforeAll(() => {
    metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
  });

  afterAll(() => {
    metrics.disable();
  });

  async function points(name: string) {
    const { resourceMetrics } = await reader.collect();
    return resourceMetrics.scopeMetrics
      .flatMap((s) => s.metrics)
      .filter((m) => m.descriptor.name === name)
      .flatMap((m) =>
        m.dataPoints.map((p) => ({
          attributes: p.attributes,
          value:
            m.dataPointType === DataPointType.HISTOGRAM
              ? (p.value as { count: number }).count
              : (p.value as number),
        })),
      );
  }

  it('collapses unknown attribute values to "other"', async () => {
    Metrics.checkoutTransition('created');
    Metrics.checkoutTransition('3fa85f64-5717-4562-b3fc-2c963f66afa6' as never);
    Metrics.httpRequestStarted('BREW')();
    const transitions = await points('orderflow.checkout.transitions');
    expect(
      transitions
        .map((p) => String(p.attributes['orderflow.transition']))
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual(['created', 'other']);
    const active = await points('http.server.active_requests');
    expect(active[0]?.attributes['http.request.method']).toBe('other');
    expect(active[0]?.value).toBe(0);
  });

  it('distinguishes queue retries from final failures', async () => {
    Metrics.queueJobFinished('payment-processing', 'retried', 5);
    Metrics.queueJobFinished('payment-processing', 'failed', 5);
    const outcomes = await points('orderflow.queue.job.outcomes');
    expect(
      outcomes
        .map((p) => String(p.attributes['orderflow.queue.job_outcome']))
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual(['failed', 'retried']);
  });

  it('tracks circuit state, transitions, probes and open duration without touching the breaker', async () => {
    const tracker = trackCircuitState('simulated');
    tracker.onTransition('simulated', 'closed', 'open');
    let states = await points('orderflow.gateway.circuit.state');
    expect(
      states.find((p) => p.value === 1)?.attributes['orderflow.circuit.state'],
    ).toBe('open');

    tracker.onTransition('simulated', 'open', 'half_open');
    tracker.onTransition('simulated', 'half_open', 'closed');
    states = await points('orderflow.gateway.circuit.state');
    expect(
      states.find((p) => p.value === 1)?.attributes['orderflow.circuit.state'],
    ).toBe('closed');
    expect(await points('orderflow.gateway.circuit.transitions')).toHaveLength(
      3,
    );
    const probes = await points('orderflow.gateway.circuit.probes');
    expect(probes[0]?.attributes['orderflow.outcome']).toBe('success');
    expect(
      (await points('orderflow.gateway.circuit.open.duration'))[0]?.value,
    ).toBe(1);
  });
});
