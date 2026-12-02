import {
  type Attributes,
  type Counter,
  type Histogram,
  type Meter,
  type MeterProvider,
  metrics,
  type ObservableGauge,
  type ObservableResult,
  type UpDownCounter,
  ValueType,
} from '@opentelemetry/api';
import { TELEMETRY_SCOPE_NAME } from './telemetry.constants.js';

/*
 * Central registry for application-owned metrics. Every instrument, unit and
 * allowed attribute value set lives here so labels stay bounded: callers pass
 * typed literals, and unknown values collapse to "other" at runtime. Entity
 * identifiers are never metric attributes.
 *
 * Library-provided families are reused instead of duplicated:
 *   http.server.request.duration         instrumentation-http (route-normalized)
 *   db.client.operation.duration         instrumentation-pg (postgresql) and
 *                                         node-redis native metrics (redis)
 *   db.client.connection.count/.max/.pending_requests   instrumentation-pg
 *   redis.client.errors                  node-redis native metrics
 *   nodejs.eventloop.*, v8js.*           instrumentation-runtime-node
 */

/** Seconds; queue/job/loop durations span milliseconds to minutes. */
export const WORK_DURATION_BUCKETS_SECONDS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120,
];

export const POOL_ACQUIRE_BUCKETS_SECONDS = [
  0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5,
];

const QUEUES = ['commerce-events', 'checkout-processing', 'payment-processing'];
const WORKER_LOOPS = [
  'outbox_relay',
  'outbox_repair',
  'checkout_repair',
  'payment_scheduler',
  'backlog_observer',
  'queue_observer',
];

function bounded(value: string, allowed: readonly string[]): string {
  return allowed.includes(value) ? value : 'other';
}

export type CheckoutTransition =
  'created' | 'confirmed' | 'cancelled' | 'expired';
export type InventoryOutcome =
  'reserved' | 'rejected' | 'released' | 'consumed';
export type PaymentTransition =
  | 'created'
  | 'intent_created'
  | 'captured'
  | 'cancelled'
  | 'applied'
  | 'application_rejected'
  | 'review_required';
export type PaymentReconciliationOutcome =
  'progressed' | 'unchanged' | 'failed';
export type RefundTransition = 'requested' | 'succeeded' | 'failed';
export type GatewayOutcome =
  'success' | 'timeout' | 'failure' | 'circuit_rejected';
export type MessagingEvent =
  | 'enqueued'
  | 'dispatched'
  | 'dispatch_failed'
  | 'processed'
  | 'duplicate'
  | 'stale'
  | 'retry_scheduled'
  | 'rescheduled'
  | 'dead_lettered'
  | 'replayed'
  | 'repaired';
export type QueueJobOutcome = 'completed' | 'failed' | 'retried';
export type CircuitState = 'closed' | 'open' | 'half_open';

const CHECKOUT_TRANSITIONS = ['created', 'confirmed', 'cancelled', 'expired'];
const INVENTORY_OUTCOMES = ['reserved', 'rejected', 'released', 'consumed'];
const PAYMENT_TRANSITIONS = [
  'created',
  'intent_created',
  'captured',
  'cancelled',
  'applied',
  'application_rejected',
  'review_required',
];
const REFUND_TRANSITIONS = ['requested', 'succeeded', 'failed'];
const GATEWAY_OUTCOMES = ['success', 'timeout', 'failure', 'circuit_rejected'];
const MESSAGING_EVENTS = [
  'enqueued',
  'dispatched',
  'dispatch_failed',
  'processed',
  'duplicate',
  'stale',
  'retry_scheduled',
  'rescheduled',
  'dead_lettered',
  'replayed',
  'repaired',
];
const OUTBOX_CONSUMERS = [
  'none',
  'checkout.expiration',
  'payments.checkout_lifecycle',
];
const PROVIDERS = ['disabled', 'simulated', 'stripe_test'];
const CIRCUIT_STATES: CircuitState[] = ['closed', 'open', 'half_open'];
const HTTP_METHODS = [
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
];

