import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import {
  RUNTIME_PROCESS_ROLE,
  type RuntimeProcessRole,
} from '../../common/runtime/runtime-role.js';
import { checkoutConfig } from '../../config/index.js';
import {
  checkoutCreatedPayloadSchema,
  type ConsumerExecutionOutcome,
} from '../messaging/messaging.contract.js';
import { MessagingFacade } from '../messaging/messaging.facade.js';
import { OrdersFacade } from '../orders/orders.facade.js';
import { CheckoutRepository } from './checkout.repository.js';
import { CheckoutService } from './checkout.service.js';

@Injectable()
export class CheckoutExpirationService
  implements OnApplicationBootstrap, BeforeApplicationShutdown, OnModuleDestroy
{
  private timer: NodeJS.Timeout | null = null;
  private activeSweep: Promise<number> | null = null;
  private stopped = false;

  constructor(
    @Inject(checkoutConfig.KEY)
    private readonly config: ConfigType<typeof checkoutConfig>,
    private readonly repository: CheckoutRepository,
    private readonly orders: OrdersFacade,
    private readonly checkoutService: CheckoutService,
    private readonly messaging: MessagingFacade,
    private readonly logger: PinoLogger,
    @Optional()
    @Inject(RUNTIME_PROCESS_ROLE)
    private readonly runtimeRole: RuntimeProcessRole = 'api',
  ) {}

  onApplicationBootstrap(): void {
    if (this.runtimeRole !== 'api' || !this.config.sweepEnabled || this.timer) {
      return;
    }

    this.timer = setInterval(() => {
      void this.triggerScheduledSweep();
    }, this.config.sweepIntervalMs);
    this.timer.unref();
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  private async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.activeSweep) {
      await this.activeSweep;
    }
  }

  private triggerScheduledSweep(): Promise<number> {
    if (this.stopped) return Promise.resolve(0);
    if (this.activeSweep) return this.activeSweep;
    return this.runSweep().catch((error: unknown) => {
      this.logger.error({
        event: 'checkout_expiration_sweep_failed',
        reason: error instanceof Error ? error.name : 'unknown_error',
      });
      return 0;
    });
  }

  runSweep(maxBatch = this.config.sweepBatchSize): Promise<number> {
    if (this.activeSweep) {
      return this.activeSweep;
    }

    const sweepPromise = this.executeSweep(maxBatch).finally(() => {
      this.activeSweep = null;
    });
    this.activeSweep = sweepPromise;
    return sweepPromise;
  }

  async processExpirationDelivery(
    deliveryId: string,
    expectedGeneration: number,
  ) {
    const startedAt = Date.now();
    let expiredCheckoutId: string | null = null;

    const result = await this.messaging.executeTransactionalConsumer(
      deliveryId,
      expectedGeneration,
      'checkout.expiration',
      async ({ tx, event }): Promise<ConsumerExecutionOutcome> => {
        const payload = checkoutCreatedPayloadSchema.parse(event.payload);
        const outcome = await this.checkoutService.expireCheckoutInTx(
          tx,
          payload.checkoutId,
          event.correlationId ?? event.id,
        );
        if (outcome.outcome === 'reschedule') {
          expiredCheckoutId = null;
          return { outcome: 'reschedule', availableAt: outcome.availableAt };
        }
        if (outcome.outcome === 'expired') {
          expiredCheckoutId = outcome.checkout.id;
        }
        return { outcome: 'processed' };
      },
    );

    if (result.status === 'processed' && expiredCheckoutId) {
      this.logger.info({
        event: 'checkout_expired',
        checkoutId: expiredCheckoutId,
        outcome: 'expired_by_worker',
        durationMs: Date.now() - startedAt,
      });
    }

    return result;
  }

  private async executeSweep(maxBatch: number): Promise<number> {
    const failedIds: string[] = [];
    let expiredCount = 0;

    for (let processed = 0; processed < maxBatch; processed++) {
      if (this.stopped) break;

      const startedAt = Date.now();
      let candidateId: string | undefined;

      try {
        const result = await this.repository.transactionWithRetry(
          async (tx) => {
            const locked = await this.orders.lockNextExpiredPending(
              tx,
              failedIds,
            );
            if (!locked) {
              return null;
            }
            candidateId = locked.id;

            // Recheck status and deadline using database time inside the lock.
            if (
              locked.status !== 'pending_payment' ||
              locked.reservationExpiresAt > locked.dbNow
            ) {
              return null;
            }

            await this.checkoutService.expireLockedPendingCheckoutInTx(
              tx,
              locked,
            );
            return locked.id;
          },
        );

        if (!result) {
          break;
        }

        expiredCount++;
        this.logger.info({
          event: 'checkout_expired',
          checkoutId: result,
          outcome: 'expired_by_sweep',
          durationMs: Date.now() - startedAt,
        });
      } catch (error) {
        if (candidateId) {
          failedIds.push(candidateId);
        }
        this.logger.error({
          event: 'checkout_expiration_sweep_failed',
          checkoutId: candidateId,
          reason: error instanceof Error ? error.name : 'unknown_error',
          durationMs: Date.now() - startedAt,
        });
        if (!candidateId) {
          break;
        }
      }
    }

    return expiredCount;
  }
}
