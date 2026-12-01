import { z } from 'zod';
import {
  PAYMENT_MAX_AMOUNT_MINOR,
  PAYMENT_MIN_AMOUNT_MINOR,
} from './payments.contract.js';

export const paymentProviderSchema = z.enum(['simulated', 'stripe_test']);

export const paymentCollectionStatusSchema = z.enum([
  'provisioning',
  'awaiting_payment',
  'requires_action',
  'processing',
  'captured',
  'cancelled',
]);

export const paymentApplicationStatusSchema = z.enum([
  'pending',
  'applied',
  'rejected',
]);

export const paymentRefundStatusSchema = z.enum([
  'requested',
  'processing',
  'succeeded',
  'failed',
]);

export const paymentCompensationReasonSchema = z.enum([
  'checkout_expired',
  'checkout_cancelled',
]);

export const paymentGatewayOperationTypeSchema = z.enum([
  'create_intent',
  'cancel_intent',
  'create_compensating_refund',
]);

export const paymentGatewayOperationStatusSchema = z.enum([
  'pending',
  'in_progress',
  'succeeded',
  'uncertain',
  'failed_terminal',
  'review_required',
]);

const paymentMoneyMinorSchema = z
  .number()
  .int()
  .min(PAYMENT_MIN_AMOUNT_MINOR)
  .max(PAYMENT_MAX_AMOUNT_MINOR);

export const paymentListQuerySchema = z.strictObject({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  collectionStatus: paymentCollectionStatusSchema.optional(),
  applicationStatus: paymentApplicationStatusSchema.optional(),
  reviewRequired: z.stringbool().optional(),
});

export const customerPaymentRefundSchema = z
  .object({
    id: z.uuid(),
    amountMinor: paymentMoneyMinorSchema,
    currency: z.literal('USD'),
    compensationReason: paymentCompensationReasonSchema,
    status: paymentRefundStatusSchema,
    succeededAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: 'CustomerPaymentRefundDto' });

export const customerPaymentSchema = z
  .object({
    id: z.uuid(),
    checkoutId: z.uuid(),
    provider: paymentProviderSchema,
    expectedAmountMinor: paymentMoneyMinorSchema,
    currency: z.literal('USD'),
    collectionStatus: paymentCollectionStatusSchema,
    applicationStatus: paymentApplicationStatusSchema,
    capturedAmountMinor: paymentMoneyMinorSchema.nullable(),
    capturedAt: z.iso.datetime().nullable(),
    appliedAt: z.iso.datetime().nullable(),
    cancelledAt: z.iso.datetime().nullable(),
    rejectionReasonCode: z.string().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    refund: customerPaymentRefundSchema.nullable(),
  })
  .meta({ id: 'CustomerPaymentDto' });

export const adminPaymentRefundSchema = customerPaymentRefundSchema
  .extend({
    provider: paymentProviderSchema,
    providerScope: z.string(),
    providerRefundId: z.string().nullable(),
    failureCode: z.string().nullable(),
  })
  .meta({ id: 'AdminPaymentRefundDto' });

export const adminPaymentOperationSummarySchema = z
  .object({
    id: z.uuid(),
    operationType: paymentGatewayOperationTypeSchema,
    refundId: z.uuid().nullable(),
    status: paymentGatewayOperationStatusSchema,
    attemptCount: z.number().int().min(0),
    firstAttemptAt: z.iso.datetime().nullable(),
    nextAttemptAt: z.iso.datetime().nullable(),
    lastErrorCode: z.string().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: 'AdminPaymentOperationSummaryDto' });

export const adminPaymentSchema = z
  .object({
    id: z.uuid(),
    checkoutId: z.uuid(),
    customerUserId: z.string(),
    provider: paymentProviderSchema,
    providerScope: z.string(),
    providerPaymentId: z.string().nullable(),
    expectedAmountMinor: paymentMoneyMinorSchema,
    currency: z.literal('USD'),
    collectionStatus: paymentCollectionStatusSchema,
    applicationStatus: paymentApplicationStatusSchema,
    capturedAmountMinor: paymentMoneyMinorSchema.nullable(),
    capturedAt: z.iso.datetime().nullable(),
    appliedAt: z.iso.datetime().nullable(),
    cancelledAt: z.iso.datetime().nullable(),
    rejectionReasonCode: z.string().nullable(),
    reviewRequired: z.boolean(),
    reviewReasonCode: z.string().nullable(),
    reconciliationRequestedAt: z.iso.datetime().nullable(),
    verificationStatus: z
      .enum(['queued', 'running', 'verified', 'review_required'])
      .nullable(),
    verificationReason: z.string().nullable(),
    verificationCompletedAt: z.iso.datetime().nullable(),
    observedCollectionStatus: z.string().nullable(),
    observedRefundStatus: z.string().nullable(),
    nextReconcileAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    refund: adminPaymentRefundSchema.nullable(),
    operations: z.array(adminPaymentOperationSummarySchema),
  })
  .meta({ id: 'AdminPaymentDto' });

export const adminPaymentPageSchema = z
  .object({
    items: z.array(adminPaymentSchema),
    nextCursor: z.uuid().nullable(),
  })
  .meta({ id: 'AdminPaymentPageDto' });

export const initiatePaymentBodySchema = z.strictObject({});

export const reconcilePaymentBodySchema = z.strictObject({});

export const paymentSessionResponseSchema = z
  .object({
    outcome: z.enum(['ready', 'existing', 'pending_reconciliation']),
    payment: customerPaymentSchema,
    session: z
      .object({
        clientSecret: z.string(),
      })
      .nullable(),
  })
  .meta({ id: 'PaymentSessionResponseDto' });

export const adminReconcileResponseSchema = z
  .object({
    paymentId: z.uuid(),
    status: z.literal('queued'),
    requestedAt: z.iso.datetime(),
  })
  .meta({ id: 'AdminReconcileResponseDto' });

export const stripeWebhookAckSchema = z
  .object({
    received: z.literal(true),
  })
  .meta({ id: 'StripeWebhookAckDto' });
