import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import type { z } from 'zod';
import { ApiException } from '../../common/exceptions/api.exception.js';
import { paymentsConfig } from '../../config/index.js';
import type { DatabaseTransaction } from '../../infrastructure/database/database.types.js';
import { CheckoutFacade } from '../checkout/checkout.facade.js';
import {
  checkoutCancelledPayloadSchema,
  checkoutExpiredPayloadSchema,
} from '../messaging/messaging.contract.js';
import { MessagingFacade } from '../messaging/messaging.facade.js';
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
  computeJitteredBackoffMs,
  isRecoverableOperationReviewReason,
  OperationLeaseLostError,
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
  type EventClaim,
  mapCustomerPayment,
  type PaymentLookup,
  type PaymentOperationRow,
  type PaymentProviderEventRow,
  type PaymentRow,
  PaymentsRepository,
} from './payments.repository.js';
import type { paymentListQuerySchema } from './payments.schemas.js';
import {
  assertSupportedPaymentAmount,
  canTransitionCollectionStatus,
} from './payments.state-machine.js';
import {
  annotateActiveSpan,
  SPAN,
  Traced,
} from '../../infrastructure/observability/telemetry.tracing.js';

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
    private readonly messaging: MessagingFacade,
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

  /**
   * Read-only payment backlog snapshot for telemetry. The overdue grace
   * covers two scheduler passes so work waiting for the next pass is not
   * reported as overdue.
   */
  observeBacklog(cap: number) {
    return this.repository.observeBacklog(
      this.repository.executor,
      Math.ceil((this.config.reconciliationIntervalMs * 2) / 1_000),
      cap,
      this.config.maxRetryAttempts,
    );
  }

  observeInvariantGuards() {
    return this.repository.observeInvariantGuards(this.repository.executor);
  }

  listAdminPayments(query: PaymentQuery): Promise<AdminPaymentPage> {
    return this.repository.listAdminPayments(query);
  }

  readAdminPaymentById(paymentId: string): Promise<AdminPaymentDetail> {
    return this.repository.readAdminPaymentById(paymentId);
  }

  @Traced(
    SPAN.paymentCreate,
    (_customerUserId: string, checkoutId: string) => ({
      'orderflow.checkout.id': checkoutId,
    }),
  )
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

      const claimedOp = payment.reviewRequired
        ? null
        : await this.operations.claimInTx(tx, op, `initiate:${randomUUID()}`);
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
        observation = await this.operations.executeOperationWithAdmission(
          txA.op.id,
          txA.op.fenceToken,
          (gw) =>
            gw.createPaymentIntent({
              provider: txA.payment.provider,
              providerScope: txA.payment.providerScope,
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
        if (error instanceof OperationLeaseLostError) {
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
        observation = await this.operations.runReadWithTimeout((gw) =>
          gw.retrievePaymentIntent({
            provider: txA.payment.provider,
            providerScope: txA.payment.providerScope,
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

  @Traced(SPAN.paymentWebhook, () => ({
    'orderflow.payment.provider': 'stripe_test',
  }))
  async handleStripeWebhook(
    rawBody: Buffer,
    signatureHeader: string,
  ): Promise<{ received: true }> {
    if (this.config.provider !== 'stripe_test' || !this.gateway.verifyWebhook) {
      throw new PaymentsException('PAYMENT_PROVIDER_UNAVAILABLE');
    }

    // Signature verification failures throw and are recorded on the span as a
    // sanitized error type; the raw body and signature are never attributes.
    const verified = this.gateway.verifyWebhook(rawBody, signatureHeader);
    annotateActiveSpan({
      'orderflow.webhook.verification': 'verified',
      'orderflow.webhook.event_type': verified.eventType,
    });
    const { duplicate } = await this.repository.transactionWithRetry((tx) =>
      this.repository.insertProviderEvent(tx, {
        id: randomUUID(),
        provider: verified.provider,
        providerScope: verified.providerScope,
        providerEventId: verified.providerEventId,
        eventType: verified.eventType,
        providerObjectType: verified.providerObjectType,
        providerObjectId: verified.providerObjectId,
        correlationPaymentId: verified.correlationPaymentId,
        correlationCheckoutId: verified.correlationCheckoutId,
        chargeIdForRefundLookup: verified.chargeIdForRefundLookup,
        chargeRefundId: verified.chargeRefundId,
        chargeRefundAmountMinor: verified.chargeRefundAmountMinor,
        chargeRefundCurrency: verified.chargeRefundCurrency,
      }),
    );
    // Correlation uses verified internal identifiers, never inbound trace headers.
    annotateActiveSpan({
      'orderflow.webhook.outcome': duplicate ? 'duplicate' : 'recorded',
      ...(verified.correlationPaymentId
        ? { 'orderflow.payment.id': verified.correlationPaymentId }
        : {}),
    });
    return { received: true };
  }

  private async processFinancialReviewEvent(
    initialEvent: PaymentProviderEventRow,
  ) {
    let event = initialEvent;
    const chargeRefund = event.eventType === 'charge.refunded';
    const reason = chargeRefund
      ? 'unexpected_external_refund'
      : 'external_dispute_activity';
    const lookup =
      event.providerObjectType === 'payment_intent'
        ? await this.repository.findPaymentLookupByProviderId(
            this.repository.executor,
            event.provider,
            event.providerScope,
            event.providerObjectId,
          )
        : null;

    if (!lookup) {
      // A signed notice can precede persistence of the intent's local binding.
      const canMatchLater = event.providerObjectType === 'payment_intent';
      await this.markEventStatus(
        event,
        canMatchLater ? 'failed' : 'review_required',
        reason,
        canMatchLater,
      );
      return false;
    }

    let attemptRecorded = false;
    let verifiedRefundId = event.chargeRefundId;
    if (chargeRefund && event.chargeIdForRefundLookup) {
      const local = await this.repository.readRefundByPaymentId(
        this.repository.executor,
        lookup.id,
      );
      if (local?.providerRefundId) {
        try {
          const readRes = await this.operations.runEventReadWithAdmission(
            event,
            (gw) =>
              gw.retrieveRefund({
                provider: event.provider,
                providerScope: event.providerScope,
                providerRefundId: local.providerRefundId!,
              }),
            (started) => {
              event = started;
              attemptRecorded = true;
            },
          );
          if (readRes.kind === 'stale') return false;
          const obs = readRes.value;
          if (
            obs.provider === event.provider &&
            obs.providerScope === event.providerScope &&
            obs.liveMode === false &&
            obs.providerRefundId === local.providerRefundId &&
            obs.providerChargeId === event.chargeIdForRefundLookup &&
            obs.providerPaymentId === event.providerObjectId &&
            obs.status === 'succeeded' &&
            obs.amountMinor === event.chargeRefundAmountMinor &&
            obs.currency.toUpperCase() === event.chargeRefundCurrency &&
            (!obs.correlationRefundId ||
              obs.correlationRefundId === local.id) &&
            (!obs.correlationPaymentId ||
              obs.correlationPaymentId === local.paymentId)
          ) {
            verifiedRefundId = obs.providerRefundId;
          }
        } catch (error) {
          const failure = this.operations.classifyError(error);
          if (failure.code === 'PROVIDER_CIRCUIT_OPEN') {
            await this.markEventStatus(
              event,
              'failed',
              'PROVIDER_CIRCUIT_OPEN',
              true,
              lookup.id,
            );
            return false;
          }
          if (failure.retryable || failure.uncertain) {
            if (event.attemptCount < this.config.maxRetryAttempts) {
              await this.markEventStatus(
                event,
                'failed',
                failure.code,
                true,
                lookup.id,
                true,
              );
              return false;
            }
            // Do not misclassify an expected local refund as an unexpected external refund
            // solely because provider verification could not complete during an outage.
            await this.markEventStatus(
              event,
              'review_required',
              failure.code,
              false,
              lookup.id,
              true,
            );
            return false;
          }
        }
      }
    }

    return this.repository.transactionWithRetry(async (tx) => {
      if (!(await this.repository.lockEventClaim(tx, event))) return false;
      await this.orders.lockCheckout(tx, lookup.checkoutId);
      const payment = await this.repository.lockPaymentByCheckoutId(
        tx,
        lookup.checkoutId,
      );
      if (!payment || payment.id !== lookup.id) return false;
      const now = await this.repository.readDatabaseTime(tx);
      const refund = chargeRefund
        ? await this.repository.lockRefundByPaymentId(tx, payment.id)
        : null;
      const matchesRefund =
        refund &&
        verifiedRefundId !== null &&
        verifiedRefundId === refund.providerRefundId &&
        event.chargeRefundAmountMinor === refund.amountMinor &&
        event.chargeRefundCurrency === refund.currency;
      const awaitingIdentity =
        refund &&
        !refund.providerRefundId &&
        (event.chargeRefundId || event.chargeIdForRefundLookup) &&
        refund.amountMinor === event.chargeRefundAmountMinor &&
        refund.currency === event.chargeRefundCurrency &&
        event.attemptCount < this.config.maxRetryAttempts;
      const status = matchesRefund
        ? 'ignored'
        : awaitingIdentity
          ? 'failed'
          : 'review_required';
      const nextAttempts = attemptRecorded
        ? event.attemptCount
        : event.attemptCount + 1;
      const finished = await this.repository.finishEventClaim(tx, event, {
        processingStatus: status,
        attemptCount: nextAttempts,
        lastErrorCode: matchesRefund ? null : reason,
        paymentId: payment.id,
        processedAt: matchesRefund ? now : null,
        nextAttemptAt: awaitingIdentity
          ? new Date(now.getTime() + computeJitteredBackoffMs(nextAttempts))
          : null,
      });
      if (!finished) return false;
      if (status === 'review_required') {
        await this.repository.updatePayment(tx, payment.id, {
          reviewRequired: true,
          reviewReasonCode: reason,
          nextReconcileAt: null,
          updatedAt: now,
        });
      }
      return true;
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

  @Traced(SPAN.paymentEventProcess, (eventId: string) => ({
    'orderflow.payment.provider_event_id': eventId,
  }))
  async processRecordedEvent(
    eventId: string,
    preverifiedPaymentObs?: GatewayPaymentObservation,
    preverifiedRefundObs?: GatewayRefundObservation,
  ): Promise<boolean> {
    if (!preverifiedPaymentObs && !preverifiedRefundObs) {
      const openDelayMs = this.gateway.getCircuitOpenDelayMs?.() ?? null;
      if (openDelayMs !== null && openDelayMs > 0) {
        await this.repository.deferProviderEventForCircuit(
          eventId,
          openDelayMs,
        );
        return false;
      }
    }

    let event = await this.repository.claimProviderEvent(
      eventId,
      this.config.claimLeaseMs,
    );
    if (!event) return false;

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

    if (
      event.eventType === 'charge.refunded' ||
      event.eventType.startsWith('charge.dispute.')
    ) {
      return this.processFinancialReviewEvent(event);
    }

    if (event.providerObjectType === 'other') {
      await this.markEventStatus(event, 'ignored', null);
      return true;
    }

    const claimedEvent = event;
    let attemptRecorded = false;
    try {
      if (claimedEvent.providerObjectType === 'payment_intent') {
        let obs = preverifiedPaymentObs;
        if (!obs) {
          const readRes = await this.operations.runEventReadWithAdmission(
            claimedEvent,
            (gw) =>
              gw.retrievePaymentIntent({
                provider: claimedEvent.provider,
                providerScope: claimedEvent.providerScope,
                providerPaymentId: claimedEvent.providerObjectId,
              }),
            (started) => {
              event = started;
              attemptRecorded = true;
            },
          );
          if (readRes.kind === 'stale') return false;
          obs = readRes.value;
        }
        if (
          obs.providerPaymentId !== event.providerObjectId ||
          obs.provider !== event.provider ||
          obs.providerScope !== event.providerScope
        ) {
          await this.markEventStatus(
            event,
            'review_required',
            'provider_identity_mismatch',
            false,
            event.paymentId,
            attemptRecorded,
          );
          return false;
        }
        const applied = await this.applyVerifiedPaymentObservation(obs, {
          eventClaim: event,
        });
        if (!applied.matched) {
          await this.markEventStatus(
            event,
            'failed',
            'unmatched_payment_object',
            true,
            event.paymentId,
            attemptRecorded,
          );
          return false;
        }
        await this.markEventStatus(
          event,
          applied.reviewRequired ? 'review_required' : 'processed',
          applied.reviewReasonCode ?? null,
          false,
          applied.paymentId,
          attemptRecorded,
        );
        return !applied.reviewRequired;
      }

      let refundObs = preverifiedRefundObs;
      if (!refundObs) {
        const readRes = await this.operations.runEventReadWithAdmission(
          claimedEvent,
          (gw) =>
            gw.retrieveRefund({
              provider: claimedEvent.provider,
              providerScope: claimedEvent.providerScope,
              providerRefundId: claimedEvent.providerObjectId,
            }),
          (started) => {
            event = started;
            attemptRecorded = true;
          },
        );
        if (readRes.kind === 'stale') return false;
        refundObs = readRes.value;
      }
      if (
        refundObs.providerRefundId !== event.providerObjectId ||
        refundObs.provider !== event.provider ||
        refundObs.providerScope !== event.providerScope
      ) {
        await this.markEventStatus(
          event,
          'review_required',
          'provider_identity_mismatch',
          false,
          event.paymentId,
          attemptRecorded,
        );
        return false;
      }
      const matched = await this.refunds.applyVerifiedRefundObservation(
        refundObs,
        { eventClaim: event },
      );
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
          null,
          attemptRecorded,
        );
        return false;
      }
      await this.markEventStatus(
        event,
        'processed',
        null,
        false,
        lookup?.id ?? null,
        attemptRecorded,
      );
      return true;
    } catch (error) {
      const code = this.operations.classifyError(error).code;
      await this.markEventStatus(
        event,
        'failed',
        code,
        true,
        event.paymentId,
        attemptRecorded,
      );
      return false;
    }
  }

  @Traced(
    SPAN.paymentApply,
    (
      _obs: GatewayPaymentObservation,
      options: { eventClaim?: EventClaim; operationId?: string } = {},
    ) => ({
      'orderflow.payment.observation_source': options.eventClaim
        ? 'provider_event'
        : options.operationId
          ? 'gateway_operation'
          : 'reconciliation',
    }),
  )
  async applyVerifiedPaymentObservation(
    obs: GatewayPaymentObservation,
    options: {
      eventClaim?: EventClaim;
      expectedPaymentVersion?: string;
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
      if (
        options.eventClaim &&
        !(await this.repository.lockEventClaim(tx, options.eventClaim))
      )
        return { matched: false as const };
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
      if (
        options.expectedPaymentVersion &&
        options.expectedPaymentVersion !==
          (await this.repository.readPaymentVersion(tx, lockedPayment.id))
      ) {
        return { matched: false as const };
      }
      let claimedOp: PaymentOperationRow | null = null;
      let opFenceHeld = false;
      if (options.operationId && options.expectedOpFenceToken !== undefined) {
        claimedOp = await this.repository.lockOperationById(
          tx,
          options.operationId,
        );
        opFenceHeld =
          claimedOp !== null &&
          claimedOp.paymentId === lockedPayment.id &&
          claimedOp.status === 'in_progress' &&
          claimedOp.fenceToken === options.expectedOpFenceToken;
      }
      const mismatchReason = this.detectPaymentMismatch(lockedPayment, obs);
      if (mismatchReason) {
        if (
          options.operationId &&
          options.expectedOpFenceToken !== undefined &&
          !opFenceHeld
        ) {
          return { matched: false as const };
        }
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
        if (opFenceHeld && claimedOp) {
          await this.repository.updateOperationWithFence(
            tx,
            claimedOp.id,
            claimedOp.fenceToken,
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

      const createOp =
        claimedOp?.operationType === 'create_intent'
          ? claimedOp
          : await this.repository.lockOperation(
              tx,
              lockedPayment.id,
              'create_intent',
            );
      const cancelOp =
        claimedOp?.operationType === 'cancel_intent'
          ? claimedOp
          : await this.repository.lockOperation(
              tx,
              lockedPayment.id,
              'cancel_intent',
            );
      const refundOp = await this.repository.lockOperation(
        tx,
        lockedPayment.id,
        'create_compensating_refund',
      );
      const providerCancellationConflict =
        lockedPayment.collectionStatus === 'cancelled' &&
        lockedPayment.providerPaymentId !== null &&
        obs.collectionStatus === 'captured';
      const terminalIntentStatus =
        obs.collectionStatus === 'captured' ||
        obs.collectionStatus === 'cancelled';
      // Verified, fully matching provider evidence resolves only prior execution uncertainty on the matching op.
      const clearRecoverableReview =
        lockedPayment.reviewRequired &&
        !providerCancellationConflict &&
        refundOp?.status !== 'review_required' &&
        (isRecoverableOperationReviewReason(
          lockedPayment.reviewReasonCode,
          'create_intent',
          createOp,
        ) ||
          (terminalIntentStatus &&
            isRecoverableOperationReviewReason(
              lockedPayment.reviewReasonCode,
              'cancel_intent',
              cancelOp,
            )));

      let currentPayment = lockedPayment;
      let provisionedNow = false;

      // Safe binding: only bind providerPaymentId when unset & correlation matches authoritatively.
      if (!currentPayment.providerPaymentId) {
        provisionedNow = true;
      }

      if (opFenceHeld && claimedOp) {
        const cancelIncomplete =
          claimedOp.operationType === 'cancel_intent' &&
          obs.collectionStatus !== 'cancelled' &&
          obs.collectionStatus !== 'captured';
        const reason = cancelIncomplete ? 'cancel_intent_unconfirmed' : null;
        const completed = await this.repository.updateOperationWithFence(
          tx,
          claimedOp.id,
          claimedOp.fenceToken,
          {
            status: reason ? 'review_required' : 'succeeded',
            claimOwner: null,
            claimUntil: null,
            nextAttemptAt: null,
            lastErrorCode: reason,
            updatedAt: dbNow,
          },
        );
        if (!completed) return { matched: false as const };
        if (reason && !currentPayment.reviewRequired) {
          currentPayment = await this.repository.updatePayment(
            tx,
            currentPayment.id,
            {
              reviewRequired: true,
              reviewReasonCode: reason,
              nextReconcileAt: null,
              updatedAt: dbNow,
            },
          );
        }
      }

      if (
        createOp &&
        createOp.status !== 'succeeded' &&
        !(opFenceHeld && claimedOp?.operationType === 'create_intent')
      ) {
        await this.repository.updateOperationWithFence(
          tx,
          createOp.id,
          createOp.fenceToken,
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
            ...(providerCancellationConflict
              ? {
                  reviewRequired: true,
                  reviewReasonCode: 'captured_after_cancelled',
                  nextReconcileAt: null,
                }
              : clearRecoverableReview
                ? {
                    reviewRequired: false,
                    reviewReasonCode: null,
                  }
                : {}),
            collectionStatus: 'captured',
            cancelledAt: null,
            capturedAmountMinor: obs.capturedAmountMinor,
            capturedAt: dbNow,
            updatedAt: dbNow,
          },
        );
        captureObservedNow = true;
      } else if (
        currentPayment.collectionStatus !== 'captured' &&
        canTransitionCollectionStatus(
          currentPayment.collectionStatus === 'cancelled' &&
            !currentPayment.providerPaymentId
            ? 'provisioning'
            : currentPayment.collectionStatus,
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
            ...(clearRecoverableReview
              ? { reviewRequired: false, reviewReasonCode: null }
              : {}),
            collectionStatus: obs.collectionStatus,
            cancelledAt: obs.collectionStatus === 'cancelled' ? dbNow : null,
            nextReconcileAt,
            updatedAt: dbNow,
          },
        );
      } else if (clearRecoverableReview) {
        currentPayment = await this.repository.updatePayment(
          tx,
          currentPayment.id,
          {
            reviewRequired: false,
            reviewReasonCode: null,
            updatedAt: dbNow,
          },
        );
      }
      if (
        (currentPayment.collectionStatus === 'captured' ||
          currentPayment.collectionStatus === 'cancelled') &&
        cancelOp &&
        cancelOp.status !== 'succeeded' &&
        !(opFenceHeld && claimedOp?.operationType === 'cancel_intent')
      ) {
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

      if (
        currentPayment.collectionStatus === 'captured' &&
        currentPayment.applicationStatus === 'pending' &&
        !currentPayment.reviewRequired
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
      const claimed = await this.operations.claimInTx(tx, op, workerId, {
        preserveExistingReview: payment.reviewRequired,
        invalidReason:
          payment.provider !== this.gateway.provider ||
          payment.providerScope !== this.gateway.providerScope
            ? 'provider_scope_mismatch'
            : payment.reviewRequired
              ? 'payment_review_required'
              : undefined,
      });
      return claimed ? { payment, claimed } : null;
    });
    if (!prep) return false;
    const { claimed } = prep;

    try {
      const obs = await this.operations.executeOperationWithAdmission(
        claimed.id,
        claimed.fenceToken,
        (gw) =>
          gw.cancelPaymentIntent({
            provider: prep.payment.provider,
            providerScope: prep.payment.providerScope,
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
          const obs = await this.operations.runReadWithTimeout((gw) =>
            gw.retrievePaymentIntent({
              provider: prep.payment.provider,
              providerScope: prep.payment.providerScope,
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

  async processCheckoutLifecycleDelivery(
    deliveryId: string,
    expectedGeneration: number,
  ) {
    return this.messaging.executeTransactionalConsumer(
      deliveryId,
      expectedGeneration,
      'payments.checkout_lifecycle',
      async ({ tx, event, dbNow }) => {
        const checkoutId =
          event.eventType === 'checkout.cancelled.v1'
            ? checkoutCancelledPayloadSchema.parse(event.payload).checkoutId
            : event.eventType === 'checkout.expired.v1'
              ? checkoutExpiredPayloadSchema.parse(event.payload).checkoutId
              : event.aggregateId;

        const checkout = await this.orders.lockCheckout(tx, checkoutId);
        if (!checkout) {
          return { outcome: 'processed' };
        }

        const payment = await this.repository.lockPaymentByCheckoutId(
          tx,
          checkout.id,
        );
        // Never create a payment or disturb existing review/retry state for terminal checkouts.
        if (!payment || payment.reviewRequired) {
          return { outcome: 'processed' };
        }
        if (checkout.status !== 'cancelled' && checkout.status !== 'expired') {
          return { outcome: 'processed' };
        }
        if (
          payment.collectionStatus === 'cancelled' ||
          (payment.collectionStatus === 'captured' &&
            payment.applicationStatus !== 'pending')
        ) {
          return { outcome: 'processed' };
        }

        if (
          payment.providerPaymentId &&
          payment.collectionStatus !== 'captured'
        ) {
          await this.ensureCancelIntentOpInTx(tx, payment, dbNow);
        }

        if (
          payment.nextReconcileAt === null ||
          payment.nextReconcileAt > dbNow
        ) {
          await this.repository.updatePayment(tx, payment.id, {
            nextReconcileAt: dbNow,
            updatedAt: dbNow,
          });
        }

        return { outcome: 'processed' };
      },
    );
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

        if (
          refreshedCheckout?.status !== 'expired' &&
          refreshedCheckout?.status !== 'cancelled'
        ) {
          return this.flagCapturedInconsistency(
            tx,
            payment,
            dbNow,
            'checkout_state_inconsistent',
          );
        }
        const reason: PaymentCompensationReason =
          refreshedCheckout.status === 'cancelled'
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

    if (checkout.status === 'confirmed') {
      return this.flagCapturedInconsistency(
        tx,
        payment,
        dbNow,
        'checkout_state_inconsistent',
      );
    }
    if (checkout.status === 'pending_payment') {
      const expired = await this.checkout.expireCheckoutIfPastDeadline(
        tx,
        checkout.id,
      );
      if (expired?.status !== 'expired') {
        return this.flagCapturedInconsistency(
          tx,
          payment,
          dbNow,
          'checkout_state_inconsistent',
        );
      }
    }

    const reason: PaymentCompensationReason =
      checkout.status === 'cancelled'
        ? 'checkout_cancelled'
        : 'checkout_expired';
    return this.rejectAndScheduleCompensationInTx(tx, payment, reason, dbNow);
  }

  private async flagCapturedInconsistency(
    tx: DatabaseTransaction,
    payment: PaymentRow,
    dbNow: Date,
    reason: string,
  ) {
    const flagged = await this.repository.updatePayment(tx, payment.id, {
      reviewRequired: true,
      reviewReasonCode: reason,
      nextReconcileAt: null,
      updatedAt: dbNow,
    });
    return { payment: flagged, logEvent: 'payment_review_required' as const };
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

  detectPaymentMismatch(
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
    attemptAlreadyRecorded = false,
  ) {
    const isCircuitRejected =
      status === 'failed' && lastErrorCode === 'PROVIDER_CIRCUIT_OPEN';
    const updated = await this.repository.transactionWithRetry(async (tx) => {
      const dbNow = await this.repository.readDatabaseTime(tx);
      if (isCircuitRejected) {
        const delayMs =
          this.gateway.getCircuitOpenDelayMs?.() ?? computeJitteredBackoffMs(1);
        return this.repository.finishEventClaim(tx, event, {
          paymentId: event.paymentId ?? paymentId,
          processingStatus: 'failed',
          attemptCount: event.attemptCount,
          nextAttemptAt: new Date(dbNow.getTime() + delayMs),
          lastErrorCode,
          processedAt: null,
        });
      }

      const nextAttempts = !attemptAlreadyRecorded
        ? event.attemptCount + 1
        : event.attemptCount;
      const terminalFailure =
        status === 'failed' && nextAttempts >= this.config.maxRetryAttempts;
      const effectiveStatus = terminalFailure ? 'review_required' : status;

      return this.repository.finishEventClaim(tx, event, {
        paymentId: event.paymentId ?? paymentId,
        processingStatus: effectiveStatus,
        attemptCount: nextAttempts,
        nextAttemptAt:
          effectiveStatus === 'failed' && scheduleRetry
            ? new Date(dbNow.getTime() + computeJitteredBackoffMs(nextAttempts))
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
