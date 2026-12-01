import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { checkoutConfig, paymentsConfig, queueConfig } from './config/index.js';
import {
  type ManagedWorkerHandle,
  QueueWorkerFactory,
} from './infrastructure/queue/queue-worker.factory.js';
import {
  CHECKOUT_PROCESSING_QUEUE,
  COMMERCE_EVENTS_QUEUE,
  PAYMENT_PROCESSING_QUEUE,
} from './infrastructure/queue/queue.constants.js';
import { CheckoutFacade } from './modules/checkout/checkout.facade.js';
import { MessagingFacade } from './modules/messaging/messaging.facade.js';
import { PaymentsFacade } from './modules/payments/payments.facade.js';
import { Metrics } from './infrastructure/observability/telemetry.metrics.js';
import { WorkerTelemetryService } from './worker-telemetry.service.js';

@Injectable()
export class WorkerConsumersService
  implements OnApplicationBootstrap, BeforeApplicationShutdown, OnModuleDestroy
{
  private readonly workers: Array<
    Pick<ManagedWorkerHandle, 'queueName' | 'waitUntilReady' | 'close'>
  > = [];
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly activeLoops = new Map<string, Promise<void>>();
  private started = false;
  private stopped = false;

  constructor(
    @Inject(queueConfig.KEY)
    private readonly queueCfg: ConfigType<typeof queueConfig>,
    @Inject(checkoutConfig.KEY)
    private readonly checkoutCfg: ConfigType<typeof checkoutConfig>,
    @Inject(paymentsConfig.KEY)
    private readonly paymentsCfg: ConfigType<typeof paymentsConfig>,
    private readonly workerFactory: QueueWorkerFactory,
    private readonly messaging: MessagingFacade,
    private readonly checkout: CheckoutFacade,
    private readonly payments: PaymentsFacade,
    private readonly telemetry: WorkerTelemetryService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(WorkerConsumersService.name);
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!this.queueCfg.consumersEnabled || this.started || this.stopped) {
      return;
    }
    this.started = true;

    const commerceWorker = this.workerFactory.createWorker(
      COMMERCE_EVENTS_QUEUE,
      async (payload) => {
        await this.payments.processCheckoutLifecycleDelivery(
          payload.deliveryId,
          payload.generation,
        );
      },
    );

    const checkoutWorker = this.workerFactory.createWorker(
      CHECKOUT_PROCESSING_QUEUE,
      async (payload) => {
        await this.checkout.processExpirationDelivery(
          payload.deliveryId,
          payload.generation,
        );
      },
    );

    const paymentWorker = this.workerFactory.createWorker(
      PAYMENT_PROCESSING_QUEUE,
      async (payload) => {
        await this.payments.processPaymentWork(
          payload.workKind,
          payload.recordId,
        );
      },
    );

    this.workers.push(commerceWorker, checkoutWorker, paymentWorker);
    await Promise.all(this.workers.map((handle) => handle.waitUntilReady()));

    this.startLoop('outbox_relay', this.queueCfg.outbox.relayIntervalMs, () =>
      this.messaging.relayDueBatch().then(() => undefined),
    );
    this.startLoop('outbox_repair', this.queueCfg.outbox.repairIntervalMs, () =>
      this.messaging.repairStuckDeliveries().then(() => undefined),
    );
    this.startLoop('checkout_repair', this.checkoutCfg.sweepIntervalMs, () =>
      this.checkout.runExpirationRepairSweep().then(() => undefined),
    );
    this.startLoop(
      'payment_scheduler',
      this.paymentsCfg.reconciliationIntervalMs,
      () => this.payments.scheduleDuePaymentWork().then(() => undefined),
    );

    this.logger.info(
      {
        event: 'worker_consumers_started',
        queues: [
          COMMERCE_EVENTS_QUEUE,
          CHECKOUT_PROCESSING_QUEUE,
          PAYMENT_PROCESSING_QUEUE,
        ],
      },
      'Worker queue consumers and schedulers started',
    );
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  private startLoop(
    name: string,
    intervalMs: number,
    run: () => Promise<void>,
  ): void {
    const trigger = () => {
      if (this.stopped || this.activeLoops.has(name)) {
        return;
      }
      const started = Date.now();
      let failed = false;
      const promise = run()
        .catch((error: unknown) => {
          failed = true;
          this.logger.warn({
            event: 'worker_loop_failed',
            loop: name,
            reason: error instanceof Error ? error.message : 'unknown_error',
          });
        })
        .finally(() => {
          this.activeLoops.delete(name);
          Metrics.workerLoopCompleted(name, Date.now() - started, failed);
          if (!failed) this.telemetry.heartbeat();
        });
      this.activeLoops.set(name, promise);
    };

    const timer = setInterval(trigger, intervalMs);
    timer.unref?.();
    this.timers.push(timer);
    // Run an initial pass on startup so queued work recovers without waiting a full interval.
    trigger();
  }

  private async stop(): Promise<void> {
    if (this.stopped) {
      await Promise.all(this.activeLoops.values());
      return;
    }
    this.stopped = true;

    for (const timer of this.timers) {
      clearInterval(timer);
    }
    this.timers.length = 0;

    await Promise.all([
      ...this.workers.map((handle) => handle.close()),
      ...this.activeLoops.values(),
    ]);
  }
}
