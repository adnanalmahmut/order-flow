import { z } from 'zod';
import {
  CHECKOUT_PROCESSING_QUEUE,
  COMMERCE_EVENTS_QUEUE,
} from '../../infrastructure/queue/queue.constants.js';

export const OUTBOX_CONSUMERS = [
  'checkout.expiration',
  'payments.checkout_lifecycle',
] as const;

export type OutboxConsumer = (typeof OUTBOX_CONSUMERS)[number];

export const OUTBOX_DELIVERY_STATES = [
  'pending',
  'dispatching',
  'dispatched',
  'processing',
  'completed',
  'dead_lettered',
] as const;

export type OutboxDeliveryState = (typeof OUTBOX_DELIVERY_STATES)[number];

export const checkoutCreatedPayloadSchema = z.strictObject({
  checkoutId: z.uuid(),
  customerUserId: z.string().trim().min(1),
  totalAmountMinor: z.number().int().positive(),
  currency: z.literal('USD'),
  reservationExpiresAt: z.iso.datetime(),
});

export const checkoutCancelledPayloadSchema = z.strictObject({
  checkoutId: z.uuid(),
  customerUserId: z.string().trim().min(1),
  cancelledAt: z.iso.datetime(),
});

export const checkoutExpiredPayloadSchema = z.strictObject({
  checkoutId: z.uuid(),
  customerUserId: z.string().trim().min(1),
  expiredAt: z.iso.datetime(),
});

export type CheckoutCreatedPayload = z.infer<
  typeof checkoutCreatedPayloadSchema
>;
export type CheckoutCancelledPayload = z.infer<
  typeof checkoutCancelledPayloadSchema
>;
export type CheckoutExpiredPayload = z.infer<
  typeof checkoutExpiredPayloadSchema
>;

export type DomainOutboxEvent =
  | {
      eventType: 'checkout.created.v1';
      aggregateType: 'checkout';
      aggregateId: string;
      payload: CheckoutCreatedPayload;
      correlationId?: string | null;
      causationId?: string | null;
    }
  | {
      eventType: 'checkout.cancelled.v1';
      aggregateType: 'checkout';
      aggregateId: string;
      payload: CheckoutCancelledPayload;
      correlationId?: string | null;
      causationId?: string | null;
    }
  | {
      eventType: 'checkout.expired.v1';
      aggregateType: 'checkout';
      aggregateId: string;
      payload: CheckoutExpiredPayload;
      correlationId?: string | null;
      causationId?: string | null;
    };

export type DomainEventType = DomainOutboxEvent['eventType'];

export interface OutboxRouteTarget {
  consumer: OutboxConsumer;
  queueName: typeof COMMERCE_EVENTS_QUEUE | typeof CHECKOUT_PROCESSING_QUEUE;
}

export const OUTBOX_EVENT_ROUTING: Record<
  DomainEventType,
  readonly OutboxRouteTarget[]
> = {
  'checkout.created.v1': [
    { consumer: 'checkout.expiration', queueName: CHECKOUT_PROCESSING_QUEUE },
  ],
  'checkout.cancelled.v1': [
    {
      consumer: 'payments.checkout_lifecycle',
      queueName: COMMERCE_EVENTS_QUEUE,
    },
  ],
  'checkout.expired.v1': [
    {
      consumer: 'payments.checkout_lifecycle',
      queueName: COMMERCE_EVENTS_QUEUE,
    },
  ],
};

export const OUTBOX_PAYLOAD_SCHEMAS: {
  [K in DomainEventType]: z.ZodType<
    Extract<DomainOutboxEvent, { eventType: K }>['payload']
  >;
} = {
  'checkout.created.v1': checkoutCreatedPayloadSchema,
  'checkout.cancelled.v1': checkoutCancelledPayloadSchema,
  'checkout.expired.v1': checkoutExpiredPayloadSchema,
};

export type ConsumerExecutionOutcome =
  | void
  | { outcome: 'processed' }
  | { outcome: 'reschedule'; availableAt: Date };
