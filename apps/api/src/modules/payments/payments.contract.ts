export const PAYMENT_MIN_AMOUNT_MINOR = 50;
export const PAYMENT_MAX_AMOUNT_MINOR = 99_999_999;

export type PaymentProvider = 'simulated' | 'stripe_test';

export type PaymentCollectionStatus =
  | 'provisioning'
  | 'awaiting_payment'
  | 'requires_action'
  | 'processing'
  | 'captured'
  | 'cancelled';

export type PaymentApplicationStatus = 'pending' | 'applied' | 'rejected';

export type PaymentRefundStatus =
  'requested' | 'processing' | 'succeeded' | 'failed';

export type PaymentCompensationReason =
  'checkout_expired' | 'checkout_cancelled';

export type PaymentGatewayOperationType =
  'create_intent' | 'cancel_intent' | 'create_compensating_refund';

export type PaymentGatewayOperationStatus =
  | 'pending'
  | 'in_progress'
  | 'succeeded'
  | 'uncertain'
  | 'failed_terminal'
  | 'review_required';

export type PaymentProviderEventObjectType =
  'payment_intent' | 'refund' | 'other';

export type PaymentProviderEventStatus =
  'received' | 'processed' | 'ignored' | 'failed' | 'review_required';

export interface CustomerPaymentRefundDetail {
  id: string;
  amountMinor: number;
  currency: 'USD';
  compensationReason: PaymentCompensationReason;
  status: PaymentRefundStatus;
  succeededAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerPaymentDetail {
  id: string;
  checkoutId: string;
  provider: PaymentProvider;
  expectedAmountMinor: number;
  currency: 'USD';
  collectionStatus: PaymentCollectionStatus;
  applicationStatus: PaymentApplicationStatus;
  capturedAmountMinor: number | null;
  capturedAt: string | null;
  appliedAt: string | null;
  cancelledAt: string | null;
  rejectionReasonCode: string | null;
  createdAt: string;
  updatedAt: string;
  refund: CustomerPaymentRefundDetail | null;
}

export interface AdminPaymentRefundDetail extends CustomerPaymentRefundDetail {
  provider: PaymentProvider;
  providerScope: string;
  providerRefundId: string | null;
  failureCode: string | null;
}

export interface AdminPaymentOperationSummary {
  id: string;
  operationType: PaymentGatewayOperationType;
  refundId: string | null;
  status: PaymentGatewayOperationStatus;
  attemptCount: number;
  firstAttemptAt: string | null;
  nextAttemptAt: string | null;
  lastErrorCode: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminPaymentDetail {
  id: string;
  checkoutId: string;
  customerUserId: string;
  provider: PaymentProvider;
  providerScope: string;
  providerPaymentId: string | null;
  expectedAmountMinor: number;
  currency: 'USD';
  collectionStatus: PaymentCollectionStatus;
  applicationStatus: PaymentApplicationStatus;
  capturedAmountMinor: number | null;
  capturedAt: string | null;
  appliedAt: string | null;
  cancelledAt: string | null;
  rejectionReasonCode: string | null;
  reviewRequired: boolean;
  reviewReasonCode: string | null;
  reconciliationRequestedAt: string | null;
  verificationStatus:
    'queued' | 'running' | 'verified' | 'review_required' | null;
  verificationReason: string | null;
  verificationCompletedAt: string | null;
  observedCollectionStatus: string | null;
  observedRefundStatus: string | null;
  nextReconcileAt: string | null;
  createdAt: string;
  updatedAt: string;
  refund: AdminPaymentRefundDetail | null;
  operations: AdminPaymentOperationSummary[];
}

export interface AdminPaymentPage {
  items: AdminPaymentDetail[];
  nextCursor: string | null;
}

export interface PaymentSessionResponse {
  outcome: 'ready' | 'existing' | 'pending_reconciliation';
  payment: CustomerPaymentDetail;
  session: { clientSecret: string } | null;
}

export interface AdminReconcileResponse {
  paymentId: string;
  status: 'queued';
  requestedAt: string;
}