interface Instruments {
  httpActiveRequests: UpDownCounter;
  dbPoolAcquireDuration: Histogram;
  dbTransactionRetries: Counter;
  dbTransactionFailures: Counter;
  redisConnectionErrors: Counter;
  queueEnqueueDuration: Histogram;
  queueJobDuration: Histogram;
  queueJobOutcomes: Counter;
  queueJobStalled: Counter;
  queueWorkerActiveJobs: UpDownCounter;
  workerLoopDuration: Histogram;
  workerLoopFailures: Counter;
  checkoutTransitions: Counter;
  inventoryOutcomes: Counter;
  paymentTransitions: Counter;
  paymentReconciliations: Counter;
  paymentEventsEscalated: Counter;
  refundTransitions: Counter;
  gatewayCalls: Counter;
  gatewayCallDuration: Histogram;
  messagingEvents: Counter;
  outboxEarlyDispatches: Counter;
  outboxDispatchLatency: Histogram;
  outboxDispatchRecoveryLatency: Histogram;
  outboxEndToEndLatency: Histogram;
  checkoutExpirationLateness: Histogram;
  circuitTransitions: Counter;
  circuitRejections: Counter;
  circuitProbes: Counter;
  circuitOpenDuration: Histogram;
  backlogObservationErrors: Counter;
  backlogObservationDuration: Histogram;
}

