export const COMMERCE_EVENTS_QUEUE = 'commerce-events';
export const CHECKOUT_PROCESSING_QUEUE = 'checkout-processing';
export const PAYMENT_PROCESSING_QUEUE = 'payment-processing';

export const ALL_QUEUE_NAMES = [
  COMMERCE_EVENTS_QUEUE,
  CHECKOUT_PROCESSING_QUEUE,
  PAYMENT_PROCESSING_QUEUE,
] as const;

export type QueueName = (typeof ALL_QUEUE_NAMES)[number];
