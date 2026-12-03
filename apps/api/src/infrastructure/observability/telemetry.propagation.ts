import {
  type Context,
  type TextMapGetter,
  type TextMapPropagator,
  type TextMapSetter,
  trace,
} from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';

/**
 * Header names whose presence marks a request from an external system that
 * authenticates by signature. Such requests always start a new trace: a
 * caller-supplied `traceparent` must never be trusted as identity or parent.
 */
const UNTRUSTED_INBOUND_MARKERS = ['stripe-signature'];

/**
 * W3C trace context only (no baggage), refusing extraction from signed
 * third-party callbacks.
 */
export class OrderflowPropagator implements TextMapPropagator {
  private readonly delegate = new W3CTraceContextPropagator();

  constructor(private readonly stripTracestate = false) {}

  inject(context: Context, carrier: unknown, setter: TextMapSetter): void {
    this.delegate.inject(context, carrier, setter);
  }

  extract(context: Context, carrier: unknown, getter: TextMapGetter): Context {
    for (const marker of UNTRUSTED_INBOUND_MARKERS) {
      if (getter.get(carrier, marker) !== undefined) {
        return context;
      }
    }
    const extracted = this.delegate.extract(context, carrier, getter);
    const span = trace.getSpanContext(extracted);
    return this.stripTracestate && span?.traceState
      ? trace.setSpanContext(extracted, { ...span, traceState: undefined })
      : extracted;
  }

  fields(): string[] {
    return this.delegate.fields();
  }
}