function createInstruments(meter: Meter): Instruments {
  const workHistogram = (name: string, description: string) =>
    meter.createHistogram(name, {
      description,
      unit: 's',
      valueType: ValueType.DOUBLE,
      advice: { explicitBucketBoundaries: WORK_DURATION_BUCKETS_SECONDS },
    });
  return {
    httpActiveRequests: meter.createUpDownCounter(
      'http.server.active_requests',
      { description: 'In-flight HTTP server requests.', unit: '{request}' },
    ),
    dbPoolAcquireDuration: meter.createHistogram(
      'orderflow.db.pool.acquire.duration',
      {
        description: 'Time to acquire a PostgreSQL pool connection.',
        unit: 's',
        advice: { explicitBucketBoundaries: POOL_ACQUIRE_BUCKETS_SECONDS },
      },
    ),
    dbTransactionRetries: meter.createCounter(
      'orderflow.db.transaction.retries',
      {
        description: 'Transaction attempts retried after 40001/40P01.',
        unit: '{retry}',
      },
    ),
    dbTransactionFailures: meter.createCounter(
      'orderflow.db.transaction.failures',
      {
        description: 'Transactions abandoned after exhausting retries.',
        unit: '{transaction}',
      },
    ),
    redisConnectionErrors: meter.createCounter(
      'orderflow.redis.connection.errors',
      { description: 'Redis client connection errors.', unit: '{error}' },
    ),
    queueEnqueueDuration: workHistogram(
      'orderflow.queue.enqueue.duration',
      'Duration of BullMQ enqueue operations against queue Redis.',
    ),
    queueJobDuration: workHistogram(
      'orderflow.queue.job.duration',
      'BullMQ job handler execution time per attempt.',
    ),
    queueJobOutcomes: meter.createCounter('orderflow.queue.job.outcomes', {
      description: 'BullMQ job attempt outcomes.',
      unit: '{job}',
    }),
    queueJobStalled: meter.createCounter('orderflow.queue.job.stalled', {
      description: 'BullMQ jobs detected as stalled.',
      unit: '{job}',
    }),
    queueWorkerActiveJobs: meter.createUpDownCounter(
      'orderflow.queue.worker.active_jobs',
      {
        description: 'Jobs currently executing in this worker.',
        unit: '{job}',
      },
    ),
    workerLoopDuration: workHistogram(
      'orderflow.worker.loop.duration',
      'Duration of worker repair, relay, scheduler and observer passes.',
    ),
    workerLoopFailures: meter.createCounter('orderflow.worker.loop.failures', {
      description: 'Worker loop passes that failed.',
      unit: '{pass}',
    }),
    checkoutTransitions: meter.createCounter('orderflow.checkout.transitions', {
      description: 'Committed checkout state transitions.',
      unit: '{transition}',
    }),
    inventoryOutcomes: meter.createCounter('orderflow.inventory.outcomes', {
      description:
        'Committed inventory reservations/releases/consumptions and rejected reservation attempts.',
      unit: '{operation}',
    }),
    paymentTransitions: meter.createCounter('orderflow.payment.transitions', {
      description: 'Committed payment transitions.',
      unit: '{transition}',
    }),
    paymentReconciliations: meter.createCounter(
      'orderflow.payment.reconciliations',
      {
        description: 'Payment reconciliation attempts by outcome.',
        unit: '{attempt}',
      },
    ),
    paymentEventsEscalated: meter.createCounter(
      'orderflow.payment.provider_events.escalated',
      {
        description:
          'Provider events escalated to review after exhausting their attempt budget.',
        unit: '{event}',
      },
    ),
    refundTransitions: meter.createCounter('orderflow.refund.transitions', {
      description: 'Committed refund transitions.',
      unit: '{transition}',
    }),
    gatewayCalls: meter.createCounter('orderflow.gateway.calls', {
      description: 'Payment provider call attempts by outcome.',
      unit: '{call}',
    }),
    gatewayCallDuration: workHistogram(
      'orderflow.gateway.call.duration',
      'Payment provider call duration (excluding circuit rejections).',
    ),
    outboxEarlyDispatches: meter.createCounter(
      'orderflow.outbox.early_dispatches',
      {
        description:
          'Future-scheduled outbox deliveries dispatched early as delayed queue jobs.',
        unit: '{delivery}',
      },
    ),
    outboxDispatchLatency: workHistogram(
      'orderflow.outbox.dispatch.latency',
      'Time from an eligible delivery becoming due to its first successful fenced dispatch.',
    ),
    outboxDispatchRecoveryLatency: workHistogram(
      'orderflow.outbox.dispatch_recovery.latency',
      'Time from retry or repair eligibility to successful fenced dispatch.',
    ),
    outboxEndToEndLatency: workHistogram(
      'orderflow.outbox.end_to_end.latency',
      'Time from durable outbox event publication to committed consumer completion for immediate deliveries.',
    ),
    checkoutExpirationLateness: workHistogram(
      'orderflow.checkout.expiration.lateness',
      'Time between a checkout reservation deadline and its committed expiration.',
    ),
    messagingEvents: meter.createCounter('orderflow.messaging.events', {
      description: 'Outbox/inbox delivery lifecycle events.',
      unit: '{event}',
    }),
    circuitTransitions: meter.createCounter(
      'orderflow.gateway.circuit.transitions',
      {
        description: 'Payment circuit breaker transitions.',
        unit: '{transition}',
      },
    ),
    circuitRejections: meter.createCounter(
      'orderflow.gateway.circuit.rejections',
      {
        description: 'Gateway calls rejected locally by the circuit breaker.',
        unit: '{call}',
      },
    ),
    circuitProbes: meter.createCounter('orderflow.gateway.circuit.probes', {
      description: 'Half-open probe outcomes.',
      unit: '{probe}',
    }),
    circuitOpenDuration: meter.createHistogram(
      'orderflow.gateway.circuit.open.duration',
      {
        description:
          'Time the circuit spent open before leaving the open state.',
        unit: 's',
        advice: { explicitBucketBoundaries: WORK_DURATION_BUCKETS_SECONDS },
      },
    ),
    backlogObservationErrors: meter.createCounter(
      'orderflow.backlog.observation.errors',
      {
        description: 'Failed durable backlog observations per source.',
        unit: '{error}',
      },
    ),
    backlogObservationDuration: workHistogram(
      'orderflow.backlog.observation.duration',
      'Duration of read-only durable backlog observations.',
    ),
  };
}

