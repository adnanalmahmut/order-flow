import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { observabilityConfig, queueConfig } from './config/index.js';
import { getTelemetryRuntime } from './infrastructure/observability/telemetry.bootstrap.js';
import {
  Metrics,
  observeGauge,
} from './infrastructure/observability/telemetry.metrics.js';
import { QueueProducerService } from './infrastructure/queue/queue-producer.service.js';
import { CheckoutFacade } from './modules/checkout/checkout.facade.js';
import { MessagingFacade } from './modules/messaging/messaging.facade.js';
import { PaymentsFacade } from './modules/payments/payments.facade.js';

interface BacklogPoint {
  name: string;
  value: number;
  attributes?: Record<string, string>;
}

interface SourceSnapshot {
  points: BacklogPoint[] | null;
  lastSuccessAtMs: number | null;
  lastAttemptOk: boolean;
  seq: number;
}

/** Sources every observer must report; a source that never succeeds is alertable. */
export const BACKLOG_SOURCES = [
  'outbox',
  'checkout',
  'payments',
  'invariants',
] as const;
type BacklogSource = (typeof BACKLOG_SOURCES)[number];

const BACKLOG_GAUGES: ReadonlyArray<{
  name: string;
  unit: string;
  description: string;
}> = [
  {
    name: 'orderflow.outbox.deliveries',
    unit: '{delivery}',
    description: 'Outbox deliveries by dispatch/repair eligibility state.',
  },
  {
    name: 'orderflow.outbox.eligible',
    unit: '{delivery}',
    description: 'Outbox deliveries the relay can claim now (state=due).',
  },
  {
    name: 'orderflow.outbox.oldest_eligible_age',
    unit: 's',
    description:
      'Time since the oldest due outbox delivery became claimable (0 when none).',
  },
  {
    name: 'orderflow.outbox.oldest_overdue_age',
    unit: 's',
    description:
      'Time since available_at of the oldest overdue unfinished outbox delivery, excluding future-scheduled deliveries (0 when none).',
  },
  {
    name: 'orderflow.outbox.oldest_expired_lease_age',
    unit: 's',
    description: 'Time since the oldest expired delivery lease (0 when none).',
  },
  {
    name: 'orderflow.outbox.dead_lettered',
    unit: '{delivery}',
    description: 'Unresolved dead-lettered outbox deliveries.',
  },
  {
    name: 'orderflow.checkout.expiration.overdue',
    unit: '{checkout}',
    description: 'Pending checkouts past their expiration deadline.',
  },
  {
    name: 'orderflow.checkout.expiration.oldest_overdue_age',
    unit: 's',
    description:
      'Lateness of the oldest overdue checkout expiration (0 when none).',
  },
  {
    name: 'orderflow.payment.operations',
    unit: '{operation}',
    description: 'Gateway operations by scheduling state.',
  },
  {
    name: 'orderflow.payment.operations.pending',
    unit: '{operation}',
    description: 'Unfinished gateway operations (all scheduling states).',
  },
  {
    name: 'orderflow.payment.operations.overdue',
    unit: '{operation}',
    description:
      'Gateway operations due longer than two scheduler intervals, or with an expired claim.',
  },
  {
    name: 'orderflow.payment.operations.oldest_due_age',
    unit: 's',
    description:
      'Time since the oldest due gateway operation became due (0 when none).',
  },
  {
    name: 'orderflow.payment.provider_events',
    unit: '{event}',
    description: 'Provider events by processing state.',
  },
  {
    name: 'orderflow.payment.provider_events.exhausted',
    unit: '{event}',
    description:
      'Unresolved provider events whose attempt budget is exhausted.',
  },
  {
    name: 'orderflow.payment.provider_events.oldest_due_age',
    unit: 's',
    description:
      'Time since the oldest due provider event became due (0 when none).',
  },
  {
    name: 'orderflow.payment.review_required',
    unit: '{payment}',
    description: 'Payments requiring operator review.',
  },
  {
    name: 'orderflow.refunds',
    unit: '{refund}',
    description:
      'Unresolved refunds by state (failed refunds are unresolved, not completed).',
  },
  {
    name: 'orderflow.refund.pending',
    unit: '{refund}',
    description: 'Refunds requested or processing.',
  },
  {
    name: 'orderflow.refund.oldest_unresolved_age',
    unit: 's',
    description:
      'Age of the oldest unresolved (requested, processing or failed) refund (0 when none).',
  },
  {
    name: 'orderflow.invariant.unguarded',
    unit: '{invariant}',
    description:
      'Financial invariants whose PostgreSQL unique guard is missing or invalid (1).',
  },
  {
    name: 'orderflow.backlog.capped',
    unit: '{flag}',
    description:
      'Backlog counts that reached the observation cap (1 = value is a lower bound).',
  },
];

