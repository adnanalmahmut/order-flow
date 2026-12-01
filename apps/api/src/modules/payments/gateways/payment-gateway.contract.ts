import type {
  PaymentCollectionStatus,
  PaymentCompensationReason,
  PaymentProvider,
  PaymentRefundStatus,
} from '../payments.contract.js';

export const PAYMENT_GATEWAY = Symbol('PAYMENT_GATEWAY');

export interface CreatePaymentIntentInput {
  paymentId: string;
  checkoutId: string;
  customerUserId: string;
  amountMinor: number;
  currency: 'USD';
  idempotencyKey: string;
  requestFingerprint: string;
}

export interface RetrievePaymentIntentInput {
  providerPaymentId: string;
}

export interface CancelPaymentIntentInput {
  paymentId: string;
  checkoutId: string;
  providerPaymentId: string;
  idempotencyKey: string;
}

export interface CreateCompensatingRefundInput {
  paymentId: string;
  checkoutId: string;
  refundId: string;
  providerPaymentId: string;
  amountMinor: number;
  currency: 'USD';
  reason: PaymentCompensationReason;
  idempotencyKey: string;
}

export interface RetrieveRefundInput {
  providerRefundId: string;
}

export interface GatewayPaymentObservation {
  provider: PaymentProvider;
  providerScope: string;
  providerPaymentId: string;
  collectionStatus: Exclude<PaymentCollectionStatus, 'provisioning'>;
  amountMinor: number;
  capturedAmountMinor: number | null;
  currency: string;
  paymentMethodType: string | null;
  captureMethod: string | null;
  liveMode: boolean;
  correlationPaymentId: string | null;
  correlationCheckoutId: string | null;
  observedAt: Date;
  clientSecret: string | null;
  lastErrorCode: string | null;
}

export interface GatewayRefundObservation {
  provider: PaymentProvider;
  providerScope: string;
  providerRefundId: string;
  providerPaymentId: string;
  status: PaymentRefundStatus;
  amountMinor: number;
  currency: string;
  liveMode: boolean;
  correlationPaymentId: string | null;
  correlationRefundId: string | null;
  observedAt: Date;
  failureCode: string | null;
}

/**
 * Provider-neutral gateway port implemented by payment adapters.
 */
export interface PaymentGateway {
  readonly provider: PaymentProvider;
  readonly providerScope: string;
  readonly maxAmountMinor?: number;

  createPaymentIntent(
    input: CreatePaymentIntentInput,
  ): Promise<GatewayPaymentObservation>;

  retrievePaymentIntent(
    input: RetrievePaymentIntentInput,
  ): Promise<GatewayPaymentObservation>;

  cancelPaymentIntent(
    input: CancelPaymentIntentInput,
  ): Promise<GatewayPaymentObservation>;

  createCompensatingRefund(
    input: CreateCompensatingRefundInput,
  ): Promise<GatewayRefundObservation>;

  retrieveRefund(input: RetrieveRefundInput): Promise<GatewayRefundObservation>;
}