let cachedProvider: MeterProvider | null = null;
let cachedInstruments: Instruments | null = null;

/**
 * Instruments bound to the current global meter provider. Re-created if the
 * provider changes (tests); no-op instruments while telemetry is disabled.
 */
function instruments(): Instruments {
  const provider = metrics.getMeterProvider();
  if (!cachedInstruments || provider !== cachedProvider) {
    cachedProvider = provider;
    cachedInstruments = createInstruments(
      provider.getMeter(TELEMETRY_SCOPE_NAME),
    );
  }
  return cachedInstruments;
}

export function getMeter(): Meter {
  return metrics.getMeter(TELEMETRY_SCOPE_NAME);
}

/** Every recorder is fire-and-forget: telemetry must never throw into business code. */
function safely(work: () => void): void {
  try {
    work();
  } catch {
    // Ignored by design.
  }
}

const seconds = (ms: number) => Math.max(0, ms) / 1_000;

export const Metrics = {
  httpRequestStarted(method: string): () => void {
    const attributes = {
      'http.request.method': bounded(method.toUpperCase(), HTTP_METHODS),
    };
    safely(() => instruments().httpActiveRequests.add(1, attributes));
    let done = false;
    return () => {
      if (done) return;
      done = true;
      safely(() => instruments().httpActiveRequests.add(-1, attributes));
    };
  },

  dbPoolAcquired(role: string, durationMs: number, failed: boolean): void {
    safely(() =>
      instruments().dbPoolAcquireDuration.record(seconds(durationMs), {
        'orderflow.runtime.role': bounded(role, ['api', 'worker']),
        'orderflow.outcome': failed ? 'failure' : 'success',
      }),
    );
  },

  dbTransactionRetried(scope: string, reason: string): void {
    safely(() =>
      instruments().dbTransactionRetries.add(1, {
        'orderflow.db.scope': bounded(scope, [
          'checkout',
          'payments',
          'messaging',
          'serializable',
        ]),
        'orderflow.db.retry_reason': bounded(reason, [
          'serialization_failure',
          'deadlock',
        ]),
      }),
    );
  },

  dbTransactionExhausted(scope: string, reason: string): void {
    safely(() =>
      instruments().dbTransactionFailures.add(1, {
        'orderflow.db.scope': bounded(scope, [
          'checkout',
          'payments',
          'messaging',
          'serializable',
        ]),
        'orderflow.db.retry_reason': bounded(reason, [
          'serialization_failure',
          'deadlock',
        ]),
      }),
    );
  },

  redisConnectionError(role: 'queue' | 'application'): void {
    safely(() =>
      instruments().redisConnectionErrors.add(1, {
        'orderflow.redis.role': role,
      }),
    );
  },

  queueEnqueued(queue: string, durationMs: number, failed: boolean): void {
    safely(() =>
      instruments().queueEnqueueDuration.record(seconds(durationMs), {
        'messaging.destination.name': bounded(queue, QUEUES),
        'orderflow.outcome': failed ? 'failure' : 'success',
      }),
    );
  },

  queueJobStarted(queue: string): () => void {
    const attributes = { 'messaging.destination.name': bounded(queue, QUEUES) };
    safely(() => instruments().queueWorkerActiveJobs.add(1, attributes));
    return () =>
      safely(() => instruments().queueWorkerActiveJobs.add(-1, attributes));
  },

  queueJobFinished(
    queue: string,
    outcome: QueueJobOutcome,
    durationMs: number,
  ): void {
    const attributes = {
      'messaging.destination.name': bounded(queue, QUEUES),
      'orderflow.queue.job_outcome': outcome,
    };
    safely(() => {
      instruments().queueJobOutcomes.add(1, attributes);
      instruments().queueJobDuration.record(seconds(durationMs), attributes);
    });
  },

  queueJobStalled(queue: string): void {
    safely(() =>
      instruments().queueJobStalled.add(1, {
        'messaging.destination.name': bounded(queue, QUEUES),
      }),
    );
  },

  workerLoopCompleted(loop: string, durationMs: number, failed: boolean): void {
    const attributes = {
      'orderflow.worker.loop': bounded(loop, WORKER_LOOPS),
      'orderflow.outcome': failed ? 'failure' : 'success',
    };
    safely(() => {
      instruments().workerLoopDuration.record(seconds(durationMs), attributes);
      if (failed) {
        instruments().workerLoopFailures.add(1, {
          'orderflow.worker.loop': attributes['orderflow.worker.loop'],
        });
      }
    });
  },

  checkoutTransition(transition: CheckoutTransition): void {
    safely(() =>
      instruments().checkoutTransitions.add(1, {
        'orderflow.transition': bounded(transition, CHECKOUT_TRANSITIONS),
      }),
    );
  },

  inventoryOutcome(outcome: InventoryOutcome): void {
    safely(() =>
      instruments().inventoryOutcomes.add(1, {
        'orderflow.outcome': bounded(outcome, INVENTORY_OUTCOMES),
      }),
    );
  },

  paymentTransition(transition: PaymentTransition, provider: string): void {
    safely(() =>
      instruments().paymentTransitions.add(1, {
        'orderflow.transition': bounded(transition, PAYMENT_TRANSITIONS),
        'orderflow.payment.provider': bounded(provider, PROVIDERS),
      }),
    );
  },

  paymentReconciliation(outcome: PaymentReconciliationOutcome): void {
    safely(() =>
      instruments().paymentReconciliations.add(1, {
        'orderflow.outcome': bounded(outcome, [
          'progressed',
          'unchanged',
          'failed',
        ]),
      }),
    );
  },

  paymentEventEscalated(): void {
    safely(() => instruments().paymentEventsEscalated.add(1));
  },

  refundTransition(transition: RefundTransition): void {
    safely(() =>
      instruments().refundTransitions.add(1, {
        'orderflow.transition': bounded(transition, REFUND_TRANSITIONS),
      }),
    );
  },

  gatewayCall(
    provider: string,
    outcome: GatewayOutcome,
    durationMs: number | null,
  ): void {
    const attributes = {
      'orderflow.payment.provider': bounded(provider, PROVIDERS),
      'orderflow.gateway.outcome': bounded(outcome, GATEWAY_OUTCOMES),
    };
    safely(() => {
      instruments().gatewayCalls.add(1, attributes);
      if (durationMs !== null) {
        instruments().gatewayCallDuration.record(
          seconds(durationMs),
          attributes,
        );
      }
    });
  },

  messagingEvent(event: MessagingEvent, consumer?: string): void {
    safely(() =>
      instruments().messagingEvents.add(1, {
        'orderflow.messaging.event': bounded(event, MESSAGING_EVENTS),
        'orderflow.outbox.consumer': bounded(
          consumer ?? 'none',
          OUTBOX_CONSUMERS,
        ),
      }),
    );
  },

  outboxEarlyDispatched(consumer: string): void {
    safely(() =>
      instruments().outboxEarlyDispatches.add(1, {
        'orderflow.outbox.consumer': bounded(consumer, OUTBOX_CONSUMERS),
      }),
    );
  },

  outboxDispatched(latencyMs: number): void {
    safely(() =>
      instruments().outboxDispatchLatency.record(seconds(latencyMs)),
    );
  },

  outboxDispatchRecovered(latencyMs: number): void {
    safely(() =>
      instruments().outboxDispatchRecoveryLatency.record(seconds(latencyMs)),
    );
  },

  outboxProcessedEndToEnd(consumer: string, durationMs: number): void {
    safely(() =>
      instruments().outboxEndToEndLatency.record(seconds(durationMs), {
        'orderflow.outbox.consumer': bounded(consumer, OUTBOX_CONSUMERS),
      }),
    );
  },

  checkoutExpired(latenessMs: number): void {
    safely(() =>
      instruments().checkoutExpirationLateness.record(seconds(latenessMs)),
    );
  },

  circuitTransition(
    provider: string,
    from: CircuitState,
    to: CircuitState,
  ): void {
    const providerAttr = bounded(provider, PROVIDERS);
    safely(() => {
      instruments().circuitTransitions.add(1, {
        'orderflow.payment.provider': providerAttr,
        'orderflow.circuit.from': bounded(from, CIRCUIT_STATES),
        'orderflow.circuit.to': bounded(to, CIRCUIT_STATES),
      });
      if (from === 'half_open') {
        instruments().circuitProbes.add(1, {
          'orderflow.payment.provider': providerAttr,
          'orderflow.outcome': to === 'closed' ? 'success' : 'failure',
        });
      }
    });
  },

  circuitOpenElapsed(provider: string, durationMs: number): void {
    safely(() =>
      instruments().circuitOpenDuration.record(seconds(durationMs), {
        'orderflow.payment.provider': bounded(provider, PROVIDERS),
      }),
    );
  },

  circuitRejected(provider: string): void {
    safely(() =>
      instruments().circuitRejections.add(1, {
        'orderflow.payment.provider': bounded(provider, PROVIDERS),
      }),
    );
  },

  backlogObservation(
    source: string,
    durationMs: number,
    failed: boolean,
  ): void {
    const attributes = { 'orderflow.backlog.source': source };
    safely(() => {
      instruments().backlogObservationDuration.record(
        seconds(durationMs),
        attributes,
      );
      if (failed) instruments().backlogObservationErrors.add(1, attributes);
    });
  },
};