const QUEUE_STATES = ['waiting', 'active', 'delayed', 'failed'] as const;

/**
 * Periodic, read-only observations of durable (PostgreSQL) and transport
 * (BullMQ) backlog for metrics. Gauges read cached snapshots; collection does
 * no I/O. A failed or stale observation is reported as missing data, never
 * as zero. Every worker observes the same global scope, so dashboards and
 * alerts aggregate these series with max(), never sum().
 */
@Injectable()
export class WorkerTelemetryService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly snapshots = new Map<string, SourceSnapshot>();
  private queueSnapshot: {
    values: Record<string, Record<string, number>>;
    atMs: number;
  } | null = null;
  private queueSnapshotSeq = 0;
  private observationSeq = 0;
  private lastHeartbeatMs: number | null = null;
  private readonly unregister: Array<() => void> = [];
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(
    @Inject(observabilityConfig.KEY)
    private readonly config: ConfigType<typeof observabilityConfig>,
    @Inject(queueConfig.KEY)
    private readonly queueCfg: ConfigType<typeof queueConfig>,
    private readonly messaging: MessagingFacade,
    private readonly checkout: CheckoutFacade,
    private readonly payments: PaymentsFacade,
    private readonly queues: QueueProducerService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(WorkerTelemetryService.name);
  }

  /** Marks worker liveness for the heartbeat gauge. */
  heartbeat(): void {
    this.lastHeartbeatMs = Date.now();
  }

  onApplicationBootstrap(): void {
    if (!getTelemetryRuntime().enabled) {
      return;
    }
    this.heartbeat();
    this.registerGauges();
    if (!this.config.backlog.observerEnabled) {
      return;
    }
    const tick = () => {
      if (this.stopped || this.running) return;
      this.running = this.observeOnce().finally(() => {
        this.running = null;
      });
    };
    this.timer = setInterval(tick, this.config.backlog.intervalMs);
    this.timer.unref?.();
    tick();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.running;
    for (const off of this.unregister.splice(0)) off();
  }

  /** One observation pass; exposed for deterministic tests. */
  async observeOnce(): Promise<void> {
    const started = Date.now();
    const seq = ++this.observationSeq;
    const cap = this.config.backlog.countCap;
    await Promise.all([
      this.observeSource(
        'outbox',
        async () => outboxPoints(await this.messaging.observeBacklog(cap), cap),
        seq,
      ),
      this.observeSource(
        'checkout',
        async () =>
          checkoutPoints(
            await this.checkout.observeExpirationBacklog(cap),
            cap,
          ),
        seq,
      ),
      this.observeSource(
        'payments',
        async () => paymentPoints(await this.payments.observeBacklog(cap), cap),
        seq,
      ),
      this.observeSource(
        'invariants',
        async () =>
          Object.entries(await this.payments.observeInvariantGuards()).map(
            ([invariant, value]) => ({
              name: 'orderflow.invariant.unguarded',
              value,
              attributes: { 'orderflow.invariant': invariant },
            }),
          ),
        seq,
      ),
      this.observeQueues(seq),
    ]);
    this.heartbeat();
    Metrics.workerLoopCompleted(
      'backlog_observer',
      Date.now() - started,
      false,
    );
  }

  private async observeSource(
    source: BacklogSource,
    read: () => Promise<BacklogPoint[]>,
    seq: number,
  ): Promise<void> {
    const started = Date.now();
    try {
      const points = await read();
      const current = this.snapshots.get(source);
      if (seq >= (current?.seq ?? 0)) {
        this.snapshots.set(source, {
          points,
          lastSuccessAtMs: Date.now(),
          lastAttemptOk: true,
          seq,
        });
      }
      Metrics.backlogObservation(source, Date.now() - started, false);
    } catch (error) {
      const current = this.snapshots.get(source);
      if (seq >= (current?.seq ?? 0)) {
        this.snapshots.set(source, {
          points: null,
          lastSuccessAtMs: current?.lastSuccessAtMs ?? null,
          lastAttemptOk: false,
          seq,
        });
      }
      Metrics.backlogObservation(source, Date.now() - started, true);
      this.logger.warn({
        event: 'backlog_observation_failed',
        source,
        reason: error instanceof Error ? error.name : 'unknown_error',
      });
    }
  }

  private async observeQueues(seq: number): Promise<void> {
    const started = Date.now();
    try {
      const values = await this.queues.getDiagnosticsSummary();
      if (seq >= this.queueSnapshotSeq) {
        this.queueSnapshotSeq = seq;
        this.queueSnapshot = {
          values,
          atMs: Date.now(),
        };
      }
      Metrics.workerLoopCompleted(
        'queue_observer',
        Date.now() - started,
        false,
      );
    } catch {
      if (seq >= this.queueSnapshotSeq) {
        this.queueSnapshotSeq = seq;
        this.queueSnapshot = null;
      }
      Metrics.workerLoopCompleted('queue_observer', Date.now() - started, true);
    }
  }

  private isFresh(atMs: number | null): boolean {
    return (
      atMs !== null && Date.now() - atMs <= this.config.backlog.intervalMs * 3
    );
  }

  private registerGauges(): void {
    for (const gauge of BACKLOG_GAUGES) {
      this.unregister.push(
        observeGauge(
          gauge.name,
          { description: gauge.description, unit: gauge.unit },
          (observe) => {
            for (const snapshot of this.snapshots.values()) {
              // Failed or stale observations produce no data point (not zero).
              if (
                !snapshot.lastAttemptOk ||
                !snapshot.points ||
                !this.isFresh(snapshot.lastSuccessAtMs)
              ) {
                continue;
              }
              for (const point of snapshot.points) {
                if (
                  point.name !== gauge.name ||
                  !Number.isFinite(point.value)
                ) {
                  continue;
                }
                observe(point.value, {
                  'orderflow.observation.scope': 'global',
                  ...point.attributes,
                });
              }
            }
          },
        ),
      );
    }

    this.unregister.push(
      observeGauge(
        'orderflow.backlog.observation.last_success',
        {
          description:
            'Unix time of the last successful backlog observation per expected source (0 = never).',
          unit: 's',
        },
        (observe) => {
          // Every expected source is always reported, so a source that never
          // succeeds is visible (value 0) rather than silently absent.
          for (const source of BACKLOG_SOURCES) {
            const at = this.snapshots.get(source)?.lastSuccessAtMs ?? null;
            observe(at === null ? 0 : Math.floor(at / 1_000), {
              'orderflow.backlog.source': source,
            });
          }
        },
      ),
      observeGauge(
        'orderflow.queue.jobs',
        {
          description:
            'Current BullMQ queue occupancy by state (failed = retained failed jobs).',
          unit: '{job}',
        },
        (observe) => {
          const snapshot = this.queueSnapshot;
          if (!snapshot || !this.isFresh(snapshot.atMs)) return;
          for (const [queue, counts] of Object.entries(snapshot.values)) {
            for (const state of QUEUE_STATES) {
              observe(counts[state] ?? 0, {
                'messaging.destination.name': queue,
                'orderflow.queue.state': state,
                'orderflow.observation.scope': 'global',
              });
            }
          }
        },
      ),
      observeGauge(
        'orderflow.queue.worker.concurrency',
        {
          description: 'Configured job concurrency per queue in this worker.',
          unit: '{job}',
        },
        (observe) => {
          if (!this.queueCfg.consumersEnabled) return;
          for (const queue of [
            'commerce-events',
            'checkout-processing',
            'payment-processing',
          ]) {
            observe(this.queueCfg.concurrency, {
              'messaging.destination.name': queue,
            });
          }
        },
      ),
      observeGauge(
        'orderflow.worker.heartbeat',
        {
          description: 'Unix time of the last completed worker loop pass.',
          unit: 's',
        },
        (observe) => {
          if (this.lastHeartbeatMs !== null) {
            observe(Math.floor(this.lastHeartbeatMs / 1_000));
          }
        },
      ),
    );
  }
}

