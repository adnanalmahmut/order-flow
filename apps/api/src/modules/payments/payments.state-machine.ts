import {
  PAYMENT_MAX_AMOUNT_MINOR,
  PAYMENT_MIN_AMOUNT_MINOR,
  type PaymentApplicationStatus,
  type PaymentCollectionStatus,
  type PaymentRefundStatus,
} from './payments.contract.js';
import { PaymentsException } from './payments.exception.js';

const COLLECTION_TRANSITIONS: Record<
  PaymentCollectionStatus,
  readonly PaymentCollectionStatus[]
> = {
  provisioning: [
    'provisioning',
    'awaiting_payment',
    'requires_action',
    'processing',
    'captured',
    'cancelled',
  ],
  awaiting_payment: [
    'awaiting_payment',
    'requires_action',
    'processing',
    'captured',
    'cancelled',
  ],
  requires_action: [
    'awaiting_payment',
    'requires_action',
    'processing',
    'captured',
    'cancelled',
  ],
  processing: ['processing', 'requires_action', 'captured', 'cancelled'],
  captured: ['captured'],
  cancelled: ['cancelled'],
};

const APPLICATION_TRANSITIONS: Record<
  PaymentApplicationStatus,
  readonly PaymentApplicationStatus[]
> = {
  pending: ['pending', 'applied', 'rejected'],
  applied: ['applied'],
  rejected: ['rejected'],
};

const REFUND_TRANSITIONS: Record<
  PaymentRefundStatus,
  readonly PaymentRefundStatus[]
> = {
  requested: ['requested', 'processing', 'succeeded', 'failed'],
  processing: ['processing', 'succeeded', 'failed'],
  failed: ['requested', 'processing', 'succeeded', 'failed'],
  succeeded: ['succeeded'],
};

/**
 * Validates integer USD minor-unit bounds before invoking any external provider.
 */
export function assertSupportedPaymentAmount(
  amountMinor: number,
  currency: string,
  providerMaxMinor: number = PAYMENT_MAX_AMOUNT_MINOR,
): void {
  const effectiveMax = Math.min(PAYMENT_MAX_AMOUNT_MINOR, providerMaxMinor);

  if (
    currency !== 'USD' ||
    !Number.isSafeInteger(amountMinor) ||
    amountMinor < PAYMENT_MIN_AMOUNT_MINOR ||
    amountMinor > effectiveMax
  ) {
    throw new PaymentsException('PAYMENT_AMOUNT_UNSUPPORTED');
  }
}

export function canTransitionCollectionStatus(
  from: PaymentCollectionStatus,
  to: PaymentCollectionStatus,
): boolean {
  return COLLECTION_TRANSITIONS[from].includes(to);
}

export function assertValidCollectionTransition(
  from: PaymentCollectionStatus,
  to: PaymentCollectionStatus,
): void {
  if (!canTransitionCollectionStatus(from, to)) {
    throw new PaymentsException('PAYMENT_INVALID_STATE');
  }
}

export function canTransitionApplicationStatus(
  from: PaymentApplicationStatus,
  to: PaymentApplicationStatus,
  collectionStatus: PaymentCollectionStatus,
): boolean {
  if (!APPLICATION_TRANSITIONS[from].includes(to)) {
    return false;
  }
  if (to !== 'pending' && collectionStatus !== 'captured') {
    return false;
  }
  return true;
}

export function assertValidApplicationTransition(
  from: PaymentApplicationStatus,
  to: PaymentApplicationStatus,
  collectionStatus: PaymentCollectionStatus,
): void {
  if (!canTransitionApplicationStatus(from, to, collectionStatus)) {
    throw new PaymentsException('PAYMENT_INVALID_STATE');
  }
}

export function canTransitionRefundStatus(
  from: PaymentRefundStatus,
  to: PaymentRefundStatus,
): boolean {
  return REFUND_TRANSITIONS[from].includes(to);
}

export function assertValidRefundTransition(
  from: PaymentRefundStatus,
  to: PaymentRefundStatus,
): void {
  if (!canTransitionRefundStatus(from, to)) {
    throw new PaymentsException('PAYMENT_REFUND_CONFLICT');
  }
}
