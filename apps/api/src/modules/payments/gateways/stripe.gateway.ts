import Stripe from 'stripe';
import type {
  PaymentCollectionStatus,
  PaymentProvider,
  PaymentProviderEventObjectType,
  PaymentRefundStatus,
} from '../payments.contract.js';
import { PaymentsException } from '../payments.exception.js';
import {
  type CancelPaymentIntentInput,
  type CreateCompensatingRefundInput,
  type CreatePaymentIntentInput,
  type GatewayPaymentObservation,
  type GatewayRefundObservation,
  type PaymentGateway,
  PaymentGatewayError,
  type RetrievePaymentIntentInput,
  type RetrieveRefundInput,
  type VerifiedWebhookEvent,
} from './payment-gateway.contract.js';

export const STRIPE_CLIENT = Symbol('STRIPE_CLIENT');
export const STRIPE_API_VERSION = '2026-11-18.endive' as const;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function extractUuid(value: unknown): string | null {
  return typeof value === 'string' && UUID_REGEX.test(value)
    ? value.toLowerCase()
    : null;
}

function normalizeIntentStatus(
  status: Stripe.PaymentIntent.Status,
): Exclude<PaymentCollectionStatus, 'provisioning'> {
  switch (status) {
    case 'requires_payment_method':
    case 'requires_confirmation':
      return 'awaiting_payment';
    case 'requires_action':
      return 'requires_action';
    case 'processing':
    case 'requires_capture':
      return 'processing';
    case 'succeeded':
      return 'captured';
    case 'canceled':
      return 'cancelled';
    default:
      throw new PaymentGatewayError('STRIPE_UNEXPECTED_STATUS', false, false);
  }
}

function normalizeRefundStatus(status: string | null): PaymentRefundStatus {
  switch (status) {
    case 'succeeded':
      return 'succeeded';
    case 'failed':
    case 'canceled':
      return 'failed';
    default:
      return 'processing';
  }
}

function classifyStripeError(error: unknown): PaymentGatewayError {
  if (error instanceof PaymentGatewayError) {
    return error;
  }
  const err = error as {
    type?: string;
    code?: string;
    statusCode?: number;
  };
  if (err?.type === 'StripeIdempotencyError') {
    return new PaymentGatewayError('STRIPE_IDEMPOTENCY_CONFLICT', false, false);
  }
  if (
    err?.type === 'StripeConnectionError' ||
    err?.type === 'StripeAPIError' ||
    err?.type === 'StripeRateLimitError' ||
    (typeof err?.statusCode === 'number' &&
      (err.statusCode >= 500 ||
        err.statusCode === 429 ||
        err.statusCode === 408))
  ) {
    return new PaymentGatewayError('STRIPE_PROVIDER_UNAVAILABLE', true, true);
  }
  if (err?.type === 'StripeCardError') {
    return new PaymentGatewayError(
      err.code ? `stripe_${err.code}` : 'STRIPE_CARD_ERROR',
      false,
      false,
    );
  }
  return new PaymentGatewayError('STRIPE_PROVIDER_REJECTED', false, false);
}

export class StripePaymentGateway implements PaymentGateway {
  readonly provider: PaymentProvider = 'stripe_test';
  readonly maxAmountMinor = 99_999_999;

  constructor(
    private readonly stripe: Stripe,
    readonly providerScope: string,
    private readonly webhookSecret: string,
    private readonly expectedAccountId?: string,
  ) {}

  async createPaymentIntent(
    input: CreatePaymentIntentInput,
  ): Promise<GatewayPaymentObservation> {
    try {
      const pi = await this.stripe.paymentIntents.create(
        {
          amount: input.amountMinor,
          currency: 'usd',
          allowed_payment_method_types: ['card'],
          capture_method: 'automatic',
          confirm: false,
          metadata: {
            payment_id: input.paymentId,
            checkout_id: input.checkoutId,
            provider_scope: this.providerScope,
          },
        },
        { idempotencyKey: input.idempotencyKey },
      );
      return this.mapPaymentIntent(pi);
    } catch (error) {
      throw classifyStripeError(error);
    }
  }