function capped(
  source: string,
  metric: string,
  value: number,
  cap: number,
  points: BacklogPoint[],
): number {
  points.push({
    name: 'orderflow.backlog.capped',
    value: value > cap ? 1 : 0,
    attributes: {
      'orderflow.backlog.source': source,
      'orderflow.backlog.metric': metric,
    },
  });
  return Math.min(value, cap);
}

function age(value: number | null): number {
  return value ?? 0;
}

export function outboxPoints(
  snapshot: Awaited<ReturnType<MessagingFacade['observeBacklog']>>,
  cap: number,
): BacklogPoint[] {
  const points: BacklogPoint[] = [];
  for (const [state, count] of Object.entries(snapshot.counts)) {
    points.push({
      name: 'orderflow.outbox.deliveries',
      value: capped('outbox', state, count, cap, points),
      attributes: { 'orderflow.outbox.state': state },
    });
  }
  points.push(
    {
      name: 'orderflow.outbox.eligible',
      value: Math.min(snapshot.counts.due, cap),
    },
    {
      name: 'orderflow.outbox.dead_lettered',
      value: Math.min(snapshot.counts.dead_lettered, cap),
    },
    {
      name: 'orderflow.outbox.oldest_eligible_age',
      value: age(snapshot.oldestDueAgeSeconds),
    },
    {
      name: 'orderflow.outbox.oldest_overdue_age',
      value: age(snapshot.oldestOverdueDeliveryAgeSeconds),
    },
    {
      name: 'orderflow.outbox.oldest_expired_lease_age',
      value: age(snapshot.oldestExpiredLeaseAgeSeconds),
    },
  );
  return points;
}

