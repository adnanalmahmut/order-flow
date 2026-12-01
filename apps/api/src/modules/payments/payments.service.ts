import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import type { z } from 'zod';
import { ApiException } from '../../common/exceptions/api.exception.js';
import { paymentsConfig } from '../../config/index.js';
import type { DatabaseTransaction } from '../../infrastructure/database/database.types.js';
import { CheckoutFacade } from '../checkout/checkout.facade.js';
import type { LockedCheckout } from '../orders/orders.contract.js';
import { OrdersFacade } from '../orders/orders.facade.js';
import {
  type GatewayPaymentObservation,
  type GatewayRefundObservation,
  PAYMENT_GATEWAY,
  type PaymentGateway,
  PaymentGatewayError,
} from './gateways/payment-gateway.contract.js';
import {
  buildOperationFingerprint,
  buildOperationIdempotencyKey,
  computeBackoffMs,
  PaymentOperationsService,
} from './payment-operations.service.js';
import { PaymentRefundsService } from './payment-refunds.service.js';
import type {
  AdminPaymentDetail,
  AdminPaymentPage,
  AdminReconcileResponse,
  CustomerPaymentDetail,
  PaymentCompensationReason,
  PaymentProvider,
  PaymentProviderEventObjectType,
  PaymentSessionResponse,
} from './payments.contract.js';
import { PaymentsException } from './payments.exception.js';
import {
  type CustomerEligibility,
  mapCustomerPayment,
  type PaymentLookup,
  type PaymentOperationRow,
  type PaymentProviderEventRow,
  type PaymentRefundRow,
  type PaymentRow,
  PaymentsRepository,
} from './payments.repository.js';
import type { paymentListQuerySchema } from './payments.schemas.js';
import {
  assertSupportedPaymentAmount,
  canTransitionCollectionStatus,
} from './payments.state-machine.js';

type PaymentQuery = z.infer<typeof paymentListQuerySchema>;

export interface RecordProviderEventInput {
  provider: PaymentProvider;
  providerScope: string;
  providerEventId: string;
  eventType: string;
  providerObjectType: PaymentProviderEventObjectType;
  providerObjectId: string;
  correlationPaymentId?: string | null;
  correlationCheckoutId?: string | null;
  paymentObservation?: GatewayPaymentObservation;
  refundObservation?: GatewayRefundObservation;
}

export interface InitiatePaymentResult {
  statusCode: 200 | 202;
  body: PaymentSessionResponse;
}

function isCustomerEligible(account: CustomerEligibility | null): boolean {
  if (!account || !account.emailVerified) return false;
  if (
    account.banned === true &&
    (!account.banExpires || account.banExpires > account.dbNow)
  ) {
    return false;
  }
  return true;
}

function getApiExceptionCode(error: unknown): string | null {
  if (error instanceof ApiException) {
    return (error.getResponse() as { code?: string }).code ?? null;
  }
  return null;
}

@Injectable()
export class PaymentsService {
  constructor(
    @Inject(paymentsConfig.KEY)
    private readonly config: ConfigType<typeof paymentsConfig>,
    @Inject(PAYMENT_GATEWAY)
    private readonly gateway: PaymentGateway,
    private readonly repository: PaymentsRepository,
    private readonly operations: PaymentOperationsService,
    private readonly refunds: PaymentRefundsService,
    private readonly orders: OrdersFacade,
    private readonly checkout: CheckoutFacade,
    private readonly logger: PinoLogger,
  ) {}

  readCustomerPaymentByCheckout(
    customerUserId: string,
    checkoutId: string,
  ): Promise<CustomerPaymentDetail> {
    return this.repository.readCustomerPaymentByCheckout(
      customerUserId,
      checkoutId,
    );
  }

  listAdminPayments(query: PaymentQuery): Promise<AdminPaymentPage> {
    return this.repository.listAdminPayments(query);
  }

  readAdminPaymentById(paymentId: string): Promise<AdminPaymentDetail> {
    return this.repository.readAdminPaymentById(paymentId);
  }

