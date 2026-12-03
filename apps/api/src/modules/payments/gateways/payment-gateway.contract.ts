import type {
  PaymentCollectionStatus,
  PaymentCompensationReason,
  PaymentProvider,
  PaymentProviderEventObjectType,
  PaymentRefundStatus,
} from '../payments.contract.js';
import { PaymentsException } from '../payments.exception.js';

export const SIMULATED_GATEWAY_STORE = Symbol('SIMULATED_GATEWAY_STORE');
export const PAYMENT_GATEWAY = Symbol('PAYMENT_GATEWAY');

export class PaymentGatewayError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
    readonly uncertain: boolean,
    message = code,
  ) {
    super(message);
    this.name = 'PaymentGatewayError';
  }
}

export interface GatewayIdentity {
  provider: PaymentProvider;
  providerScope: string;
}

export function assertGatewayIdentity(
  expected: GatewayIdentity,
  active: GatewayIdentity,
): void {
  if (
    expected.provider !== active.provider ||
    expected.providerScope !== active.providerScope
  ) {
    throw new PaymentGatewayError(
      'PAYMENT_PROVIDER_SCOPE_MISMATCH',
      false,
      false,
    );
  }
}

export interface CreatePaymentIntentInput extends GatewayIdentity {
  paymentId: string;
  checkoutId: string;
  customerUserId: string;
  amountMinor: number;
  currency: 'USD';
  idempotencyKey: string;
  requestFingerprint: string;
}

export interface RetrievePaymentIntentInput extends GatewayIdentity {
  providerPaymentId: string;
}

export interface CancelPaymentIntentInput extends GatewayIdentity {
  paymentId: string;
  checkoutId: string;
  providerPaymentId: string;
  idempotencyKey: string;
}

export interface CreateCompensatingRefundInput extends GatewayIdentity {
  paymentId: string;
  checkoutId: string;
  refundId: string;
  providerPaymentId: string;
  amountMinor: number;
  currency: 'USD';
  reason: PaymentCompensationReason;
  idempotencyKey: string;
}

export interface RetrieveRefundInput extends GatewayIdentity {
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
  providerChargeId?: string | null;
  providerPaymentId: string;
  status: PaymentRefundStatus;
  amountMinor: number;
  currency: string;
  liveMode: boolean;
  correlationPaymentId: string | null;
  correlationRefundId: string | null;
  correlationCheckoutId: string | null;
  compensationReason: string | null;
  observedAt: Date;
  failureCode: string | null;
}

export interface VerifiedWebhookEvent {
  provider: PaymentProvider;
  providerScope: string;
  providerEventId: string;
  eventType: string;
  providerObjectType: PaymentProviderEventObjectType;
  providerObjectId: string;
  correlationPaymentId: string | null;
  correlationCheckoutId: string | null;
  chargeIdForRefundLookup: string | null;
  chargeRefundId: string | null;
  chargeRefundAmountMinor: number | null;
  chargeRefundCurrency: string | null;
  requiresReview: boolean;
  reviewReasonCode: string | null;
}

export type GatewayCircuitAdmission =
  | {
      admitted: true;
      execute<T>(work: (rawGateway: PaymentGateway) => Promise<T>): Promise<T>;
      cancel(): void;
    }
  | {
      admitted: false;
      openDelayMs: number;
    };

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

  getCircuitOpenDelayMs?(): number | null;

  acquireCircuitAdmission?(): GatewayCircuitAdmission;

  verifyWebhook?(
    rawBody: Buffer,
    signatureHeader: string,
  ): VerifiedWebhookEvent;
}

/**
 * Fail-closed gateway bound when PAYMENTS_PROVIDER=disabled.
 */
export class DisabledPaymentGateway implements PaymentGateway {
  readonly provider: PaymentProvider = 'simulated';
  readonly providerScope = 'disabled';

  createPaymentIntent(): Promise<GatewayPaymentObservation> {
    return Promise.reject(
      new PaymentsException('PAYMENT_PROVIDER_UNAVAILABLE'),
    );
  }

  retrievePaymentIntent(): Promise<GatewayPaymentObservation> {
    return Promise.reject(
      new PaymentsException('PAYMENT_PROVIDER_UNAVAILABLE'),
    );
  }

  cancelPaymentIntent(): Promise<GatewayPaymentObservation> {
    return Promise.reject(
      new PaymentsException('PAYMENT_PROVIDER_UNAVAILABLE'),
    );
  }

  createCompensatingRefund(): Promise<GatewayRefundObservation> {
    return Promise.reject(
      new PaymentsException('PAYMENT_PROVIDER_UNAVAILABLE'),
    );
  }

  retrieveRefund(): Promise<GatewayRefundObservation> {
    return Promise.reject(
      new PaymentsException('PAYMENT_PROVIDER_UNAVAILABLE'),
    );
  }
}
