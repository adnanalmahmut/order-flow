import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import type { DatabaseTransaction } from '../../infrastructure/database/database.types.js';
import { OrdersFacade } from '../orders/orders.facade.js';
import {
  type GatewayRefundObservation,
  PAYMENT_GATEWAY,
  type PaymentGateway,
} from './gateways/payment-gateway.contract.js';
import {
  buildOperationFingerprint,
  buildOperationIdempotencyKey,
  computeBackoffMs,
  isRecoverableOperationReviewReason,
  PaymentOperationsService,
} from './payment-operations.service.js';
import type {
  PaymentCompensationReason,
  PaymentProvider,
} from './payments.contract.js';
import {
  type EventClaim,
  type PaymentRefundRow,
  type PaymentRow,
  PaymentsRepository,
} from './payments.repository.js';
import { canTransitionRefundStatus } from './payments.state-machine.js';

@Injectable()
export class PaymentRefundsService {
  constructor(
    @Inject(PAYMENT_GATEWAY)
    private readonly gateway: PaymentGateway,
    private readonly repository: PaymentsRepository,
    private readonly operations: PaymentOperationsService,
    private readonly orders: OrdersFacade,
    private readonly logger: PinoLogger,
  ) {}

  async ensureCompensatingRefundInTx(
    tx: DatabaseTransaction,
    payment: PaymentRow,
    reason: PaymentCompensationReason,
    dbNow: Date,
  ): Promise<{ refund: PaymentRefundRow; created: boolean }> {
    let refund = await this.repository.lockRefundByPaymentId(tx, payment.id);
    let created = false;

    if (!refund) {
      refund = await this.repository.insertRefund(tx, {
        id: randomUUID(),
        paymentId: payment.id,
        provider: payment.provider,
        providerScope: payment.providerScope,
        providerRefundId: null,
        amountMinor: payment.expectedAmountMinor,
        currency: 'USD',
        compensationReason: reason,
        status: 'requested',
        failureCode: null,
        succeededAt: null,
        createdAt: dbNow,
        updatedAt: dbNow,
      });
      created = true;
    }

    const op = await this.repository.lockOperation(
      tx,
      payment.id,
      'create_compensating_refund',
    );
    if (!op) {
      const idempotencyKey = buildOperationIdempotencyKey(
        'create_compensating_refund',
        payment.id,
      );
      await this.repository.insertOperation(tx, {
        id: randomUUID(),
        paymentId: payment.id,
        operationType: 'create_compensating_refund',
        refundId: refund.id,
        idempotencyKey,
        requestFingerprint: buildOperationFingerprint({
          op: 'create_compensating_refund',
          paymentId: payment.id,
          refundId: refund.id,
          providerPaymentId: payment.providerPaymentId,
          amountMinor: payment.expectedAmountMinor,
          currency: 'USD',
          reason,
        }),
        status: 'pending',
        attemptCount: 0,
        firstAttemptAt: null,
        nextAttemptAt: dbNow,
        claimOwner: null,
        claimUntil: null,
        fenceToken: 0,
        lastErrorCode: null,
        createdAt: dbNow,
        updatedAt: dbNow,
      });
    }

    return { refund, created };
  }

