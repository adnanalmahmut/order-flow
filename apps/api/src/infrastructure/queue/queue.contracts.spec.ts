import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildDeterministicJobId,
  checkoutProcessingJobSchema,
  commerceEventJobSchema,
  paymentProcessingJobSchema,
} from './queue.contracts.js';

describe('queue contracts', () => {
  it('accepts valid versioned payloads for all three queues', () => {
    const deliveryId = randomUUID();
    const eventId = randomUUID();
    const aggregateId = randomUUID();

    expect(
      commerceEventJobSchema.parse({
        schemaVersion: 1,
        deliveryId,
        eventId,
        eventType: 'checkout.cancelled.v1',
        aggregateId,
        generation: 1,
      }),
    ).toEqual({
      schemaVersion: 1,
      deliveryId,
      eventId,
      eventType: 'checkout.cancelled.v1',
      aggregateId,
      generation: 1,
    });

    expect(
      checkoutProcessingJobSchema.parse({
        schemaVersion: 1,
        deliveryId,
        eventId,
        checkoutId: aggregateId,
        generation: 2,
      }).checkoutId,
    ).toBe(aggregateId);

    expect(
      paymentProcessingJobSchema.parse({
        schemaVersion: 1,
        workKind: 'process_provider_event',
        recordId: eventId,
        generation: 1,
      }).workKind,
    ).toBe('process_provider_event');
  });

  it('rejects unexpected PII, secret fields, or invalid schema versions', () => {
    expect(() =>
      commerceEventJobSchema.parse({
        schemaVersion: 1,
        deliveryId: randomUUID(),
        eventId: randomUUID(),
        eventType: 'checkout.created.v1',
        aggregateId: randomUUID(),
        generation: 1,
        customerEmail: 'customer@example.com',
      }),
    ).toThrow();

    expect(() =>
      paymentProcessingJobSchema.parse({
        schemaVersion: 2,
        workKind: 'reconcile_payment',
        recordId: randomUUID(),
        generation: 1,
      }),
    ).toThrow();

    expect(() =>
      paymentProcessingJobSchema.parse({
        schemaVersion: 1,
        workKind: 'reconcile_payment',
        recordId: randomUUID(),
        generation: 1,
        clientSecret: 'pi_secret_123',
      }),
    ).toThrow();
  });

  it('builds deterministic job IDs without colons and rejects colon segments', () => {
    const id = randomUUID();
    expect(buildDeterministicJobId('del', id, 'g1')).toBe(`del--${id}--g1`);
    expect(() => buildDeterministicJobId('del:bad', id)).toThrow();
    expect(() => buildDeterministicJobId('')).toThrow();
  });
});
