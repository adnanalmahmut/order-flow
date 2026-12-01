import { randomUUID } from 'node:crypto';
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { paymentsConfig } from '../../config/index.js';
import { OrdersFacade } from '../orders/orders.facade.js';
import {
  PAYMENT_GATEWAY,
  type PaymentGateway,
  PaymentGatewayError,
} from './gateways/payment-gateway.contract.js';
import {
  computeBackoffMs,
  PaymentOperationsService,
} from './payment-operations.service.js';
import { PaymentRefundsService } from './payment-refunds.service.js';
import { PaymentsRepository } from './payments.repository.js';
import { PaymentsService } from './payments.service.js';

@Injectable()
export class PaymentReconciliationService
  implements OnApplicationBootstrap, BeforeApplicationShutdown, OnModuleDestroy
{
  private timer: NodeJS.Timeout | null = null;
  private activeSweep: Promise<number> | null = null;
  private stopped = false;
  private readonly workerId = `pay-reconciler:${randomUUID()}`;

  constructor(
    @Inject(paymentsConfig.KEY)
    private readonly config: ConfigType<typeof paymentsConfig>,
    @Inject(PAYMENT_GATEWAY)
    private readonly gateway: PaymentGateway,
    private readonly repository: PaymentsRepository,
    private readonly operations: PaymentOperationsService,
    private readonly refunds: PaymentRefundsService,
    private readonly payments: PaymentsService,
    private readonly orders: OrdersFacade,
    private readonly logger: PinoLogger,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.reconciliationEnabled || this.timer) {
      return;
    }

    this.timer = setInterval(() => {
      void this.triggerScheduledSweep();
    }, this.config.reconciliationIntervalMs);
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
        event: 'payment_reconciliation_failed',
        reason: error instanceof Error ? error.name : 'unknown_error',
      });
      return 0;
    });
  }

  runSweep(maxBatch = this.config.reconciliationBatchSize): Promise<number> {
    if (this.activeSweep) {
      return this.activeSweep;
    }

    const sweepPromise = this.executeSweep(maxBatch).finally(() => {
      this.activeSweep = null;
    });
    this.activeSweep = sweepPromise;
    return sweepPromise;
  }

  private async executeSweep(maxBatch: number): Promise<number> {
    if (this.config.provider === 'disabled') {
      return 0;
    }

    let workCount = 0;

    // 1. Drain unprocessed provider events first.
    const eventIds = await this.repository.listDuePendingEventIds(
      this.repository.executor,
      maxBatch,
    );
    for (const eventId of eventIds) {
      if (this.stopped) break;
      const handled = await this.payments.processRecordedEvent(eventId);
      if (handled) workCount += 1;
    }

    // 2. Recover or retry due / expired-lease gateway operations.
    const attemptedOpIds = new Set<string>();
    workCount += await this.drainDueOperations(maxBatch, attemptedOpIds);

    // 3. Reconcile nonterminal or unapplied payments (including expired/cancelled checkouts).
    const paymentIds = await this.repository.listDuePaymentIdsForReconcile(
      this.repository.executor,
      maxBatch,
    );
    let paymentProgressed = false;
    for (const paymentId of paymentIds) {
      if (this.stopped) break;
      const progressed = await this.reconcileSinglePayment(paymentId);
      if (progressed) {
        workCount += 1;
        paymentProgressed = true;
      }
    }

    // Drain any compensating refund or cancel operations queued during step 3 without retrying ops already attempted this sweep.
    if (paymentProgressed && !this.stopped) {
      workCount += await this.drainDueOperations(maxBatch, attemptedOpIds);
    }

    // 4. Poll refunds that already have a providerRefundId but remain pending or failed.
    const pendingRefunds = await this.repository.listDueRefundIdsForReconcile(
      this.repository.executor,
      maxBatch,
    );
    for (const item of pendingRefunds) {
      if (this.stopped) break;
      const progressed = await this.refunds.reconcileKnownRefund(
        item.paymentId,
        item.providerRefundId,
      );
      if (progressed) workCount += 1;
    }

    return workCount;
  }

  private async drainDueOperations(
    maxBatch: number,
    attemptedOpIds: Set<string>,
  ): Promise<number> {
    let executed = 0;
    const operationIds = await this.repository.listDueOperationIds(
      this.repository.executor,
      maxBatch,
    );
    for (const operationId of operationIds) {
      if (this.stopped) break;
      if (attemptedOpIds.has(operationId)) continue;
      attemptedOpIds.add(operationId);

      const op = await this.repository.readOperationById(
        this.repository.executor,
        operationId,
      );
      if (!op) continue;

      if (op.operationType === 'create_intent') {
        const progressed = await this.reconcileCreateIntentOp(op.id);
        if (progressed) executed += 1;
      } else if (op.operationType === 'cancel_intent') {
        const progressed = await this.payments.tryCancelPaymentIntent(
          op.paymentId,
          this.workerId,
        );
        if (progressed) executed += 1;
      } else if (op.operationType === 'create_compensating_refund') {
        const progressed = await this.refunds.executePendingRefundOperation(
          op.id,
          this.workerId,
        );
        if (progressed) executed += 1;
      }
    }
    return executed;
  }

  private async reconcileCreateIntentOp(operationId: string): Promise<boolean> {
    const opSnapshot = await this.repository.readOperationById(
      this.repository.executor,
      operationId,
    );
    if (!opSnapshot || opSnapshot.operationType !== 'create_intent') {
      return false;
    }

    const lookup = await this.repository.findPaymentLookupById(
      this.repository.executor,
      opSnapshot.paymentId,
    );
    if (!lookup) return false;

    const currentDbNow = await this.repository.readDatabaseTime(
      this.repository.executor,
    );

    const prep = await this.repository.transactionWithRetry(async (tx) => {
      const checkout = await this.orders.lockCheckout(tx, lookup.checkoutId);
      const payment = await this.repository.lockPaymentByCheckoutId(
        tx,
        lookup.checkoutId,
      );
      if (!checkout || !payment || payment.id !== lookup.id) {
        return { kind: 'skip' as const };
      }

      const op = await this.repository.lockOperation(
        tx,
        payment.id,
        'create_intent',
      );
      if (!op || op.id !== operationId || op.status === 'succeeded') {
        return { kind: 'skip' as const };
      }

      if (payment.providerPaymentId) {
        await this.repository.updateOperationWithFence(
          tx,
          op.id,
          op.fenceToken,
          {
            status: 'succeeded',
            claimOwner: null,
            claimUntil: null,
            nextAttemptAt: null,
            lastErrorCode: null,
            updatedAt: currentDbNow,
          },
        );
        return { kind: 'skip' as const };
      }

      if (
        payment.provider !== this.gateway.provider ||
        payment.providerScope !== this.gateway.providerScope
      ) {
        return {
          kind: 'review' as const,
          fenceToken: op.fenceToken,
          reason: 'provider_scope_mismatch',
        };
      }

      if (!this.operations.canReplayOperation(op, currentDbNow)) {
        return {
          kind: 'review' as const,
          fenceToken: op.fenceToken,
          reason: 'create_intent_replay_window_expired',
        };
      }

      return { kind: 'claim' as const, payment };
    });

    if (prep.kind === 'skip') return false;
    if (prep.kind === 'review') {
      await this.operations.escalateOperationReview(
        lookup.checkoutId,
        lookup.id,
        operationId,
        prep.fenceToken,
        prep.reason,
      );
      return false;
    }

    const claimed = await this.operations.claimForExecution(
      operationId,
      this.workerId,
    );
    if (!claimed) return false;

    try {
      const obs = await this.operations.runWithTimeout(() =>
        this.gateway.createPaymentIntent({
          paymentId: prep.payment.id,
          checkoutId: prep.payment.checkoutId,
          customerUserId: prep.payment.customerUserId,
          amountMinor: prep.payment.expectedAmountMinor,
          currency: 'USD',
          idempotencyKey: claimed.idempotencyKey,
          requestFingerprint: claimed.requestFingerprint,
        }),
      );
      await this.payments.applyVerifiedPaymentObservation(obs, {
        expectedPaymentId: prep.payment.id,
        operationId: claimed.id,
        expectedOpFenceToken: claimed.fenceToken,
        scheduleCancelIfNonPayable: true,
      });
      return true;
    } catch (error) {
      await this.operations.recordOperationFailure(
        lookup.checkoutId,
        lookup.id,
        claimed.id,
        claimed.fenceToken,
        error,
      );
      return false;
    }
  }

  private async reconcileSinglePayment(paymentId: string): Promise<boolean> {
    const lookup = await this.repository.findPaymentLookupById(
      this.repository.executor,
      paymentId,
    );
    if (!lookup) return false;

    const prep = await this.repository.transactionWithRetry(async (tx) => {
      const checkout = await this.orders.lockCheckout(tx, lookup.checkoutId);
      const payment = await this.repository.lockPaymentByCheckoutId(
        tx,
        lookup.checkoutId,
      );
      if (!checkout || !payment || payment.id !== paymentId) {
        return { kind: 'skip' as const };
      }

      const dbNow = await this.repository.readDatabaseTime(tx);
      if (payment.reviewRequired) {
        return { kind: 'skip' as const };
      }

      if (
        payment.provider !== this.gateway.provider ||
        payment.providerScope !== this.gateway.providerScope
      ) {
        await this.repository.updatePayment(tx, payment.id, {
          reviewRequired: true,
          reviewReasonCode: 'provider_scope_mismatch',
          nextReconcileAt: null,
          updatedAt: dbNow,
        });
        return { kind: 'skip' as const };
      }

      // If no intent was ever provisioned and checkout cancelled/expired terminally, cancel local payment safely.
      const checkoutNonPayable =
        checkout.status === 'cancelled' ||
        checkout.status === 'expired' ||
        (checkout.status === 'pending_payment' &&
          checkout.reservationExpiresAt <= checkout.dbNow);

      if (!payment.providerPaymentId) {
        const op = await this.repository.lockOperation(
          tx,
          payment.id,
          'create_intent',
        );
        if (
          checkoutNonPayable &&
          (!op ||
            (op.attemptCount === 0 && op.status === 'pending') ||
            op.status === 'failed_terminal')
        ) {
          await this.repository.updatePayment(tx, payment.id, {
            collectionStatus: 'cancelled',
            cancelledAt: dbNow,
            nextReconcileAt: null,
            updatedAt: dbNow,
          });
          return { kind: 'cancelled_local' as const };
        }
        return { kind: 'skip' as const };
      }

      if (
        payment.collectionStatus === 'captured' &&
        payment.applicationStatus === 'applied'
      ) {
        return { kind: 'skip' as const };
      }

      return {
        kind: 'poll' as const,
        providerPaymentId: payment.providerPaymentId,
        checkoutNonPayable,
      };
    });

    if (prep.kind === 'cancelled_local') return true;
    if (prep.kind !== 'poll') return false;

    try {
      const obs = await this.operations.runWithTimeout(() =>
        this.gateway.retrievePaymentIntent({
          providerPaymentId: prep.providerPaymentId,
        }),
      );
      await this.payments.applyVerifiedPaymentObservation(obs, {
        expectedPaymentId: paymentId,
        scheduleCancelIfNonPayable: true,
      });

      if (
        prep.checkoutNonPayable &&
        obs.collectionStatus !== 'captured' &&
        obs.collectionStatus !== 'cancelled'
      ) {
        await this.payments.tryCancelPaymentIntent(paymentId, this.workerId);
      }

      return true;
    } catch (error) {
      if (
        error instanceof PaymentGatewayError &&
        !error.retryable &&
        !error.uncertain
      ) {
        await this.repository.transactionWithRetry(async (tx) => {
          const dbNow = await this.repository.readDatabaseTime(tx);
          await this.orders.lockCheckout(tx, lookup.checkoutId);
          const p = await this.repository.lockPaymentByCheckoutId(
            tx,
            lookup.checkoutId,
          );
          if (p) {
            await this.repository.updatePayment(tx, p.id, {
              reviewRequired: true,
              reviewReasonCode: error.code,
              nextReconcileAt: null,
              updatedAt: dbNow,
            });
          }
        });
      } else {
        await this.repository.transactionWithRetry(async (tx) => {
          const dbNow = await this.repository.readDatabaseTime(tx);
          await this.orders.lockCheckout(tx, lookup.checkoutId);
          const p = await this.repository.lockPaymentByCheckoutId(
            tx,
            lookup.checkoutId,
          );
          if (p) {
            await this.repository.updatePayment(tx, p.id, {
              nextReconcileAt: new Date(dbNow.getTime() + computeBackoffMs(1)),
              updatedAt: dbNow,
            });
          }
        });
      }
      return false;
    }
  }
}