export function checkoutPoints(
  snapshot: Awaited<ReturnType<CheckoutFacade['observeExpirationBacklog']>>,
  cap: number,
): BacklogPoint[] {
  const points: BacklogPoint[] = [];
  points.push(
    {
      name: 'orderflow.checkout.expiration.overdue',
      value: capped(
        'checkout',
        'expiration_overdue',
        snapshot.overdue,
        cap,
        points,
      ),
    },
    {
      name: 'orderflow.checkout.expiration.oldest_overdue_age',
      value: age(snapshot.oldestOverdueAgeSeconds),
    },
  );
  return points;
}

export function paymentPoints(
  snapshot: Awaited<ReturnType<PaymentsFacade['observeBacklog']>>,
  cap: number,
): BacklogPoint[] {
  const points: BacklogPoint[] = [];
  let pending = 0;
  for (const [state, count] of Object.entries(snapshot.operations)) {
    pending += count;
    points.push({
      name: 'orderflow.payment.operations',
      value: capped('payments', `operations_${state}`, count, cap, points),
      attributes: { 'orderflow.payment.operation_state': state },
    });
  }
  for (const [state, count] of Object.entries(snapshot.providerEvents)) {
    points.push({
      name: 'orderflow.payment.provider_events',
      value: capped('payments', `provider_events_${state}`, count, cap, points),
      attributes: { 'orderflow.payment.event_state': state },
    });
  }
  for (const [state, count] of Object.entries(snapshot.refunds)) {
    points.push({
      name: 'orderflow.refunds',
      value: capped('payments', `refunds_${state}`, count, cap, points),
      attributes: { 'orderflow.refund.state': state },
    });
  }
  points.push(
    {
      name: 'orderflow.payment.operations.pending',
      value: Math.min(pending, cap),
    },
    {
      name: 'orderflow.payment.operations.overdue',
      value: capped(
        'payments',
        'operations_overdue',
        snapshot.operationsOverdue,
        cap,
        points,
      ),
    },
    {
      name: 'orderflow.payment.operations.oldest_due_age',
      value: age(snapshot.oldestDueOperationAgeSeconds),
    },
    {
      name: 'orderflow.payment.provider_events.exhausted',
      value: capped(
        'payments',
        'provider_events_exhausted',
        snapshot.providerEventsExhausted,
        cap,
        points,
      ),
    },
    {
      name: 'orderflow.payment.provider_events.oldest_due_age',
      value: age(snapshot.oldestDueProviderEventAgeSeconds),
    },
    {
      name: 'orderflow.payment.review_required',
      value: capped(
        'payments',
        'review_required',
        snapshot.reviewRequired,
        cap,
        points,
      ),
    },
    {
      name: 'orderflow.refund.pending',
      value: Math.min(
        snapshot.refunds.requested + snapshot.refunds.processing,
        cap,
      ),
    },
    {
      name: 'orderflow.refund.oldest_unresolved_age',
      value: age(snapshot.oldestUnresolvedRefundAgeSeconds),
    },
  );
  return points;
}
