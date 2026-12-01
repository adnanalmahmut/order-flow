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

type GaugeValues = Record<string, number>;

interface SourceSnapshot {
  values: GaugeValues | null;
  lastSuccessAtMs: number | null;
  lastAttemptOk: boolean;
}

/** Backlog gauge name -> source/value key. Units: counts or seconds. */
const BACKLOG_GAUGES: ReadonlyArray<{
  name: string;
  source: string;
  key: string;
  unit: string;
  description: string;
}> = [
  {
    name: 'orderflow.outbox.eligible',
    source: 'outbox',
    key: 'eligible',
    unit: '{delivery}',
    description: 'Outbox deliveries currently eligible for dispatch.',
  },
  {
    name: 'orderflow.outbox.oldest_eligible_age',
    source: 'outbox',
    key: 'oldestEligibleAgeSeconds',
    unit: 's',
    description: 'Age of the oldest eligible outbox delivery.',
  },
  {
    name: 'orderflow.outbox.dead_lettered',
    source: 'outbox',
    key: 'deadLettered',
    unit: '{delivery}',
    description: 'Unresolved dead-lettered outbox deliveries.',
  },
  {
    name: 'orderflow.checkout.expiration.overdue',
    source: 'checkout',
    key: 'overdue',
    unit: '{checkout}',
    description: 'Pending checkouts past their expiration deadline.',
  },
  {
    name: 'orderflow.checkout.expiration.oldest_overdue_age',
    source: 'checkout',
    key: 'oldestOverdueAgeSeconds',
    unit: 's',
    description: 'Lateness of the oldest overdue checkout expiration.',
  },
  {
    name: 'orderflow.payment.operations.pending',
    source: 'payments',
    key: 'operationsPending',
    unit: '{operation}',
    description: 'Gateway operations pending, in progress or uncertain.',
  },
  {
    name: 'orderflow.payment.operations.overdue',
    source: 'payments',
    key: 'operationsOverdue',
    unit: '{operation}',
    description: 'Gateway operations past their scheduled execution time.',
  },
  {
    name: 'orderflow.payment.review_required',
    source: 'payments',
    key: 'reviewRequired',
    unit: '{payment}',
    description: 'Payments requiring operator review.',
  },
  {
    name: 'orderflow.refund.pending',
    source: 'payments',
    key: 'refundsPending',
    unit: '{refund}',
    description: 'Outstanding refunds (requested or processing).',
  },
  {
    name: 'orderflow.refund.oldest_pending_age',
    source: 'payments',
    key: 'oldestRefundPendingAgeSeconds',
    unit: 's',
    description: 'Age of the oldest outstanding refund.',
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
    await Promise.all([
      this.observeSource('outbox', () => this.messaging.observeBacklog()),
      this.observeSource('checkout', () =>
        this.checkout.observeExpirationBacklog(),
      ),
      this.observeSource('payments', () => this.payments.observeBacklog()),
      this.observeSource('invariants', () =>
        this.payments.observeInvariantGuards(),
      ),
      this.observeQueues(),
    ]);
    this.heartbeat();
    Metrics.workerLoopCompleted(
      'backlog_observer',
      Date.now() - started,
      false,
    );
  }

  private async observeSource(
    source: string,
    read: () => Promise<GaugeValues>,
  ): Promise<void> {
    const started = Date.now();
    const previous = this.snapshots.get(source);
    try {
      const values = await read();
      this.snapshots.set(source, {
        values,
        lastSuccessAtMs: Date.now(),
        lastAttemptOk: true,
      });
      Metrics.backlogObservation(source, Date.now() - started, false);
    } catch (error) {
      this.snapshots.set(source, {
        values: previous?.values ?? null,
        lastSuccessAtMs: previous?.lastSuccessAtMs ?? null,
        lastAttemptOk: false,
      });
      Metrics.backlogObservation(source, Date.now() - started, true);
      this.logger.warn({
        event: 'backlog_observation_failed',
        source,
        reason: error instanceof Error ? error.name : 'unknown_error',
      });
    }
  }

  private async observeQueues(): Promise<void> {
    const started = Date.now();
    try {
      this.queueSnapshot = {
        values: await this.queues.getDiagnosticsSummary(),
        atMs: Date.now(),
      };
      Metrics.workerLoopCompleted(
        'queue_observer',
        Date.now() - started,
        false,
      );
    } catch {
      this.queueSnapshot = null;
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
            const snapshot = this.snapshots.get(gauge.source);
            // Failed or stale observations produce no data point (not zero).
            if (
              !snapshot?.lastAttemptOk ||
              !snapshot.values ||
              !this.isFresh(snapshot.lastSuccessAtMs)
            ) {
              return;
            }
            const value = snapshot.values[gauge.key];
            if (typeof value === 'number' && Number.isFinite(value)) {
              observe(value, { 'orderflow.observation.scope': 'global' });
            }
          },
        ),
      );
    }

    this.unregister.push(
      observeGauge(
        'orderflow.invariant.unguarded',
        {
          description:
            'Financial invariants whose PostgreSQL unique guard is missing or invalid (1).',
          unit: '{invariant}',
        },
        (observe) => {
          const snapshot = this.snapshots.get('invariants');
          if (
            !snapshot?.lastAttemptOk ||
            !snapshot.values ||
            !this.isFresh(snapshot.lastSuccessAtMs)
          ) {
            return;
          }
          for (const [invariant, value] of Object.entries(snapshot.values)) {
            observe(value, { 'orderflow.invariant': invariant });
          }
        },
      ),
      observeGauge(
        'orderflow.backlog.observation.last_success',
        {
          description: 'Unix time of the last successful backlog observation.',
          unit: 's',
        },
        (observe) => {
          for (const [source, snapshot] of this.snapshots) {
            if (snapshot.lastSuccessAtMs !== null) {
              observe(Math.floor(snapshot.lastSuccessAtMs / 1_000), {
                'orderflow.backlog.source': source,
              });
            }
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
