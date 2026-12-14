import type {
  GatewayPaymentObservation,
  GatewayRefundObservation,
} from './gateways/payment-gateway.contract.js';
import type { PaymentGatewayOperationType } from './payments.contract.js';
import type {
  PaymentOperationRow,
  PaymentProviderEventRow,
  PaymentRefundRow,
  PaymentRow,
} from './payments.repository.js';
import { canTransitionCollectionStatus } from './payments.state-machine.js';

type OperationReview = Pick<PaymentOperationRow, 'status' | 'lastErrorCode'>;

export function detectPaymentMismatch(
  payment: Pick<
    PaymentRow,
    | 'id'
    | 'checkoutId'
    | 'provider'
    | 'providerScope'
    | 'providerPaymentId'
    | 'expectedAmountMinor'
  >,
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

const RECOVERABLE_EXECUTION_REVIEW_REASONS = new Set<string>([
  'PROVIDER_TIMEOUT',
  'PROVIDER_TIMEOUT_BEFORE',
  'PROVIDER_TIMEOUT_AFTER',
  'PROVIDER_UNAVAILABLE',
  'PROVIDER_UNEXPECTED_ERROR',
  'STRIPE_PROVIDER_UNAVAILABLE',
  'operation_attempts_exhausted',
]);

/**
 * Only operational uncertainty/exhaustion on the matching operation may be cleared
 * by a subsequent verified provider observation. Financial mismatches, disputes,
 * unexpected refunds, and scope errors are never auto-cleared.
 */
export function isRecoverableOperationReviewReason(
  reasonCode: string | null,
  operationType: PaymentGatewayOperationType,
  op: OperationReview | null,
): boolean {
  if (!reasonCode) return false;
  if (reasonCode === `${operationType}_replay_window_expired`) {
    return op === null || op.status === 'review_required';
  }
  if (
    operationType === 'cancel_intent' &&
    reasonCode === 'cancel_intent_unconfirmed'
  ) {
    return op === null || op.status === 'review_required';
  }
  return (
    RECOVERABLE_EXECUTION_REVIEW_REASONS.has(reasonCode) &&
    op !== null &&
    op.status === 'review_required' &&
    op.lastErrorCode === reasonCode
  );
}

export function assessPaymentReview(
  payment: Pick<
    PaymentRow,
    | 'collectionStatus'
    | 'providerPaymentId'
    | 'reviewRequired'
    | 'reviewReasonCode'
  >,
  obs: GatewayPaymentObservation,
  {
    createOp,
    cancelOp,
    refundOp,
  }: {
    createOp: OperationReview | null;
    cancelOp: OperationReview | null;
    refundOp: OperationReview | null;
  },
) {
  const providerCancellationConflict =
    payment.collectionStatus === 'cancelled' &&
    payment.providerPaymentId !== null &&
    obs.collectionStatus === 'captured';
  const terminalIntentStatus =
    obs.collectionStatus === 'captured' || obs.collectionStatus === 'cancelled';
  // Verified, fully matching provider evidence resolves only prior execution uncertainty on the matching op.
  const clearRecoverableReview =
    payment.reviewRequired &&
    !providerCancellationConflict &&
    refundOp?.status !== 'review_required' &&
    (isRecoverableOperationReviewReason(
      payment.reviewReasonCode,
      'create_intent',
      createOp,
    ) ||
      (terminalIntentStatus &&
        isRecoverableOperationReviewReason(
          payment.reviewReasonCode,
          'cancel_intent',
          cancelOp,
        )));

  if (providerCancellationConflict) return 'conflict';
  return clearRecoverableReview ? 'clear' : 'preserve';
}

export function collectionUpdate(
  payment: PaymentRow,
  obs: GatewayPaymentObservation,
  review: ReturnType<typeof assessPaymentReview>,
  dbNow: Date,
  reconciliationIntervalMs: number,
): Partial<PaymentRow> | null {
  const clear =
    review === 'clear'
      ? { reviewRequired: false, reviewReasonCode: null }
      : null;
  const binding = {
    providerPaymentId: payment.providerPaymentId ?? obs.providerPaymentId,
    updatedAt: dbNow,
  };
  if (payment.collectionStatus !== 'captured') {
    if (obs.collectionStatus === 'captured') {
      return {
        ...binding,
        ...(review === 'conflict'
          ? {
              reviewRequired: true,
              reviewReasonCode: 'captured_after_cancelled',
              nextReconcileAt: null,
            }
          : clear),
        collectionStatus: 'captured',
        cancelledAt: null,
        capturedAmountMinor: obs.capturedAmountMinor,
        capturedAt: dbNow,
      };
    }
    // A local cancellation can precede discovery of the provider intent.
    const from =
      payment.collectionStatus === 'cancelled' && !payment.providerPaymentId
        ? 'provisioning'
        : payment.collectionStatus;
    if (canTransitionCollectionStatus(from, obs.collectionStatus)) {
      const cancelled = obs.collectionStatus === 'cancelled';
      return {
        ...binding,
        ...clear,
        collectionStatus: obs.collectionStatus,
        cancelledAt: cancelled ? dbNow : null,
        nextReconcileAt: cancelled
          ? null
          : new Date(dbNow.getTime() + reconciliationIntervalMs),
      };
    }
  }
  return clear ? { ...clear, updatedAt: dbNow } : null;
}

export function matchesVerifiedRefundObservation(
  event: Pick<
    PaymentProviderEventRow,
    | 'provider'
    | 'providerScope'
    | 'providerObjectId'
    | 'chargeIdForRefundLookup'
    | 'chargeRefundAmountMinor'
    | 'chargeRefundCurrency'
  >,
  local: Pick<PaymentRefundRow, 'id' | 'paymentId' | 'providerRefundId'>,
  obs: GatewayRefundObservation,
): boolean {
  return (
    Boolean(local.providerRefundId) &&
    obs.provider === event.provider &&
    obs.providerScope === event.providerScope &&
    obs.liveMode === false &&
    obs.providerRefundId === local.providerRefundId &&
    obs.providerChargeId === event.chargeIdForRefundLookup &&
    obs.providerPaymentId === event.providerObjectId &&
    obs.status === 'succeeded' &&
    obs.amountMinor === event.chargeRefundAmountMinor &&
    obs.currency.toUpperCase() === event.chargeRefundCurrency &&
    (!obs.correlationRefundId || obs.correlationRefundId === local.id) &&
    (!obs.correlationPaymentId || obs.correlationPaymentId === local.paymentId)
  );
}

export function classifyFinancialReviewOutcome(
  event: Pick<
    PaymentProviderEventRow,
    | 'chargeRefundId'
    | 'chargeIdForRefundLookup'
    | 'chargeRefundAmountMinor'
    | 'chargeRefundCurrency'
    | 'attemptCount'
  >,
  refund: Pick<
    PaymentRefundRow,
    'providerRefundId' | 'amountMinor' | 'currency'
  > | null,
  verifiedRefundId: string | null,
  maxRetryAttempts: number,
): 'ignored' | 'failed' | 'review_required' {
  if (!refund) return 'review_required';
  if (
    verifiedRefundId !== null &&
    verifiedRefundId === refund.providerRefundId &&
    event.chargeRefundAmountMinor === refund.amountMinor &&
    event.chargeRefundCurrency === refund.currency
  ) {
    return 'ignored';
  }
  const awaitingIdentity =
    !refund.providerRefundId &&
    Boolean(event.chargeRefundId || event.chargeIdForRefundLookup) &&
    refund.amountMinor === event.chargeRefundAmountMinor &&
    refund.currency === event.chargeRefundCurrency &&
    event.attemptCount < maxRetryAttempts;
  return awaitingIdentity ? 'failed' : 'review_required';
}