  async initiatePayment(
    customerUserId: string,
    checkoutId: string,
    requestId?: string,
  ): Promise<InitiatePaymentResult> {
    const startedAt = Date.now();

    // Transaction A: validate checkout & eligibility, create/lock payment & durable op, commit before HTTP call.
    const txA = await this.repository.transactionWithRetry(async (tx) => {
      const lockedCheckout = await this.orders.lockCheckout(tx, checkoutId);
      if (!lockedCheckout || lockedCheckout.customerUserId !== customerUserId) {
        throw new PaymentsException('PAYMENT_NOT_FOUND');
      }

      const eligibility = await this.repository.readCustomerEligibility(
        tx,
        customerUserId,
        true,
      );
      if (!isCustomerEligible(eligibility)) {
        throw new PaymentsException('PAYMENT_CUSTOMER_INELIGIBLE');
      }

      if (
        lockedCheckout.status !== 'pending_payment' ||
        lockedCheckout.reservationExpiresAt <= lockedCheckout.dbNow
      ) {
        throw new PaymentsException('PAYMENT_CHECKOUT_NOT_PAYABLE');
      }

      assertSupportedPaymentAmount(
        lockedCheckout.totalAmountMinor,
        lockedCheckout.currency,
        this.gateway.maxAmountMinor,
      );

      if (this.config.provider === 'disabled') {
        throw new PaymentsException('PAYMENT_PROVIDER_UNAVAILABLE');
      }

      let payment = await this.repository.lockPaymentByCheckoutId(
        tx,
        checkoutId,
      );
      let paymentCreated = false;
      const dbNow = await this.repository.readDatabaseTime(tx);

      if (!payment) {
        payment = await this.repository.insertPayment(tx, {
          id: randomUUID(),
          checkoutId: lockedCheckout.id,
          customerUserId,
          provider: this.config.provider,
          providerScope: this.gateway.providerScope,
          providerPaymentId: null,
          expectedAmountMinor: lockedCheckout.totalAmountMinor,
          currency: 'USD',
          collectionStatus: 'provisioning',
          applicationStatus: 'pending',
          createdAt: dbNow,
          updatedAt: dbNow,
        });
        paymentCreated = true;
      } else if (
        payment.provider !== this.config.provider ||
        payment.providerScope !== this.gateway.providerScope
      ) {
        throw new PaymentsException('PAYMENT_PROVIDER_CONFLICT');
      }

      const refund = await this.repository.readRefundByPaymentId(
        tx,
        payment.id,
      );

      let op = await this.repository.lockOperation(
        tx,
        payment.id,
        'create_intent',
      );
      if (!op) {
        op = await this.repository.insertOperation(tx, {
          id: randomUUID(),
          paymentId: payment.id,
          operationType: 'create_intent',
          refundId: null,
          idempotencyKey: buildOperationIdempotencyKey(
            'create_intent',
            payment.id,
          ),
          requestFingerprint: buildOperationFingerprint({
            op: 'create_intent',
            paymentId: payment.id,
            checkoutId: payment.checkoutId,
            customerUserId,
            amountMinor: payment.expectedAmountMinor,
            currency: 'USD',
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

      if (
        payment.collectionStatus === 'captured' ||
        payment.collectionStatus === 'cancelled'
      ) {
        return {
          mode: 'existing_no_secret' as const,
          payment,
          refund,
          paymentCreated,
        };
      }

      if (payment.providerPaymentId) {
        return {
          mode: 'retrieve' as const,
          payment,
          refund,
          providerPaymentId: payment.providerPaymentId,
          paymentCreated,
        };
      }

      const leaseExpired =
        op.status === 'in_progress' &&
        op.claimUntil !== null &&
        op.claimUntil.getTime() <= dbNow.getTime();
      const canClaimInitial =
        (op.status === 'pending' && op.attemptCount === 0) || leaseExpired;

      if (!canClaimInitial || !this.operations.canReplayOperation(op, dbNow)) {
        return {
          mode: 'pending_reconciliation' as const,
          payment,
          refund,
          paymentCreated,
        };
      }

      const claimedOp = await this.repository.updateOperationWithFence(
        tx,
        op.id,
        op.fenceToken,
        {
          status: 'in_progress',
          attemptCount: op.attemptCount + 1,
          firstAttemptAt: op.firstAttemptAt ?? dbNow,
          claimOwner: `initiate:${randomUUID()}`,
          claimUntil: new Date(dbNow.getTime() + this.config.claimLeaseMs),
          fenceToken: op.fenceToken + 1,
          updatedAt: dbNow,
        },
      );

      if (!claimedOp) {
        return {
          mode: 'pending_reconciliation' as const,
          payment,
          refund,
          paymentCreated,
        };
      }

      return {
        mode: 'create' as const,
        payment,
        refund,
        op: claimedOp,
        paymentCreated,
      };
    });

    if (txA.paymentCreated) {
      this.logger.info({
        event: 'payment_created',
        paymentId: txA.payment.id,
        checkoutId,
        requestId,
        provider: this.gateway.provider,
        durationMs: Date.now() - startedAt,
      });
    }

    if (txA.mode === 'existing_no_secret') {
      return {
        statusCode: 200,
        body: {
          outcome: 'existing',
          payment: mapCustomerPayment(txA.payment, txA.refund),
          session: null,
        },
      };
    }

    if (txA.mode === 'pending_reconciliation') {
      return {
        statusCode: 202,
        body: {
          outcome: 'pending_reconciliation',
          payment: mapCustomerPayment(txA.payment, txA.refund),
          session: null,
        },
      };
    }

    // External provider operation strictly outside PostgreSQL transactions.
    let observation: GatewayPaymentObservation;
    const isFreshCreate = txA.mode === 'create';

    if (isFreshCreate) {
      try {
        observation = await this.operations.runWithTimeout(() =>
          this.gateway.createPaymentIntent({
            paymentId: txA.payment.id,
            checkoutId: txA.payment.checkoutId,
            customerUserId,
            amountMinor: txA.payment.expectedAmountMinor,
            currency: 'USD',
            idempotencyKey: txA.op.idempotencyKey,
            requestFingerprint: txA.op.requestFingerprint,
          }),
        );
      } catch (error) {
        const failure = await this.operations.recordOperationFailure(
          checkoutId,
          txA.payment.id,
          txA.op.id,
          txA.op.fenceToken,
          error,
        );
        if (failure.uncertain) {
          const latest = await this.repository.readCustomerPaymentByCheckout(
            customerUserId,
            checkoutId,
          );
          return {
            statusCode: 202,
            body: {
              outcome: 'pending_reconciliation',
              payment: latest,
              session: null,
            },
          };
        }
        throw new PaymentsException(
          failure.retryable
            ? 'PAYMENT_PROVIDER_UNAVAILABLE'
            : 'PAYMENT_PROVIDER_CONFLICT',
        );
      }
    } else {
      try {
        observation = await this.operations.runWithTimeout(() =>
          this.gateway.retrievePaymentIntent({
            providerPaymentId: txA.providerPaymentId,
          }),
        );
      } catch {
        throw new PaymentsException('PAYMENT_PROVIDER_UNAVAILABLE');
      }
    }

    // Transaction B: bind provider payment ID & persist verified state atomically.
    const applied = await this.applyVerifiedPaymentObservation(observation, {
      expectedPaymentId: txA.payment.id,
      operationId: isFreshCreate ? txA.op.id : undefined,
      expectedOpFenceToken: isFreshCreate ? txA.op.fenceToken : undefined,
      requestId,
      scheduleCancelIfNonPayable: true,
    });

    if (applied.provisionedNow) {
      this.logger.info({
        event: 'payment_provisioned',
        paymentId: txA.payment.id,
        checkoutId,
        requestId,
        provider: this.gateway.provider,
        durationMs: Date.now() - startedAt,
      });
    }

    if (applied.reviewRequired) {
      throw new PaymentsException('PAYMENT_RECONCILIATION_REQUIRED');
    }

    if (applied.needsCancelIntent) {
      await this.tryCancelPaymentIntent(txA.payment.id, 'initiate-expired');
      throw new PaymentsException('PAYMENT_CHECKOUT_NOT_PAYABLE');
    }

    if (
      !applied.paymentDto ||
      (!applied.checkoutPayable &&
        applied.paymentDto.collectionStatus !== 'captured')
    ) {
      throw new PaymentsException('PAYMENT_CHECKOUT_NOT_PAYABLE');
    }

    const canReturnSecret =
      applied.checkoutPayable &&
      applied.paymentDto.collectionStatus !== 'captured' &&
      applied.paymentDto.collectionStatus !== 'cancelled' &&
      observation.clientSecret !== null;

    return {
      statusCode: 200,
      body: {
        outcome: isFreshCreate && txA.paymentCreated ? 'ready' : 'existing',
        payment: applied.paymentDto,
        session: canReturnSecret
          ? { clientSecret: observation.clientSecret! }
          : null,
      },
    };
  }

  async handleStripeWebhook(
    rawBody: Buffer,
    signatureHeader: string,
    requestId?: string,
  ): Promise<{ received: true }> {
    if (this.config.provider !== 'stripe_test' || !this.gateway.verifyWebhook) {
      throw new PaymentsException('PAYMENT_PROVIDER_UNAVAILABLE');
    }

    const verified = this.gateway.verifyWebhook(rawBody, signatureHeader);
    const dbNow = await this.repository.readDatabaseTime(
      this.repository.executor,
    );

    const { event, duplicate } = await this.repository.transactionWithRetry(
      (tx) =>
        this.repository.insertProviderEvent(tx, {
          id: randomUUID(),
          provider: verified.provider,
          providerScope: verified.providerScope,
          providerEventId: verified.providerEventId,
          eventType: verified.eventType,
          providerObjectType: verified.providerObjectType,
          providerObjectId: verified.providerObjectId,
          paymentId: null,
          correlationPaymentId: verified.correlationPaymentId,
          correlationCheckoutId: verified.correlationCheckoutId,
          processingStatus: 'received',
          attemptCount: 0,
          nextAttemptAt: null,
          lastErrorCode: null,
          receivedAt: dbNow,
          processedAt: null,
        }),
    );

    if (
      duplicate &&
      (event.processingStatus === 'processed' ||
        event.processingStatus === 'ignored')
    ) {
      return { received: true };
    }

    if (verified.requiresReview) {
      await this.handleWebhookReviewEvent(event, verified, requestId);
      return { received: true };
    }

    try {
      await this.processRecordedEvent(event.id);
    } catch (error) {
      // Durable event receipt is already committed; reconciliation retries processing asynchronously.
      this.logger.warn({
        event: 'payment_reconciliation_failed',
        requestId,
        provider: verified.provider,
        outcome: this.operations.classifyError(error).code,
      });
    }

    return { received: true };
  }

  private async handleWebhookReviewEvent(
    event: PaymentProviderEventRow,
    verified: {
      provider: PaymentProvider;
      providerScope: string;
      providerObjectType: PaymentProviderEventObjectType;
      providerObjectId: string;
      correlationPaymentId: string | null;
      reviewReasonCode: string | null;
    },
    requestId?: string,
  ): Promise<void> {
    const lookup =
      verified.providerObjectType === 'payment_intent'
        ? await this.repository.findPaymentLookupByProviderId(
            this.repository.executor,
            verified.provider,
            verified.providerScope,
            verified.providerObjectId,
          )
        : verified.correlationPaymentId
          ? await this.repository.findPaymentLookupById(
              this.repository.executor,
              verified.correlationPaymentId,
            )
          : null;

    if (!lookup) {
      await this.markEventStatus(
        event,
        'review_required',
        verified.reviewReasonCode ?? 'external_financial_review',
      );
      return;
    }

    const isExpectedCompensatingRefund =
      verified.reviewReasonCode === 'unexpected_external_refund' &&
      (await this.repository.readRefundByPaymentId(
        this.repository.executor,
        lookup.id,
      )) !== null;

    if (isExpectedCompensatingRefund) {
      await this.markEventStatus(event, 'ignored', null, false, lookup.id);
      return;
    }

    const reason = verified.reviewReasonCode ?? 'external_financial_review';
    await this.repository.transactionWithRetry(async (tx) => {
      await this.orders.lockCheckout(tx, lookup.checkoutId);
      const lockedPayment = await this.repository.lockPaymentByCheckoutId(
        tx,
        lookup.checkoutId,
      );
      const txNow = await this.repository.readDatabaseTime(tx);
      if (lockedPayment) {
        await this.repository.updatePayment(tx, lockedPayment.id, {
          reviewRequired: true,
          reviewReasonCode: reason,
          nextReconcileAt: null,
          updatedAt: txNow,
        });
      }
      await this.repository.updateProviderEvent(tx, event.id, {
        paymentId: lookup.id,
        processingStatus: 'review_required',
        attemptCount: event.attemptCount + 1,
        nextAttemptAt: null,
        lastErrorCode: reason,
        processedAt: null,
      });
    });

    this.logger.warn({
      event: 'payment_review_required',
      paymentId: lookup.id,
      checkoutId: lookup.checkoutId,
      requestId,
      provider: verified.provider,
      outcome: reason,
    });
  }

  async recordAndProcessProviderEvent(input: RecordProviderEventInput) {
    const dbNow = await this.repository.readDatabaseTime(
      this.repository.executor,
    );
    const { event, duplicate } = await this.repository.transactionWithRetry(
      (tx) =>
        this.repository.insertProviderEvent(tx, {
          id: randomUUID(),
          provider: input.provider,
          providerScope: input.providerScope,
          providerEventId: input.providerEventId,
          eventType: input.eventType,
          providerObjectType: input.providerObjectType,
          providerObjectId: input.providerObjectId,
          paymentId: null,
          correlationPaymentId: input.correlationPaymentId ?? null,
          correlationCheckoutId: input.correlationCheckoutId ?? null,
          processingStatus: 'received',
          attemptCount: 0,
          nextAttemptAt: null,
          lastErrorCode: null,
          receivedAt: dbNow,
          processedAt: null,
        }),
    );

    if (
      duplicate &&
      (event.processingStatus === 'processed' ||
        event.processingStatus === 'ignored')
    ) {
      return { accepted: true, duplicate: true, eventId: event.id };
    }

    await this.processRecordedEvent(
      event.id,
      input.paymentObservation,
      input.refundObservation,
    );

    return { accepted: true, duplicate, eventId: event.id };
  }

  async processRecordedEvent(
    eventId: string,
    preverifiedPaymentObs?: GatewayPaymentObservation,
    preverifiedRefundObs?: GatewayRefundObservation,
  ): Promise<boolean> {
    const event = await this.repository.readProviderEventById(
      this.repository.executor,
      eventId,
    );
    if (
      !event ||
      event.processingStatus === 'processed' ||
      event.processingStatus === 'ignored'
    ) {
      return false;
    }

    if (
      event.provider !== this.gateway.provider ||
      event.providerScope !== this.gateway.providerScope
    ) {
      await this.markEventStatus(
        event,
        'review_required',
        'provider_scope_mismatch',
      );
      return false;
    }

    if (event.providerObjectType === 'other') {
      await this.markEventStatus(event, 'ignored', null);
      return true;
    }

    try {
      if (event.providerObjectType === 'payment_intent') {
        const obs =
          preverifiedPaymentObs ??
          (await this.operations.runWithTimeout(() =>
            this.gateway.retrievePaymentIntent({
              providerPaymentId: event.providerObjectId,
            }),
          ));
        const applied = await this.applyVerifiedPaymentObservation(obs);
        if (!applied.matched) {
          await this.markEventStatus(
            event,
            'failed',
            'unmatched_payment_object',
            true,
          );
          return false;
        }
        await this.markEventStatus(
          event,
          applied.reviewRequired ? 'review_required' : 'processed',
          applied.reviewReasonCode ?? null,
          false,
          applied.paymentId,
        );
        return !applied.reviewRequired;
      }

      const refundObs =
        preverifiedRefundObs ??
        (await this.operations.runWithTimeout(() =>
          this.gateway.retrieveRefund({
            providerRefundId: event.providerObjectId,
          }),
        ));
      const matched =
        await this.refunds.applyVerifiedRefundObservation(refundObs);
      const lookup = await this.repository.findPaymentLookupByRefundId(
        this.repository.executor,
        refundObs.provider,
        refundObs.providerScope,
        refundObs.providerRefundId,
      );
      if (!matched && !lookup) {
        await this.markEventStatus(
          event,
          'failed',
          'unmatched_refund_object',
          true,
        );
        return false;
      }
      await this.markEventStatus(
        event,
        'processed',
        null,
        false,
        lookup?.id ?? null,
      );
      return true;
    } catch (error) {
      const code = this.operations.classifyError(error).code;
      await this.markEventStatus(event, 'failed', code, true);
      return false;
    }
  }

  async applyVerifiedPaymentObservation(
    obs: GatewayPaymentObservation,
    options: {
      expectedPaymentId?: string;
      operationId?: string;
      expectedOpFenceToken?: number;
      requestId?: string;
      scheduleCancelIfNonPayable?: boolean;
    } = {},
  ): Promise<{
    matched: boolean;
    paymentId?: string;
    paymentDto?: CustomerPaymentDetail;
    provisionedNow: boolean;
    checkoutPayable: boolean;
    reviewRequired: boolean;
    reviewReasonCode?: string | null;
    needsCancelIntent: boolean;
  }> {
    let lookup: PaymentLookup | null = null;
    if (options.expectedPaymentId) {
      lookup = await this.repository.findPaymentLookupById(
        this.repository.executor,
        options.expectedPaymentId,
      );
    } else {
      lookup =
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
          : null) ??
        (obs.correlationCheckoutId
          ? await this.repository.findPaymentLookupByCheckoutId(
              this.repository.executor,
              obs.correlationCheckoutId,
            )
          : null);
    }

    if (!lookup) {
      return {
        matched: false,
        provisionedNow: false,
        checkoutPayable: false,
        reviewRequired: false,
        needsCancelIntent: false,
      };
    }

    const txResult = await this.repository.transactionWithRetry(async (tx) => {
      const lockedCheckout = await this.orders.lockCheckout(
        tx,
        lookup.checkoutId,
      );
      const lockedPayment = await this.repository.lockPaymentByCheckoutId(
        tx,
        lookup.checkoutId,
      );
      if (!lockedCheckout || !lockedPayment || lockedPayment.id !== lookup.id) {
        return { matched: false as const };
      }

      const dbNow = await this.repository.readDatabaseTime(tx);
      const mismatchReason = this.detectPaymentMismatch(lockedPayment, obs);
      if (mismatchReason) {
        const flagged = await this.repository.updatePayment(
          tx,
          lockedPayment.id,
          {
            reviewRequired: true,
            reviewReasonCode: mismatchReason,
            nextReconcileAt: null,
            updatedAt: dbNow,
          },
        );
        if (options.operationId && options.expectedOpFenceToken !== undefined) {
          await this.repository.updateOperationWithFence(
            tx,
            options.operationId,
            options.expectedOpFenceToken,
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
        const refund = await this.repository.readRefundByPaymentId(
          tx,
          lockedPayment.id,
        );
        return {
          matched: true as const,
          payment: flagged,
          refund,
          provisionedNow: false,
          checkoutPayable: false,
          reviewRequired: true,
          reviewReasonCode: mismatchReason,
          needsCancelIntent: false,
          logEvent: 'payment_review_required' as const,
        };
      }

      let currentPayment = lockedPayment;
      let provisionedNow = false;

      // Safe binding: only bind providerPaymentId when unset & correlation matches authoritatively.
      if (!currentPayment.providerPaymentId) {
        provisionedNow = true;
      }

      // Complete create_intent op if caller passed its fence token.
      if (options.operationId && options.expectedOpFenceToken !== undefined) {
        await this.repository.updateOperationWithFence(
          tx,
          options.operationId,
          options.expectedOpFenceToken,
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

      // Cancelled local payment receiving a late capture requires explicit review.
      if (
        currentPayment.collectionStatus === 'cancelled' &&
        obs.collectionStatus === 'captured'
      ) {
        const flagged = await this.repository.updatePayment(
          tx,
          currentPayment.id,
          {
            reviewRequired: true,
            reviewReasonCode: 'captured_after_cancelled',
            nextReconcileAt: null,
            updatedAt: dbNow,
          },
        );
        const refund = await this.repository.readRefundByPaymentId(
          tx,
          flagged.id,
        );
        return {
          matched: true as const,
          payment: flagged,
          refund,
          provisionedNow,
          checkoutPayable: false,
          reviewRequired: true,
          reviewReasonCode: 'captured_after_cancelled',
          needsCancelIntent: false,
          logEvent: 'payment_review_required' as const,
        };
      }

      let logEvent:
        | 'payment_applied'
        | 'payment_compensation_required'
        | 'payment_review_required'
        | null = null;
      let captureObservedNow = false;

      if (
        obs.collectionStatus === 'captured' &&
        currentPayment.collectionStatus !== 'captured'
      ) {
        currentPayment = await this.repository.updatePayment(
          tx,
          currentPayment.id,
          {
            providerPaymentId:
              currentPayment.providerPaymentId ?? obs.providerPaymentId,
            collectionStatus: 'captured',
            capturedAmountMinor: obs.capturedAmountMinor,
            capturedAt: dbNow,
            updatedAt: dbNow,
          },
        );
        captureObservedNow = true;
      } else if (
        currentPayment.collectionStatus !== 'captured' &&
        currentPayment.collectionStatus !== 'cancelled' &&
        canTransitionCollectionStatus(
          currentPayment.collectionStatus,
          obs.collectionStatus,
        )
      ) {
        const nextReconcileAt =
          obs.collectionStatus === 'cancelled'
            ? null
            : new Date(dbNow.getTime() + this.config.reconciliationIntervalMs);
        currentPayment = await this.repository.updatePayment(
          tx,
          currentPayment.id,
          {
            providerPaymentId:
              currentPayment.providerPaymentId ?? obs.providerPaymentId,
            collectionStatus: obs.collectionStatus,
            cancelledAt: obs.collectionStatus === 'cancelled' ? dbNow : null,
            nextReconcileAt,
            updatedAt: dbNow,
          },
        );

        if (obs.collectionStatus === 'cancelled') {
          const cancelOp = await this.repository.lockOperation(
            tx,
            currentPayment.id,
            'cancel_intent',
          );
          if (cancelOp && cancelOp.status !== 'succeeded') {
            await this.repository.updateOperationWithFence(
              tx,
              cancelOp.id,
              cancelOp.fenceToken,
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
        }
      }

      if (
        currentPayment.collectionStatus === 'captured' &&
        currentPayment.applicationStatus === 'pending'
      ) {
        const outcome = await this.applyCapturedPaymentInTx(
          tx,
          lockedCheckout,
          currentPayment,
          dbNow,
        );
        currentPayment = outcome.payment;
        logEvent = outcome.logEvent;
      }

      const latestCheckout = await this.orders.lockCheckout(
        tx,
        lockedCheckout.id,
      );
      const checkoutPayable =
        latestCheckout !== null &&
        latestCheckout.status === 'pending_payment' &&
        latestCheckout.reservationExpiresAt > latestCheckout.dbNow;

      let needsCancelIntent = false;
      if (
        options.scheduleCancelIfNonPayable &&
        !checkoutPayable &&
        currentPayment.collectionStatus !== 'captured' &&
        currentPayment.collectionStatus !== 'cancelled' &&
        currentPayment.providerPaymentId
      ) {
        await this.ensureCancelIntentOpInTx(tx, currentPayment, dbNow);
        needsCancelIntent = true;
      }

      const refund = await this.repository.readRefundByPaymentId(
        tx,
        currentPayment.id,
      );

      return {
        matched: true as const,
        payment: currentPayment,
        refund,
        provisionedNow,
        checkoutPayable,
        reviewRequired: currentPayment.reviewRequired,
        reviewReasonCode: currentPayment.reviewReasonCode,
        needsCancelIntent,
        captureObservedNow,
        logEvent,
      };
    });

    if (!txResult.matched) {
      return {
        matched: false,
        provisionedNow: false,
        checkoutPayable: false,
        reviewRequired: false,
        needsCancelIntent: false,
      };
    }

    if (txResult.captureObservedNow) {
      this.logger.info({
        event: 'payment_capture_observed',
        paymentId: txResult.payment.id,
        checkoutId: txResult.payment.checkoutId,
        requestId: options.requestId,
        provider: this.gateway.provider,
        outcome: 'captured',
      });
    }

    if (txResult.logEvent === 'payment_applied') {
      this.logger.info({
        event: 'payment_applied',
        paymentId: txResult.payment.id,
        checkoutId: txResult.payment.checkoutId,
        requestId: options.requestId,
        provider: this.gateway.provider,
        outcome: 'applied',
      });
      this.checkout.logCheckoutConfirmed({
        checkoutId: txResult.payment.checkoutId,
        requestId: options.requestId,
        actorUserId: txResult.payment.customerUserId,
        totalAmountMinor: txResult.payment.expectedAmountMinor,
      });
    } else if (txResult.logEvent === 'payment_compensation_required') {
      this.logger.warn({
        event: 'payment_compensation_required',
        paymentId: txResult.payment.id,
        checkoutId: txResult.payment.checkoutId,
        requestId: options.requestId,
        provider: this.gateway.provider,
        outcome:
          txResult.payment.rejectionReasonCode ?? 'compensation_required',
      });
      this.logger.info({
        event: 'payment_refund_requested',
        paymentId: txResult.payment.id,
        checkoutId: txResult.payment.checkoutId,
        requestId: options.requestId,
        provider: this.gateway.provider,
        outcome: 'requested',
      });
    } else if (txResult.logEvent === 'payment_review_required') {
      this.logger.warn({
        event: 'payment_review_required',
        paymentId: txResult.payment.id,
        checkoutId: txResult.payment.checkoutId,
        requestId: options.requestId,
        provider: this.gateway.provider,
        outcome: txResult.reviewReasonCode ?? 'review_required',
      });
    }

    return {
      matched: true,
      paymentId: txResult.payment.id,
      paymentDto: mapCustomerPayment(txResult.payment, txResult.refund),
      provisionedNow: txResult.provisionedNow,
      checkoutPayable: txResult.checkoutPayable,
      reviewRequired: txResult.reviewRequired,
      reviewReasonCode: txResult.reviewReasonCode,
      needsCancelIntent: txResult.needsCancelIntent,
    };
  }

  async ensureCancelIntentOpInTx(
    tx: DatabaseTransaction,
    payment: PaymentRow,
    dbNow: Date,
  ): Promise<PaymentOperationRow | null> {
    if (!payment.providerPaymentId) return null;
    const existing = await this.repository.lockOperation(
      tx,
      payment.id,
      'cancel_intent',
    );
    if (existing) return existing;

    return this.repository.insertOperation(tx, {
      id: randomUUID(),
      paymentId: payment.id,
      operationType: 'cancel_intent',
      refundId: null,
      idempotencyKey: buildOperationIdempotencyKey('cancel_intent', payment.id),
      requestFingerprint: buildOperationFingerprint({
        op: 'cancel_intent',
        paymentId: payment.id,
        providerPaymentId: payment.providerPaymentId,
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

  async tryCancelPaymentIntent(
    paymentId: string,
    workerId: string,
  ): Promise<boolean> {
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
        return null;
      }
      if (
        payment.collectionStatus === 'captured' ||
        payment.collectionStatus === 'cancelled'
      ) {
        return null;
      }
      if (!payment.providerPaymentId) {
        return null;
      }
      const dbNow = await this.repository.readDatabaseTime(tx);
      const op = await this.ensureCancelIntentOpInTx(tx, payment, dbNow);
      if (!op || op.status === 'succeeded' || op.status === 'review_required') {
        return null;
      }
      return { payment, op };
    });

    if (!prep) return false;

    const claimed = await this.operations.claimForExecution(
      prep.op.id,
      workerId,
    );
    if (!claimed) return false;

    try {
      const obs = await this.operations.runWithTimeout(() =>
        this.gateway.cancelPaymentIntent({
          paymentId: prep.payment.id,
          checkoutId: prep.payment.checkoutId,
          providerPaymentId: prep.payment.providerPaymentId!,
          idempotencyKey: claimed.idempotencyKey,
        }),
      );
      await this.applyVerifiedPaymentObservation(obs, {
        expectedPaymentId: prep.payment.id,
        operationId: claimed.id,
        expectedOpFenceToken: claimed.fenceToken,
      });
      return true;
    } catch (error) {
      if (
        error instanceof PaymentGatewayError &&
        error.code === 'INTENT_ALREADY_CAPTURED'
      ) {
        // Capture won the race on provider side; retrieve authoritative capture & compensate.
        try {
          const obs = await this.operations.runWithTimeout(() =>
            this.gateway.retrievePaymentIntent({
              providerPaymentId: prep.payment.providerPaymentId!,
            }),
          );
          await this.applyVerifiedPaymentObservation(obs, {
            expectedPaymentId: prep.payment.id,
            operationId: claimed.id,
            expectedOpFenceToken: claimed.fenceToken,
          });
          return true;
        } catch (retrieveErr) {
          await this.operations.recordOperationFailure(
            lookup.checkoutId,
            lookup.id,
            claimed.id,
            claimed.fenceToken,
            retrieveErr,
          );
          return false;
        }
      }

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

  async requestAdminReconciliation(
    paymentId: string,
    actorUserId: string,
    requestId?: string,
  ): Promise<AdminReconcileResponse> {
    const updated = await this.repository.transactionWithRetry(async (tx) => {
      const dbNow = await this.repository.readDatabaseTime(tx);
      return this.repository.requestAdminReconciliation(tx, paymentId, dbNow);
    });

    this.logger.info({
      event: 'payment_reconciliation_requested',
      paymentId: updated.id,
      checkoutId: updated.checkoutId,
      requestId,
      actorUserId,
      provider: updated.provider,
    });

    return {
      paymentId: updated.id,
      status: 'queued',
      requestedAt: updated.reconciliationRequestedAt!.toISOString(),
    };
  }

  private async applyCapturedPaymentInTx(
    tx: DatabaseTransaction,
    checkout: LockedCheckout,
    payment: PaymentRow,
    dbNow: Date,
  ): Promise<{
    payment: PaymentRow;
    logEvent:
      | 'payment_applied'
      | 'payment_compensation_required'
      | 'payment_review_required';
  }> {
    if (
      checkout.status === 'pending_payment' &&
      checkout.reservationExpiresAt > checkout.dbNow
    ) {
      try {
        await this.checkout.confirmPaidCheckout(tx, {
          checkoutId: checkout.id,
          expectedAmountMinor: payment.expectedAmountMinor,
          expectedCurrency: 'USD',
          actorUserId: payment.customerUserId,
        });

        const applied = await this.repository.updatePayment(tx, payment.id, {
          applicationStatus: 'applied',
          appliedAt: dbNow,
          nextReconcileAt: null,
          updatedAt: dbNow,
        });
        return { payment: applied, logEvent: 'payment_applied' };
      } catch (error) {
        const code = getApiExceptionCode(error);
        if (code !== 'CHECKOUT_EXPIRED' && code !== 'CHECKOUT_INVALID_STATE') {
          // Transient DB/infra failure rolls back cleanly without wrongly triggering a refund.
          throw error;
        }

        const refreshedCheckout =
          code === 'CHECKOUT_EXPIRED'
            ? await this.checkout.expireCheckoutIfPastDeadline(tx, checkout.id)
            : await this.orders.lockCheckout(tx, checkout.id);

        const reason: PaymentCompensationReason =
          refreshedCheckout?.status === 'cancelled'
            ? 'checkout_cancelled'
            : 'checkout_expired';

        return this.rejectAndScheduleCompensationInTx(
          tx,
          payment,
          reason,
          dbNow,
        );
      }
    }

    if (checkout.status === 'pending_payment') {
      await this.checkout.expireCheckoutIfPastDeadline(tx, checkout.id);
    }

    const reason: PaymentCompensationReason =
      checkout.status === 'cancelled'
        ? 'checkout_cancelled'
        : 'checkout_expired';
    return this.rejectAndScheduleCompensationInTx(tx, payment, reason, dbNow);
  }

  private async rejectAndScheduleCompensationInTx(
    tx: DatabaseTransaction,
    payment: PaymentRow,
    reason: PaymentCompensationReason,
    dbNow: Date,
  ) {
    const rejected = await this.repository.updatePayment(tx, payment.id, {
      applicationStatus: 'rejected',
      rejectionReasonCode: reason,
      nextReconcileAt: dbNow,
      updatedAt: dbNow,
    });

    await this.refunds.ensureCompensatingRefundInTx(
      tx,
      rejected,
      reason,
      dbNow,
    );
    return {
      payment: rejected,
      logEvent: 'payment_compensation_required' as const,
    };
  }

  private detectPaymentMismatch(
    payment: PaymentRow,
    obs: GatewayPaymentObservation,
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
      !payment.providerPaymentId &&
      (obs.correlationPaymentId !== payment.id ||
        obs.correlationCheckoutId !== payment.checkoutId)
    ) {
      return 'correlation_mismatch';
    }
    if (obs.correlationPaymentId && obs.correlationPaymentId !== payment.id) {
      return 'correlation_mismatch';
    }
    if (
      obs.correlationCheckoutId &&
      obs.correlationCheckoutId !== payment.checkoutId
    ) {
      return 'correlation_mismatch';
    }
    if (obs.currency.toLowerCase() !== 'usd') {
      return 'currency_mismatch';
    }
    if (obs.amountMinor !== payment.expectedAmountMinor) {
      return 'amount_mismatch';
    }
    if (obs.captureMethod && obs.captureMethod !== 'automatic') {
      return 'unsupported_capture_method';
    }
    if (obs.paymentMethodType && obs.paymentMethodType !== 'card') {
      return 'unsupported_payment_method';
    }
    if (
      obs.collectionStatus === 'captured' &&
      obs.capturedAmountMinor !== payment.expectedAmountMinor
    ) {
      return 'captured_amount_mismatch';
    }
    return null;
  }

  private async markEventStatus(
    event: PaymentProviderEventRow,
    status: 'processed' | 'ignored' | 'failed' | 'review_required',
    lastErrorCode: string | null,
    scheduleRetry = false,
    paymentId: string | null = event.paymentId,
  ) {
    const updated = await this.repository.transactionWithRetry(async (tx) => {
      const locked = await this.repository.readProviderEventById(tx, event.id);
      if (
        !locked ||
        locked.processingStatus === 'processed' ||
        locked.processingStatus === 'ignored'
      ) {
        return null;
      }

      const dbNow = await this.repository.readDatabaseTime(tx);
      const nextAttempts = locked.attemptCount + 1;
      const terminalFailure =
        status === 'failed' && nextAttempts >= this.config.maxRetryAttempts;
      const effectiveStatus = terminalFailure ? 'review_required' : status;

      return this.repository.updateProviderEvent(tx, locked.id, {
        paymentId: locked.paymentId ?? paymentId,
        processingStatus: effectiveStatus,
        attemptCount: nextAttempts,
        nextAttemptAt:
          effectiveStatus === 'failed' && scheduleRetry
            ? new Date(dbNow.getTime() + computeBackoffMs(nextAttempts))
            : null,
        lastErrorCode,
        processedAt:
          effectiveStatus === 'processed' || effectiveStatus === 'ignored'
            ? dbNow
            : null,
      });
    });

    if (updated?.processingStatus === 'review_required') {
      this.logger.warn({
        event: 'payment_review_required',
        paymentId: updated.paymentId,
        provider: updated.provider,
        outcome: lastErrorCode ?? 'event_review_required',
      });
    }
  }
}