  async retrievePaymentIntent(
    input: RetrievePaymentIntentInput,
  ): Promise<GatewayPaymentObservation> {
    try {
      const pi = await this.stripe.paymentIntents.retrieve(
        input.providerPaymentId,
      );
      return this.mapPaymentIntent(pi);
    } catch (error) {
      throw classifyStripeError(error);
    }
  }

  async cancelPaymentIntent(
    input: CancelPaymentIntentInput,
  ): Promise<GatewayPaymentObservation> {
    try {
      const pi = await this.stripe.paymentIntents.cancel(
        input.providerPaymentId,
        { cancellation_reason: 'abandoned' },
        { idempotencyKey: input.idempotencyKey },
      );
      return this.mapPaymentIntent(pi);
    } catch (error) {
      const err = error as { code?: string };
      if (err?.code === 'payment_intent_unexpected_state') {
        const latest = await this.retrievePaymentIntent({
          providerPaymentId: input.providerPaymentId,
        });
        if (latest.collectionStatus === 'captured') {
          throw new PaymentGatewayError(
            'INTENT_ALREADY_CAPTURED',
            false,
            false,
          );
        }
        if (latest.collectionStatus === 'cancelled') {
          return latest;
        }
      }
      throw classifyStripeError(error);
    }
  }

  async createCompensatingRefund(
    input: CreateCompensatingRefundInput,
  ): Promise<GatewayRefundObservation> {
    try {
      const refund = await this.stripe.refunds.create(
        {
          payment_intent: input.providerPaymentId,
          amount: input.amountMinor,
          reason: 'requested_by_customer',
          metadata: {
            payment_id: input.paymentId,
            checkout_id: input.checkoutId,
            refund_id: input.refundId,
            compensation_reason: input.reason,
            provider_scope: this.providerScope,
          },
        },
        { idempotencyKey: input.idempotencyKey },
      );
      return this.mapRefund(refund);
    } catch (error) {
      throw classifyStripeError(error);
    }
  }

  async retrieveRefund(
    input: RetrieveRefundInput,
  ): Promise<GatewayRefundObservation> {
    try {
      const refund = await this.stripe.refunds.retrieve(input.providerRefundId);
      return this.mapRefund(refund);
    } catch (error) {
      throw classifyStripeError(error);
    }
  }

  verifyWebhook(
    rawBody: Buffer,
    signatureHeader: string,
  ): VerifiedWebhookEvent {
    let event: Stripe.Event;
    try {
      event = this.stripe.webhooks.constructEvent(
        rawBody,
        signatureHeader,
        this.webhookSecret,
      );
    } catch {
      throw new PaymentsException('PAYMENT_WEBHOOK_SIGNATURE_INVALID');
    }

    if (event.livemode) {
      throw new PaymentsException('PAYMENT_PROVIDER_CONFLICT');
    }

    if (
      this.expectedAccountId &&
      event.account &&
      event.account !== this.expectedAccountId
    ) {
      throw new PaymentsException('PAYMENT_PROVIDER_CONFLICT');
    }

    return this.normalizeWebhookEvent(event);
  }

