import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { SpanKind } from '@opentelemetry/api';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { getTracer } from '../../src/infrastructure/observability/telemetry.tracing.js';
import { QueueProducerService } from '../../src/infrastructure/queue/queue-producer.service.js';
import { QueueWorkerFactory } from '../../src/infrastructure/queue/queue-worker.factory.js';
import { COMMERCE_EVENTS_QUEUE } from '../../src/infrastructure/queue/queue.constants.js';
import { InboxService } from '../../src/modules/messaging/inbox.service.js';
import { MessagingRepository } from '../../src/modules/messaging/messaging.repository.js';
import {
  outboxDeliveries,
  outboxEvents,
} from '../../src/modules/messaging/messaging.tables.js';
import { OutboxRelayService } from '../../src/modules/messaging/outbox-relay.service.js';
import { OutboxService } from '../../src/modules/messaging/outbox.service.js';
import { WorkerModule } from '../../src/worker.module.js';
import {
  installInMemoryTracing,
  parentSpanId,
} from '../support/in-memory-tracing.js';
import { waitUntil } from '../support/managed-process.js';

describe('durable W3C trace context across outbox, BullMQ and inbox', () => {
  const originalEnv = { ...process.env };
  let tracing: ReturnType<typeof installInMemoryTracing>;
  let mod: TestingModule;
  let db: Database;
  const processed: string[] = [];
  const jobs: Array<{ data: unknown; id?: string; metadata?: string }> = [];

  beforeAll(async () => {
    tracing = installInMemoryTracing();
    process.env = {
      ...originalEnv,
      QUEUE_PREFIX: `orderflow_trace_${randomUUID().slice(0, 8)}`,
    };
    mod = await Test.createTestingModule({ imports: [WorkerModule] }).compile();
    await mod.init();
    db = mod.get<Database>(getDrizzleToken());
    await db.execute(
      sql`TRUNCATE outbox_dead_letter_audits, inbox_messages, outbox_deliveries, outbox_events`,
    );

    const inbox = mod.get(InboxService);
    const handle = mod
      .get(QueueWorkerFactory)
      .createWorker(COMMERCE_EVENTS_QUEUE, async (payload, job) => {
        jobs.push({
          data: job.data,
          id: job.id,
          metadata: job.opts.telemetry?.metadata,
        });
        await inbox.executeTransactionalConsumer(
          payload.deliveryId,
          payload.generation,
          'payments.checkout_lifecycle',
          async () => {
            processed.push(payload.deliveryId);
          },
        );
      });
    await handle.waitUntilReady();
  });

  afterEach(() => {
    tracing.exporter.reset();
  });

  afterAll(async () => {
    await mod.close();
    await tracing.uninstall();
    process.env = { ...originalEnv };
  });

  function cancelledEvent(checkoutId: string) {
    return {
      eventType: 'checkout.cancelled.v1' as const,
      aggregateType: 'checkout' as const,
      aggregateId: checkoutId,
      payload: {
        checkoutId,
        customerUserId: 'trace-user',
        cancelledAt: new Date().toISOString(),
      },
    };
  }

  it('follows one trace from the publishing operation to inbox processing', async () => {
    const outbox = mod.get(OutboxService);
    const repo = mod.get(MessagingRepository);
    const checkoutId = randomUUID();

    const origin = await getTracer().startActiveSpan(
      'test.api.request',
      { kind: SpanKind.SERVER },
      async (span) => {
        const published = await repo.transactionWithRetry((tx) =>
          outbox.publishInTx(tx, cancelledEvent(checkoutId)),
        );
        span.end();
        return { ctx: span.spanContext(), published };
      },
    );

    const [stored] = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, checkoutId));
    // Captured from the active span inside the business transaction (the
    // db.transaction child of the request span).
    const [, storedTraceId, storedSpanId] = stored!.traceparent!.split('-');
    expect(storedTraceId).toBe(origin.ctx.traceId);
    // Trace metadata is stored beside, never inside, the domain payload.
    expect(stored!.payload).not.toHaveProperty('traceparent');

    await mod.get(OutboxRelayService).relayDueBatch();
    const deliveryId = origin.published.deliveries[0]!.id;
    await waitUntil(() => processed.includes(deliveryId), 10_000, 'processing');
    await waitUntil(
      () => tracing.byName('inbox.process').length > 0,
      5_000,
      'inbox span',
    );

    const trace = tracing
      .spans()
      .filter((s) => s.spanContext().traceId === origin.ctx.traceId);
    const named = (name: string) => trace.find((s) => s.name === name);

    const dispatch = named('outbox.dispatch')!;
    expect(parentSpanId(dispatch)).toBe(storedSpanId);
    expect(dispatch.attributes['orderflow.messaging.trace_context']).toBe(
      'restored',
    );
    // The relay pass is a separate root span, linked rather than parented.
    const relay = tracing.byName('outbox.relay')[0]!;
    expect(dispatch.links[0]?.context.spanId).toBe(relay.spanContext().spanId);

    const add = named(`add ${COMMERCE_EVENTS_QUEUE}.checkout.cancelled.v1`)!;
    expect(parentSpanId(add)).toBe(dispatch.spanContext().spanId);
    const processSpan = named(`process ${COMMERCE_EVENTS_QUEUE}`)!;
    expect(processSpan.kind).toBe(SpanKind.CONSUMER);
    expect(parentSpanId(processSpan)).toBe(add.spanContext().spanId);
    const inboxSpan = named('inbox.process')!;
    expect(inboxSpan.attributes['orderflow.inbox.outcome']).toBe('processed');

    // No span is named after an entity identifier.
    for (const span of tracing.spans()) {
      expect(span.name).not.toContain(checkoutId);
      expect(span.name).not.toContain(deliveryId);
    }

    // Strict payload contract and deterministic job identity are unchanged.
    const job = jobs.find(
      (j) => (j.data as { deliveryId: string }).deliveryId === deliveryId,
    )!;
    expect(Object.keys(job.data as object).sort()).toEqual(
      [
        'aggregateId',
        'deliveryId',
        'eventId',
        'eventType',
        'generation',
        'schemaVersion',
      ].sort(),
    );
    const generation = (job.data as { generation: number }).generation;
    expect(job.id).toBe(`del--${deliveryId}--g${generation}`);
    expect(JSON.parse(job.metadata!)).toEqual({
      traceparent: expect.stringMatching(
        new RegExp(`^00-${origin.ctx.traceId}-`),
      ),
    });
  });

  it('processes legacy records without trace metadata in a new trace', async () => {
    const eventId = randomUUID();
    const deliveryId = randomUUID();
    const checkoutId = randomUUID();
    const repo = mod.get(MessagingRepository);
    await repo.transactionWithRetry(async (tx) => {
      const now = new Date();
      await tx.insert(outboxEvents).values({
        id: eventId,
        eventType: 'checkout.cancelled.v1',
        aggregateType: 'checkout',
        aggregateId: checkoutId,
        payload: cancelledEvent(checkoutId).payload,
        occurredAt: now,
      });
      await tx.insert(outboxDeliveries).values({
        id: deliveryId,
        eventId,
        consumer: 'payments.checkout_lifecycle',
        queueName: COMMERCE_EVENTS_QUEUE,
        state: 'pending',
        availableAt: now,
        nextAttemptAt: now,
      });
    });

    await mod.get(OutboxRelayService).relayDueBatch();
    await waitUntil(() => processed.includes(deliveryId), 10_000, 'legacy');

    const dispatch = tracing
      .byName('outbox.dispatch')
      .find(
        (s) => s.attributes['orderflow.outbox.delivery_id'] === deliveryId,
      )!;
    expect(dispatch.parentSpanContext).toBeUndefined();
    expect(dispatch.attributes['orderflow.messaging.trace_context']).toBe(
      'absent',
    );
  });

  it('treats malformed job telemetry metadata as a telemetry condition only', async () => {
    const outbox = mod.get(OutboxService);
    const repo = mod.get(MessagingRepository);
    const checkoutId = randomUUID();
    const { event, deliveries } = await repo.transactionWithRetry((tx) =>
      outbox.publishInTx(tx, cancelledEvent(checkoutId)),
    );
    const delivery = deliveries[0]!;
    // Simulate a foreign/old producer that wrote garbage metadata.
    await mod
      .get(QueueProducerService)
      .getQueue(COMMERCE_EVENTS_QUEUE)
      .add(
        event.eventType,
        {
          schemaVersion: 1,
          deliveryId: delivery.id,
          eventId: event.id,
          eventType: event.eventType,
          aggregateId: event.aggregateId,
          generation: delivery.generation,
        },
        {
          jobId: `garbage-${delivery.id}`,
          telemetry: { metadata: '{not json' },
        },
      );
    // The delivery is still pending in PostgreSQL; mark it dispatched via the
    // relay so the inbox CAS accepts the consumer.
    await mod.get(OutboxRelayService).relayDueBatch();
    await waitUntil(
      () => processed.includes(delivery.id),
      10_000,
      'garbage metadata job',
    );
  });
});