  async executePendingRefundOperation(
    operationId: string,
    workerId: string,
  ): Promise<boolean> {
    const precheckOp = await this.repository.readOperationById(
      this.repository.executor,
      operationId,
    );
    if (
      !precheckOp ||
      precheckOp.operationType !== 'create_compensating_refund'
    ) {
      return false;
    }

    const lookup = await this.repository.findPaymentLookupById(
      this.repository.executor,
      precheckOp.paymentId,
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
      const refund = await this.repository.lockRefundByPaymentId(
        tx,
        payment.id,
      );
      const op = await this.repository.lockOperation(
        tx,
        payment.id,
        'create_compensating_refund',
      );
      if (!refund || !op || op.id !== operationId) {
        return { kind: 'skip' as const };
      }
      const dbNow = await this.repository.readDatabaseTime(tx);
      if (op.status === 'succeeded') return { kind: 'skip' as const };
      if (refund.providerRefundId) {
        // Knowing the refund ID resolves the create operation. All further I/O is read-only.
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
        return {
          kind: 'retrieve' as const,
          refund,
          providerRefundId: refund.providerRefundId,
        };
      }
      const invalidReason =
        payment.provider !== this.gateway.provider ||
        payment.providerScope !== this.gateway.providerScope ||
        refund.provider !== payment.provider ||
        refund.providerScope !== payment.providerScope
          ? 'provider_scope_mismatch'
          : payment.collectionStatus !== 'captured' ||
              payment.applicationStatus !== 'rejected' ||
              !payment.providerPaymentId ||
              refund.compensationReason !== payment.rejectionReasonCode ||
              refund.amountMinor !== payment.capturedAmountMinor ||
              refund.currency !== payment.currency
            ? 'refund_payment_mismatch'
            : payment.reviewRequired
              ? 'payment_review_required'
              : undefined;
      const claimed = await this.operations.claimInTx(tx, op, workerId, {
        preserveExistingReview: payment.reviewRequired,
        invalidReason,
      });
      return claimed
        ? { kind: 'create' as const, payment, refund, claimed }
        : { kind: 'skip' as const };
    });

    if (prep.kind === 'skip') return false;
    if (prep.kind === 'retrieve')
      return this.reconcileKnownRefund(
        lookup.id,
        prep.providerRefundId,
        prep.refund.provider,
        prep.refund.providerScope,
      );

