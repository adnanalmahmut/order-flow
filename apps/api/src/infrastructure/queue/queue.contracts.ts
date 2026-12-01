import { z } from 'zod';
import {
  CHECKOUT_PROCESSING_QUEUE,
  COMMERCE_EVENTS_QUEUE,
  PAYMENT_PROCESSING_QUEUE,
  type QueueName,
} from './queue.constants.js';

export const commerceEventJobSchema = z.strictObject({
  schemaVersion: z.literal(1),
  deliveryId: z.uuid(),
  eventId: z.uuid(),
  eventType: z.string().trim().min(1).max(120),
  aggregateId: z.uuid(),
  generation: z.number().int().min(1),
});

export const checkoutProcessingJobSchema = z.strictObject({
  schemaVersion: z.literal(1),
  deliveryId: z.uuid(),
  eventId: z.uuid(),
  checkoutId: z.uuid(),
  generation: z.number().int().min(1),
});

export const paymentWorkKindSchema = z.enum([
  'process_provider_event',
  'execute_gateway_operation',
  'reconcile_payment',
  'reconcile_refund',
  'verify_admin_request',
]);

export const paymentProcessingJobSchema = z.strictObject({
  schemaVersion: z.literal(1),
  workKind: paymentWorkKindSchema,
  recordId: z.uuid(),
  generation: z.number().int().min(1),
});

export type CommerceEventJobPayload = z.infer<typeof commerceEventJobSchema>;
export type CheckoutProcessingJobPayload = z.infer<
  typeof checkoutProcessingJobSchema
>;
export type PaymentWorkKind = z.infer<typeof paymentWorkKindSchema>;
export type PaymentProcessingJobPayload = z.infer<
  typeof paymentProcessingJobSchema
>;

export interface QueueJobPayloadMap {
  [COMMERCE_EVENTS_QUEUE]: CommerceEventJobPayload;
  [CHECKOUT_PROCESSING_QUEUE]: CheckoutProcessingJobPayload;
  [PAYMENT_PROCESSING_QUEUE]: PaymentProcessingJobPayload;
}

export const QUEUE_PAYLOAD_SCHEMAS: {
  [K in QueueName]: z.ZodType<QueueJobPayloadMap[K]>;
} = {
  [COMMERCE_EVENTS_QUEUE]: commerceEventJobSchema,
  [CHECKOUT_PROCESSING_QUEUE]: checkoutProcessingJobSchema,
  [PAYMENT_PROCESSING_QUEUE]: paymentProcessingJobSchema,
};

/**
 * BullMQ custom job IDs must not contain ':' because Redis keys use ':' as a delimiter.
 */
export function buildDeterministicJobId(
  ...parts: readonly (string | number)[]
): string {
  if (parts.length === 0) {
    throw new Error('Deterministic job ID requires at least one part');
  }

  const normalized = parts.map((part) => {
    const str = String(part).trim();
    if (!str || str.includes(':')) {
      throw new Error(`Invalid BullMQ jobId segment: "${str}"`);
    }
    return str;
  });

  return normalized.join('--');
}