  private normalizeWebhookEvent(event: Stripe.Event): VerifiedWebhookEvent {
    let providerObjectType: PaymentProviderEventObjectType = 'other';
    let providerObjectId = event.id;
    let correlationPaymentId: string | null = null;
    let correlationCheckoutId: string | null = null;
    let requiresReview = false;
    let reviewReasonCode: string | null = null;

    if (
      event.type === 'payment_intent.succeeded' ||
      event.type === 'payment_intent.processing' ||
      event.type === 'payment_intent.payment_failed' ||
      event.type === 'payment_intent.requires_action' ||
      event.type === 'payment_intent.canceled'
    ) {
      const pi = event.data.object;
      providerObjectType = 'payment_intent';
      providerObjectId = pi.id;
      correlationPaymentId = extractUuid(pi.metadata?.payment_id);
      correlationCheckoutId = extractUuid(pi.metadata?.checkout_id);
    } else if (
      event.type === 'refund.created' ||
      event.type === 'refund.updated' ||
      event.type === 'refund.failed' ||
      event.type === 'charge.refund.updated'
    ) {
      const refund = event.data.object;
      providerObjectType = 'refund';
      providerObjectId = refund.id;
      correlationPaymentId = extractUuid(refund.metadata?.payment_id);
      correlationCheckoutId = extractUuid(refund.metadata?.checkout_id);
    } else if (
      event.type === 'charge.dispute.created' ||
      event.type === 'charge.dispute.updated'
    ) {
      const dispute = event.data.object;
      const piId =
        typeof dispute.payment_intent === 'string'
          ? dispute.payment_intent
          : dispute.payment_intent?.id;
      providerObjectType = piId ? 'payment_intent' : 'other';
      providerObjectId = piId ?? dispute.id;
      requiresReview = true;
      reviewReasonCode = 'external_dispute_activity';
    } else if (event.type === 'charge.refunded') {
      const charge = event.data.object;
      const piId =
        typeof charge.payment_intent === 'string'
          ? charge.payment_intent
          : charge.payment_intent?.id;
      providerObjectType = piId ? 'payment_intent' : 'other';
      providerObjectId = piId ?? charge.id;
      correlationPaymentId = extractUuid(charge.metadata?.payment_id);
      correlationCheckoutId = extractUuid(charge.metadata?.checkout_id);
      requiresReview = true;
      reviewReasonCode = 'unexpected_external_refund';
    }

    return {
      provider: this.provider,
      providerScope: this.providerScope,
      providerEventId: event.id,
      eventType: event.type,
      providerObjectType,
      providerObjectId,
      correlationPaymentId,
      correlationCheckoutId,
      requiresReview,
      reviewReasonCode,
    };
  }

  private mapPaymentIntent(
    pi: Stripe.PaymentIntent,
  ): GatewayPaymentObservation {
    const collectionStatus = normalizeIntentStatus(pi.status);
    const terminal =
      collectionStatus === 'captured' || collectionStatus === 'cancelled';

    return {
      provider: this.provider,
      providerScope: this.providerScope,
      providerPaymentId: pi.id,
      collectionStatus,
      amountMinor: pi.amount,
      capturedAmountMinor:
        collectionStatus === 'captured' ? pi.amount_received : null,
      currency: pi.currency,
      paymentMethodType:
        pi.payment_method_types.length === 1
          ? pi.payment_method_types[0]!
          : pi.payment_method_types.join(','),
      captureMethod: pi.capture_method,
      liveMode: pi.livemode,
      correlationPaymentId: extractUuid(pi.metadata?.payment_id),
      correlationCheckoutId: extractUuid(pi.metadata?.checkout_id),
      observedAt: new Date(pi.created * 1000),
      clientSecret: terminal ? null : (pi.client_secret ?? null),
      lastErrorCode: pi.last_payment_error?.code ?? null,
    };
  }

  private mapRefund(refund: Stripe.Refund): GatewayRefundObservation {
    const providerPaymentId =
      typeof refund.payment_intent === 'string'
        ? refund.payment_intent
        : (refund.payment_intent?.id ?? '');

    return {
      provider: this.provider,
      providerScope: this.providerScope,
      providerRefundId: refund.id,
      providerPaymentId,
      status: normalizeRefundStatus(refund.status),
      amountMinor: refund.amount,
      currency: refund.currency,
      liveMode: false,
      correlationPaymentId: extractUuid(refund.metadata?.payment_id),
      correlationRefundId: extractUuid(refund.metadata?.refund_id),
      observedAt: new Date(refund.created * 1000),
      failureCode: refund.failure_reason ?? null,
    };
  }
}