    const { payment, refund, claimed } = prep;
    try {
      const obs = await this.operations.runWithTimeout(() =>
        this.gateway.createCompensatingRefund({
          provider: refund.provider,
          providerScope: refund.providerScope,
          paymentId: payment.id,
          checkoutId: payment.checkoutId,
          refundId: refund.id,
          providerPaymentId: payment.providerPaymentId!,
          amountMinor: refund.amountMinor,
          currency: 'USD',
          reason: refund.compensationReason,
          idempotencyKey: claimed.idempotencyKey,
        }),
      );
      return await this.applyVerifiedRefundObservation(obs, {
        expectedPaymentId: payment.id,
        expectedOpFenceToken: claimed.fenceToken,
      });
    } catch (error) {
      await this.operations.recordOperationFailure(
        lookup.checkoutId,
        lookup.id,
        operationId,
        claimed.fenceToken,
        error,
      );
      return false;
    }
  }

  async reconcileKnownRefund(
    paymentId: string,
    providerRefundId: string,
    provider: PaymentProvider,
    providerScope: string,
  ): Promise<boolean> {
    try {
      const obs = await this.operations.runWithTimeout(() =>
        this.gateway.retrieveRefund({
          providerRefundId,
          provider,
          providerScope,
        }),
      );
      return await this.applyVerifiedRefundObservation(obs, {
        expectedPaymentId: paymentId,
      });
    } catch (error) {
      this.logger.warn({
        event: 'payment_reconciliation_failed',
        paymentId,
        provider: this.gateway.provider,
        outcome: this.operations.classifyError(error).code,
      });
      return false;
    }
  }

  async applyVerifiedRefundObservation(
    obs: GatewayRefundObservation,
    {
      eventClaim,
      expectedPaymentId,
      expectedOpFenceToken,
    }: {
      eventClaim?: EventClaim;
      expectedPaymentId?: string;
      expectedOpFenceToken?: number;
    } = {},
  ): Promise<boolean> {
    const lookup = expectedPaymentId
      ? await this.repository.findPaymentLookupById(
          this.repository.executor,
          expectedPaymentId,
        )
      : ((await this.repository.findPaymentLookupByRefundId(
          this.repository.executor,
          obs.provider,
          obs.providerScope,
          obs.providerRefundId,
        )) ??
        (await this.repository.findPaymentLookupByProviderId(
          this.repository.executor,
          obs.provider,
          obs.providerScope,
          obs.providerPaymentId,
        )) ??
        (obs.correlationPaymentId
          ? await this.repository.findPaymentLookupById(
              this.repository.executor,
              obs.correlationPaymentId,
            )
          : null));

    if (!lookup) {
      return false;
    }

    const result = await this.repository.transactionWithRetry(async (tx) => {
      if (eventClaim && !(await this.repository.lockEventClaim(tx, eventClaim)))
        return { outcome: 'missing' as const };
      const checkout = await this.orders.lockCheckout(tx, lookup.checkoutId);
      const payment = await this.repository.lockPaymentByCheckoutId(
        tx,
        lookup.checkoutId,
      );
      if (!checkout || !payment || payment.id !== lookup.id) {
        return { outcome: 'missing' as const };
      }

      const dbNow = await this.repository.readDatabaseTime(tx);
      const refund = await this.repository.lockRefundByPaymentId(
        tx,
        payment.id,
      );
      const op = await this.repository.lockOperation(
        tx,
        payment.id,
        'create_compensating_refund',
      );

      const opFenceHeld =
        expectedOpFenceToken === undefined ||
        (op !== null &&
          op.status === 'in_progress' &&
          op.fenceToken === expectedOpFenceToken);

      if (!refund) {
        if (!opFenceHeld) return { outcome: 'unchanged' as const };
        if (
          eventClaim &&
          !(await this.repository.finishEventClaim(tx, eventClaim, {
            processingStatus: 'review_required',
            paymentId: payment.id,
            lastErrorCode: 'unexpected_external_refund',
            nextAttemptAt: null,
          }))
        )
          return { outcome: 'missing' as const };
        await this.repository.updatePayment(tx, payment.id, {
          reviewRequired: true,
          reviewReasonCode: 'unexpected_external_refund',
          nextReconcileAt: null,
          updatedAt: dbNow,
        });
        return {
          outcome: 'review_required' as const,
          reason: 'unexpected_external_refund',
        };
      }

      const mismatchReason =
        eventClaim &&
        !refund.providerRefundId &&
        obs.correlationRefundId !== refund.id
          ? 'unexpected_external_refund'
          : this.detectRefundMismatch(payment, refund, obs);
      if (mismatchReason) {
        if (!opFenceHeld) return { outcome: 'unchanged' as const };
        if (
          eventClaim &&
          !(await this.repository.finishEventClaim(tx, eventClaim, {
            processingStatus: 'review_required',
            paymentId: payment.id,
            lastErrorCode: mismatchReason,
            nextAttemptAt: null,
          }))
        )
          return { outcome: 'missing' as const };
        await this.repository.updatePayment(tx, payment.id, {
          reviewRequired: true,
          reviewReasonCode: mismatchReason,
          nextReconcileAt: null,
          updatedAt: dbNow,
        });
        if (
          op &&
          op.status !== 'succeeded' &&
          (expectedOpFenceToken === undefined ||
            op.fenceToken === expectedOpFenceToken)
        ) {
          await this.repository.updateOperationWithFence(
            tx,
            op.id,
            op.fenceToken,
            {
              status: 'review_required',
              claimOwner: null,
              claimUntil: null,
              nextAttemptAt: null,
              lastErrorCode: mismatchReason,
              updatedAt: dbNow,
            },
          );
        }
        return { outcome: 'review_required' as const, reason: mismatchReason };
      }

      const clearRecoverableReview =
        payment.reviewRequired &&
        isRecoverableOperationReviewReason(
          payment.reviewReasonCode,
          'create_compensating_refund',
          op,
        );

      if (refund.status === 'succeeded') {
        if (op && op.status !== 'succeeded') {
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
        }
        if (clearRecoverableReview) {
          await this.repository.updatePayment(tx, payment.id, {
            reviewRequired: false,
            reviewReasonCode: null,
            nextReconcileAt: null,
            updatedAt: dbNow,
          });
        }
        return { outcome: 'unchanged' as const };
      }

      if (!canTransitionRefundStatus(refund.status, obs.status)) {
        return { outcome: 'unchanged' as const };
      }

      const nextStatus = obs.status;
      const succeeded = nextStatus === 'succeeded';
      const failed = nextStatus === 'failed';

      await this.repository.updateRefund(tx, refund.id, {
        providerRefundId: refund.providerRefundId ?? obs.providerRefundId,
        status: nextStatus,
        failureCode: failed ? (obs.failureCode ?? 'refund_failed') : null,
        succeededAt: succeeded ? dbNow : null,
        updatedAt: dbNow,
      });

      if (op && op.status !== 'succeeded') {
        await this.repository.updateOperationWithFence(
          tx,
          op.id,
          op.fenceToken,
          {
            status: 'succeeded',
            claimOwner: null,
            claimUntil: null,
            nextAttemptAt: null,
            lastErrorCode: failed ? (obs.failureCode ?? 'refund_failed') : null,
            updatedAt: dbNow,
          },
        );
      }

      await this.repository.updatePayment(tx, payment.id, {
        ...(clearRecoverableReview
          ? { reviewRequired: false, reviewReasonCode: null }
          : {}),
        nextReconcileAt: succeeded
          ? null
          : new Date(dbNow.getTime() + computeBackoffMs(1)),
        updatedAt: dbNow,
      });

      return {
        outcome: succeeded ? ('succeeded' as const) : ('updated' as const),
        refundId: refund.id,
      };
    });

    if (result.outcome === 'succeeded') {
      this.logger.info({
        event: 'payment_refund_succeeded',
        paymentId: lookup.id,
        checkoutId: lookup.checkoutId,
        provider: this.gateway.provider,
        outcome: 'succeeded',
      });
    } else if (result.outcome === 'review_required') {
      this.logger.warn({
        event: 'payment_review_required',
        paymentId: lookup.id,
        checkoutId: lookup.checkoutId,
        provider: this.gateway.provider,
        outcome: result.reason,
      });
    }

    return result.outcome === 'succeeded' || result.outcome === 'updated';
  }

  detectRefundMismatch(
    payment: PaymentRow,
    refund: PaymentRefundRow,
    obs: GatewayRefundObservation,
  ): string | null {
    if (
      payment.applicationStatus !== 'rejected' ||
      payment.collectionStatus !== 'captured' ||
      refund.compensationReason !== payment.rejectionReasonCode ||
      obs.compensationReason !== refund.compensationReason
    )
      return 'refund_reason_mismatch';
    if (
      obs.correlationPaymentId !== payment.id ||
      obs.correlationRefundId !== refund.id ||
      obs.correlationCheckoutId !== payment.checkoutId
    )
      return 'correlation_mismatch';
    if (obs.liveMode) return 'live_mode_rejected';
    if (
      obs.provider !== refund.provider ||
      obs.providerScope !== refund.providerScope ||
      obs.provider !== payment.provider ||
      obs.providerScope !== payment.providerScope
    ) {
      return 'provider_identity_mismatch';
    }
    if (
      payment.providerPaymentId &&
      obs.providerPaymentId !== payment.providerPaymentId
    ) {
      return 'provider_payment_mismatch';
    }
    if (
      refund.providerRefundId &&
      obs.providerRefundId !== refund.providerRefundId
    ) {
      return 'provider_refund_mismatch';
    }
    if (obs.currency.toLowerCase() !== 'usd') {
      return 'currency_mismatch';
    }
    if (
      obs.amountMinor !== refund.amountMinor ||
      obs.amountMinor !== payment.capturedAmountMinor
    ) {
      return 'refund_amount_mismatch';
    }
    if (obs.correlationPaymentId && obs.correlationPaymentId !== payment.id) {
      return 'correlation_mismatch';
    }
    if (obs.correlationRefundId && obs.correlationRefundId !== refund.id) {
      return 'correlation_mismatch';
    }
    return null;
  }
}
