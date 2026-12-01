import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { paymentsConfig } from '../../config/index.js';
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
  PaymentOperationsService,
} from './payment-operations.service.js';
import type { PaymentCompensationReason } from './payments.contract.js';
import {
  type PaymentOperationRow,
  type PaymentRefundRow,
  type PaymentRow,
  PaymentsRepository,
} from './payments.repository.js';
import { canTransitionRefundStatus } from './payments.state-machine.js';

@Injectable()
export class PaymentRefundsService {
  constructor(
    @Inject(paymentsConfig.KEY)
    private readonly config: ConfigType<typeof paymentsConfig>,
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
      if (refund.status === 'succeeded' || op.status === 'succeeded') {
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
      if (
        payment.collectionStatus !== 'captured' ||
        !payment.providerPaymentId
      ) {
        return {
          kind: 'review' as const,
          fenceToken: op.fenceToken,
          reason: 'refund_without_captured_payment',
        };
      }
      if (refund.providerRefundId && op.status === 'uncertain') {
        // Known providerRefundId can be polled via retrieveRefund safely even after 23h.
        return {
          kind: 'retrieve_refund' as const,
          providerRefundId: refund.providerRefundId,
          fenceToken: op.fenceToken,
        };
      }
      if (
        op.status === 'uncertain' &&
        !this.operations.canReplayOperation(op, currentDbNow)
      ) {
        return {
          kind: 'review' as const,
          fenceToken: op.fenceToken,
          reason: 'refund_replay_window_expired',
        };
      }
      return {
        kind: 'claim_and_create' as const,
        payment,
        refund,
        op,
      };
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

    if (prep.kind === 'retrieve_refund') {
      try {
        const obs = await this.operations.runWithTimeout(() =>
          this.gateway.retrieveRefund({
            providerRefundId: prep.providerRefundId,
          }),
        );
        await this.applyVerifiedRefundObservation(obs, prep.fenceToken);
        return true;
      } catch (error) {
        await this.operations.recordOperationFailure(
          lookup.checkoutId,
          lookup.id,
          operationId,
          prep.fenceToken,
          error,
        );
        return false;
      }
    }

    const claimed = await this.operations.claimForExecution(
      operationId,
      workerId,
    );
    if (!claimed) return false;

    const { payment, refund } = prep;
    try {
      const obs = await this.operations.runWithTimeout(() =>
        this.gateway.createCompensatingRefund({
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
      await this.applyVerifiedRefundObservation(obs, claimed.fenceToken);
      return true;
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
  ): Promise<boolean> {
    try {
      const obs = await this.operations.runWithTimeout(() =>
        this.gateway.retrieveRefund({ providerRefundId }),
      );
      return await this.applyVerifiedRefundObservation(obs);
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
    expectedOpFenceToken?: number,
  ): Promise<boolean> {
    const lookup =
      (await this.repository.findPaymentLookupByRefundId(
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
        : null);

    if (!lookup) {
      return false;
    }

    const result = await this.repository.transactionWithRetry(async (tx) => {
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

      if (!refund) {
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

      const mismatchReason = this.detectRefundMismatch(payment, refund, obs);
      if (mismatchReason) {
        await this.repository.updatePayment(tx, payment.id, {
          reviewRequired: true,
          reviewReasonCode: mismatchReason,
          nextReconcileAt: null,
          updatedAt: dbNow,
        });
        if (
          op &&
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

      if (refund.status === 'succeeded') {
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
              status: 'succeeded',
              claimOwner: null,
              claimUntil: null,
              nextAttemptAt: null,
              lastErrorCode: null,
              updatedAt: dbNow,
            },
          );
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

      if (
        op &&
        (expectedOpFenceToken === undefined ||
          op.fenceToken === expectedOpFenceToken)
      ) {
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

  private detectRefundMismatch(
    payment: PaymentRow,
    refund: PaymentRefundRow,
    obs: GatewayRefundObservation,
  ): string | null {
    if (obs.liveMode) return 'live_mode_rejected';
    if (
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
    if (obs.amountMinor !== refund.amountMinor) {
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
