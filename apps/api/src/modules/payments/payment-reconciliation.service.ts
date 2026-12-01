import { randomUUID } from 'node:crypto';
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
import { paymentsConfig } from '../../config/index.js';
import { QueueProducerService } from '../../infrastructure/queue/queue-producer.service.js';
import { PAYMENT_PROCESSING_QUEUE } from '../../infrastructure/queue/queue.constants.js';
import {
  buildDeterministicJobId,
  type PaymentWorkKind,
} from '../../infrastructure/queue/queue.contracts.js';
import { OrdersFacade } from '../orders/orders.facade.js';
import {
  PAYMENT_GATEWAY,
  type GatewayPaymentObservation,
  type GatewayRefundObservation,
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
    private readonly queueProducer: QueueProducerService,
    private readonly logger: PinoLogger,
    @Optional()
    @Inject(RUNTIME_PROCESS_ROLE)
    private readonly runtimeRole: RuntimeProcessRole = 'api',
  ) {}

  onApplicationBootstrap(): void {
    if (
      this.runtimeRole !== 'api' ||
      !this.config.reconciliationEnabled ||
      this.timer
    ) {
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

  async scheduleDuePaymentWork(
    maxBatch = this.config.reconciliationBatchSize,
  ): Promise<number> {
    const dbNow = await this.repository.readDatabaseTime(
      this.repository.executor,
    );
    const generation = Math.max(1, Math.floor(dbNow.getTime() / 100));
    let scheduled = 0;

    const enqueueWork = async (workKind: PaymentWorkKind, recordId: string) => {
      await this.queueProducer.enqueue(
        PAYMENT_PROCESSING_QUEUE,
        workKind,
        {
          schemaVersion: 1,
          workKind,
          recordId,
          generation,
        },
        {
          jobId: buildDeterministicJobId(workKind, recordId, generation),
          attempts: 1,
        },
      );
      scheduled += 1;
    };

    for (const { id } of await this.repository.listDueVerifications(maxBatch)) {
      if (this.stopped) break;
      await enqueueWork('verify_admin_request', id);
    }

    if (this.config.provider === 'disabled' || this.stopped) {
      return scheduled;
    }

    const eventIds = await this.repository.listDuePendingEventIds(
      this.repository.executor,
      maxBatch,
    );
    for (const eventId of eventIds) {
      if (this.stopped) break;
      await enqueueWork('process_provider_event', eventId);
    }

    const operationIds = await this.repository.listDueOperationIds(
      this.repository.executor,
      maxBatch,
    );
    for (const operationId of operationIds) {
      if (this.stopped) break;
      await enqueueWork('execute_gateway_operation', operationId);
    }

    const paymentIds = await this.repository.listDuePaymentIdsForReconcile(
      this.repository.executor,
      maxBatch,
    );
    for (const paymentId of paymentIds) {
      if (this.stopped) break;
      await enqueueWork('reconcile_payment', paymentId);
    }

    const pendingRefunds = await this.repository.listDueRefundIdsForReconcile(
      this.repository.executor,
      maxBatch,
    );
    for (const item of pendingRefunds) {
      if (this.stopped) break;
      await enqueueWork('reconcile_refund', item.paymentId);
    }

    return scheduled;
  }

  processProviderEventById(eventId: string): Promise<boolean> {
    if (this.config.provider === 'disabled') return Promise.resolve(false);
    return this.payments.processRecordedEvent(eventId);
  }

  async executeGatewayOperationById(operationId: string): Promise<boolean> {
    if (this.config.provider === 'disabled') return false;
    const op = await this.repository.readOperationById(
      this.repository.executor,
      operationId,
    );
    if (!op) return false;

    if (op.operationType === 'create_intent') {
      return this.reconcileCreateIntentOp(op.id);
    }
    if (op.operationType === 'cancel_intent') {
      return this.payments.tryCancelPaymentIntent(op.paymentId, this.workerId);
    }
    if (op.operationType === 'create_compensating_refund') {
      return this.refunds.executePendingRefundOperation(op.id, this.workerId);
    }
    return false;
  }

  reconcilePaymentById(paymentId: string): Promise<boolean> {
    if (this.config.provider === 'disabled') return Promise.resolve(false);
    return this.reconcileSinglePayment(paymentId);
  }

  async reconcileRefundByPaymentId(paymentId: string): Promise<boolean> {
    if (this.config.provider === 'disabled') return false;
    const refund = await this.repository.readRefundByPaymentId(
      this.repository.executor,
      paymentId,
    );
    if (!refund?.providerRefundId) return false;

    return this.refunds.reconcileKnownRefund(
      refund.paymentId,
      refund.providerRefundId,
      refund.provider,
      refund.providerScope,
    );
  }

  verifyAdminRequestById(paymentId: string): Promise<boolean> {
    return this.verifyAdminRequest(paymentId);
  }

  private async executeSweep(maxBatch: number): Promise<number> {
    let workCount = 0;
    for (const { id } of await this.repository.listDueVerifications(maxBatch)) {
      if (this.stopped) break;
      if (await this.verifyAdminRequestById(id)) workCount++;
    }
    if (this.config.provider === 'disabled') return workCount;

    // 1. Drain unprocessed provider events first.
    const eventIds = await this.repository.listDuePendingEventIds(
      this.repository.executor,
      maxBatch,
    );
    for (const eventId of eventIds) {
      if (this.stopped) break;
      const handled = await this.processProviderEventById(eventId);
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
      const progressed = await this.reconcilePaymentById(paymentId);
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
      const progressed = await this.reconcileRefundByPaymentId(item.paymentId);
      if (progressed) workCount += 1;
    }

    return workCount;
  }

  private async verifyAdminRequest(paymentId: string): Promise<boolean> {
    const circuitOpenDelayMs = this.gateway.getCircuitOpenDelayMs?.() ?? null;
    if (circuitOpenDelayMs !== null && circuitOpenDelayMs > 0) {
      return false;
    }

    const claim = await this.repository.claimVerification(
      paymentId,
      this.workerId,
      this.config.claimLeaseMs,
    );
    if (!claim) return false;

    let intent: GatewayPaymentObservation | null = null;
    let refund: GatewayRefundObservation | null = null;
    let reason: string | null = null;
    let retry = false;
    const scope = {
      provider: claim.provider,
      providerScope: claim.providerScope,
    };
    if (claim.verificationAttempts > this.config.maxRetryAttempts) {
      reason = 'verification_attempts_exhausted';
    } else if (
      claim.provider !== this.gateway.provider ||
      claim.providerScope !== this.gateway.providerScope
    ) {
      reason = 'provider_scope_mismatch';
    } else if (!claim.providerPaymentId) {
      reason = 'provider_payment_unbound';
    } else {
      const providerPaymentId = claim.providerPaymentId;
      try {
        intent = await this.operations.runWithTimeout(() =>
          this.gateway.retrievePaymentIntent({
            ...scope,
            providerPaymentId,
          }),
        );
        reason = this.payments.detectPaymentMismatch(claim, intent);
        const local = await this.repository.readRefundByPaymentId(
          this.repository.executor,
          paymentId,
        );
        if (!reason && local?.providerRefundId) {
          const providerRefundId = local.providerRefundId;
          refund = await this.operations.runWithTimeout(() =>
            this.gateway.retrieveRefund({ ...scope, providerRefundId }),
          );
        }
      } catch (error) {
        const failure = this.operations.classifyError(error);
        reason = failure.code;
        retry =
          (failure.retryable || failure.uncertain) &&
          claim.verificationAttempts < this.config.maxRetryAttempts;
      }
    }

    return this.repository.transactionWithRetry(async (tx) => {
      const current = await this.repository.lockPaymentByCheckoutId(
        tx,
        claim.checkoutId,
      );
      if (
        !current ||
        current.verificationStatus !== 'running' ||
        current.reconcileFenceToken !== claim.reconcileFenceToken
      )
        return false;
      const local = await this.repository.lockRefundByPaymentId(tx, current.id);
      const now = await this.repository.readDatabaseTime(tx);
      if (!reason && intent) {
        reason = this.payments.detectPaymentMismatch(current, intent);
        if (!reason && current.collectionStatus !== intent.collectionStatus)
          reason = 'collection_status_mismatch';
        if (!reason && local) {
          reason = refund
            ? this.refunds.detectRefundMismatch(current, local, refund)
            : 'provider_refund_unverified';
          if (!reason && refund?.status !== local.status)
            reason = 'refund_status_mismatch';
        }
      }
      // The request records read-only findings. Only ordinary orchestration may change financial state.
      await this.repository.updatePayment(tx, current.id, {
        verificationStatus: retry
          ? 'queued'
          : reason
            ? 'review_required'
            : 'verified',
        verificationDueAt: retry
          ? new Date(
              now.getTime() + computeBackoffMs(current.verificationAttempts),
            )
          : null,
        verificationReason: reason,
        verificationCompletedAt: retry ? null : now,
        reconcileClaimOwner: null,
        observedCollectionStatus:
          intent?.collectionStatus ?? current.observedCollectionStatus,
        observedRefundStatus: refund?.status ?? current.observedRefundStatus,
        ...(!retry && reason && !current.reviewRequired
          ? { reviewRequired: true, reviewReasonCode: reason }
          : {}),
        updatedAt: now,
      });
      return true;
    });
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

      if (await this.executeGatewayOperationById(operationId)) {
        executed += 1;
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

      const dbNow = await this.repository.readDatabaseTime(tx);
      const neverSent = op.attemptCount === 0 && op.status === 'pending';
      if (
        neverSent &&
        !payment.providerPaymentId &&
        (checkout.status === 'cancelled' ||
          checkout.status === 'expired' ||
          (checkout.status === 'pending_payment' &&
            checkout.reservationExpiresAt <= dbNow))
      ) {
        const completed = await this.repository.updateOperationWithFence(
          tx,
          op.id,
          op.fenceToken,
          {
            status: 'failed_terminal',
            lastErrorCode: 'checkout_not_payable',
            nextAttemptAt: null,
            updatedAt: dbNow,
          },
        );
        if (!completed) return { kind: 'skip' as const };
        await this.repository.updatePayment(tx, payment.id, {
          collectionStatus: 'cancelled',
          cancelledAt: dbNow,
          nextReconcileAt: null,
          updatedAt: dbNow,
        });
        return { kind: 'skip' as const };
      }
      if (payment.providerPaymentId) {
        // The durable binding proves create succeeded even when its worker lost the response.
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
            updatedAt: dbNow,
          },
        );
        return { kind: 'skip' as const };
      }
      const claimed = await this.operations.claimInTx(tx, op, this.workerId, {
        preserveExistingReview: payment.reviewRequired,
        invalidReason:
          payment.provider !== this.gateway.provider ||
          payment.providerScope !== this.gateway.providerScope
            ? 'provider_scope_mismatch'
            : payment.reviewRequired
              ? 'payment_review_required'
              : undefined,
      });
      return claimed
        ? { kind: 'claim' as const, payment, claimed }
        : { kind: 'skip' as const };
    });

    if (prep.kind === 'skip') return false;
    const { claimed } = prep;
    try {
      const obs = await this.operations.runWithTimeout(() =>
        this.gateway.createPaymentIntent({
          provider: prep.payment.provider,
          providerScope: prep.payment.providerScope,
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
        payment.applicationStatus !== 'pending'
      ) {
        return { kind: 'skip' as const };
      }

      const circuitOpenDelayMs = this.gateway.getCircuitOpenDelayMs?.() ?? null;
      if (circuitOpenDelayMs !== null && circuitOpenDelayMs > 0) {
        await this.repository.updatePayment(tx, payment.id, {
          nextReconcileAt: new Date(dbNow.getTime() + circuitOpenDelayMs),
          updatedAt: dbNow,
        });
        return { kind: 'skip' as const };
      }

      return {
        version: await this.repository.readPaymentVersion(tx, paymentId),
        kind: 'poll' as const,
        provider: payment.provider,
        providerScope: payment.providerScope,
        providerPaymentId: payment.providerPaymentId,
        checkoutNonPayable,
      };
    });

    if (prep.kind === 'cancelled_local') return true;
    if (prep.kind !== 'poll') return false;

    try {
      const obs = await this.operations.runWithTimeout(() =>
        this.gateway.retrievePaymentIntent({
          provider: prep.provider,
          providerScope: prep.providerScope,
          providerPaymentId: prep.providerPaymentId,
        }),
      );
      const applied = await this.payments.applyVerifiedPaymentObservation(obs, {
        expectedPaymentId: paymentId,
        expectedPaymentVersion: prep.version,
        scheduleCancelIfNonPayable: true,
      });

      if (
        applied.matched &&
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
          if (
            p &&
            prep.version ===
              (await this.repository.readPaymentVersion(tx, paymentId))
          ) {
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
          if (
            p &&
            prep.version ===
              (await this.repository.readPaymentVersion(tx, paymentId))
          ) {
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