/**
 * Registers an observable gauge callback; returns an unregister function.
 * Callbacks must read cached snapshots only (no I/O at collection time).
 */
export function observeGauge(
  name: string,
  options: { description: string; unit: string },
  callback: (observe: (value: number, attributes?: Attributes) => void) => void,
): () => void {
  let gauge: ObservableGauge | null = null;
  const handler = (result: ObservableResult) =>
    safely(() =>
      callback((value, attributes) => result.observe(value, attributes)),
    );
  try {
    gauge = getMeter().createObservableGauge(name, options);
    gauge.addCallback(handler);
  } catch {
    return () => undefined;
  }
  return () => safely(() => gauge?.removeCallback(handler));
}

export { bounded as boundAttributeValue, CIRCUIT_STATES };

/**
 * Follows circuit breaker transitions reported through its existing
 * `onTransition` callback (the breaker itself is not modified). Exposes the
 * current state as a 0/1 gauge per state, counts transitions and probes, and
 * records how long the circuit stayed open.
 */
export function trackCircuitState(provider: string): {
  onTransition(provider: string, from: CircuitState, to: CircuitState): void;
} {
  let current: CircuitState = 'closed';
  let openedAt: number | null = null;
  observeGauge(
    'orderflow.gateway.circuit.state',
    {
      description: 'Payment circuit breaker state (1 = current state).',
      unit: '{state}',
    },
    (observe) => {
      for (const state of CIRCUIT_STATES) {
        observe(state === current ? 1 : 0, {
          'orderflow.payment.provider': bounded(provider, PROVIDERS),
          'orderflow.circuit.state': state,
        });
      }
    },
  );
  return {
    onTransition(transitionProvider, from, to) {
      current = to;
      Metrics.circuitTransition(transitionProvider, from, to);
      if (to === 'open') {
        openedAt = Date.now();
      } else if (from === 'open' && openedAt !== null) {
        Metrics.circuitOpenElapsed(transitionProvider, Date.now() - openedAt);
        openedAt = null;
      }
    },
  };
}
