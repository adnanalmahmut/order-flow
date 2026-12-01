/**
 * Deterministic observability verification suite (Phase 6, PR 36).
 *
 * Runs real business flows against PostgreSQL and Redis with in-memory
 * OpenTelemetry exporters behind the production sanitizer, and asserts on the
 * telemetry that was actually produced. Scenario map (see
 * docs/observability/instrumentation.md#verification):
 *
 *   successful checkout, insufficient inventory, serializable retry,
 *   delayed expiration, Redis outage, worker restart, provider timeout,
 *   late capture, duplicate provider event, dead-letter replay  -> this file
 *   two API + two worker instances, collector outage,
 *   sensitive payload, compiled HTTP/pg/log correlation        -> telemetry-runtime.integration.spec.ts
 *   backlog semantics, idempotent replay, rollback              -> telemetry-metrics.integration.spec.ts
 *   legacy outbox rows, malformed job metadata                  -> durable-trace-context.integration.spec.ts
 */
import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { UnrecoverableError } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { runTransactionWithRetry } from '../../src/infrastructure/database/transaction-retry.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import {
  getTracer,
  SPAN,
  withSpan,
} from '../../src/infrastructure/observability/telemetry.tracing.js';
import {
  type ManagedWorkerHandle,
  QueueWorkerFactory,
} from '../../src/infrastructure/queue/queue-worker.factory.js';
import {
  CHECKOUT_PROCESSING_QUEUE,
  COMMERCE_EVENTS_QUEUE,
} from '../../src/infrastructure/queue/queue.constants.js';
import { CartService } from '../../src/modules/cart/cart.service.js';
import { CheckoutService } from '../../src/modules/checkout/checkout.service.js';
import { InventoryFacade } from '../../src/modules/inventory/inventory.facade.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import { DeadLetterService } from '../../src/modules/messaging/dead-letter.service.js';
import { InboxService } from '../../src/modules/messaging/inbox.service.js';
import { MessagingRepository } from '../../src/modules/messaging/messaging.repository.js';
import {
  outboxDeliveries,
  outboxEvents,
} from '../../src/modules/messaging/messaging.tables.js';
import { OutboxRelayService } from '../../src/modules/messaging/outbox-relay.service.js';
import { OutboxService } from '../../src/modules/messaging/outbox.service.js';
import { OrdersFacade } from '../../src/modules/orders/orders.facade.js';
import {
  SIMULATED_GATEWAY_STORE,
  SimulatedGatewayStore,
} from '../../src/modules/payments/gateways/simulated.gateway.js';
import { PaymentReconciliationService } from '../../src/modules/payments/payment-reconciliation.service.js';
import { PaymentsService } from '../../src/modules/payments/payments.service.js';
import {
  paymentGatewayOperations,
  payments,
} from '../../src/modules/payments/payments.tables.js';
import { WorkerModule } from '../../src/worker.module.js';
import { installInMemoryMetrics } from '../support/in-memory-metrics.js';
import {
  installInMemoryTracing,
  parentSpanId,
} from '../support/in-memory-tracing.js';
import { getFreePort, waitUntil } from '../support/managed-process.js';
import { seedProduct } from '../support/product-fixture.js';
import { seedStore } from '../support/store-fixture.js';

const originalEnv = { ...process.env };
let tracing: ReturnType<typeof installInMemoryTracing>;
let telemetry: ReturnType<typeof installInMemoryMetrics>;
let app: TestingModule;
let db: Database;
let gatewayStore: SimulatedGatewayStore;
const queuePrefix = `orderflow_verify_${randomUUID().slice(0, 8)}`;

beforeAll(async () => {
  tracing = installInMemoryTracing();
  telemetry = installInMemoryMetrics({ markEnabled: false });
  process.env = {
    ...originalEnv,
    PAYMENTS_PROVIDER: 'simulated',
    QUEUE_PREFIX: queuePrefix,
  };
  gatewayStore = new SimulatedGatewayStore('sim_default');
  app = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(SIMULATED_GATEWAY_STORE)
    .useValue(gatewayStore)
    .compile();
  await app.init();
  db = app.get(getDrizzleToken());
});

afterAll(async () => {
  await app?.close();
  await telemetry.uninstall();
  await tracing.uninstall();
  process.env = { ...originalEnv };
});

beforeEach(() => {
  gatewayStore.reset('sim_default');
});

async function seedUser(prefix: string) {
  const id = randomUUID();
  await db.insert(user).values({
    id,
    name: prefix,
    email: `${prefix}-${id}@verify.test`,
    emailVerified: true,
  });
  return id;
}

async function seedQuotedCart(stock: number, quantity: number) {
  const owner = await seedUser('owner');
  const customer = await seedUser('customer');
  const store = await seedStore(db, owner, 'active');
  const product = await seedProduct(db, store, 700);
  await app
    .get(InventoryService)
    .adjust(store.organizationId, product.id, owner, {
      type: 'increase',
      quantity: stock,
      operationId: randomUUID(),
    });
  await app.get(CartService).put(customer, product.id, quantity);
  const quote = await app.get(CheckoutService).quote(customer);
  return { owner, customer, store, product, quote };
}

const spans = (name: string) => tracing.byName(name);
const childOf = (child: ReadableSpan, parent: ReadableSpan) =>
  parentSpanId(child) === parent.spanContext().spanId &&
  child.spanContext().traceId === parent.spanContext().traceId;

function descendants(root: ReadableSpan): ReadableSpan[] {
  const all = tracing.spans();
  const result: ReadableSpan[] = [];
  const queue = [root.spanContext().spanId];
  while (queue.length) {
    const id = queue.shift()!;
    for (const span of all) {
      if (parentSpanId(span) === id) {
        result.push(span);
        queue.push(span.spanContext().spanId);
      }
    }
  }
  return result;
}

function cancelledEvent(checkoutId: string) {
  return {
    eventType: 'checkout.cancelled.v1' as const,
    aggregateType: 'checkout' as const,
    aggregateId: checkoutId,
    payload: {
      checkoutId,
      customerUserId: 'verify-user',
      cancelledAt: new Date().toISOString(),
    },
  };
}

describe('commerce flows', () => {
  it('successful checkout: orchestration span with DB work and one committed transition', async () => {
    const created = () =>
      telemetry.sum('orderflow.checkout.transitions', {
        'orderflow.transition': 'created',
      });
    const before = await created();
    const { customer, quote } = await seedQuotedCart(5, 2);

    const checkout = await app
      .get(CheckoutService)
      .create(customer, randomUUID(), quote.quoteToken!);

    const root = spans('checkout.create').find(
      (s) => s.attributes['orderflow.checkout.id'] === checkout.id,
    )!;
    expect(root.attributes['orderflow.checkout.outcome']).toBe('created');
    const inner = descendants(root);
    const tx = inner.find((s) => s.name === 'db.transaction')!;
    expect(childOf(tx, root)).toBe(true);
    expect(inner.some((s) => s.name === 'inventory.reserve')).toBe(true);
    expect(await created()).toBe(before + 1);

    const [event] = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, checkout.id));
    expect(event!.traceparent).toContain(root.spanContext().traceId);
  });

  it('insufficient inventory: classified business rejection without a committed checkout', async () => {
    const { customer, quote, store, product, owner } = await seedQuotedCart(
      2,
      2,
    );
    await app
      .get(InventoryService)
      .adjust(store.organizationId, product.id, owner, {
        type: 'decrease',
        quantity: 1,
        operationId: randomUUID(),
      });
    const rejectedBefore = await telemetry.sum('orderflow.inventory.outcomes', {
      'orderflow.outcome': 'rejected',
    });
    const createdBefore = await telemetry.sum(
      'orderflow.checkout.transitions',
      {
        'orderflow.transition': 'created',
      },
    );

    await expect(
      app
        .get(CheckoutService)
        .create(customer, randomUUID(), quote.quoteToken!),
    ).rejects.toMatchObject({
      response: { code: 'CHECKOUT_INSUFFICIENT_STOCK' },
    });

    const failed = spans('checkout.create').at(-1)!;
    expect(failed.status.code).toBe(SpanStatusCode.ERROR);
    expect(failed.attributes['error.type']).toBeTruthy();
    expect(
      await telemetry.sum('orderflow.inventory.outcomes', {
        'orderflow.outcome': 'rejected',
      }),
    ).toBe(rejectedBefore + 1);
    expect(
      await telemetry.sum('orderflow.checkout.transitions', {
        'orderflow.transition': 'created',
      }),
    ).toBe(createdBefore);
  });

  it('serializable retry: retry metric and span event without duplicate effects', async () => {
    await db.execute(
      sql`CREATE TABLE IF NOT EXISTS telemetry_retry_probe (id uuid PRIMARY KEY, total int NOT NULL)`,
    );
    await db.execute(sql`TRUNCATE telemetry_retry_probe`);
    const retriesBefore = await telemetry.sum(
      'orderflow.db.transaction.retries',
      {
        'orderflow.db.scope': 'messaging',
      },
    );

    // Two serializable transactions read the same set and insert based on it;
    // the second to commit fails with 40001 and is retried once.
    let gate!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      let arrived = 0;
      gate = () => {
        arrived += 1;
        if (arrived === 2) resolve();
      };
    });
    const attempt = () =>
      withSpan(SPAN.workerRepair, () =>
        runTransactionWithRetry(
          db,
          async (tx) => {
            const rows = await tx.execute<{ total: number | null }>(
              sql`SELECT sum(total)::int AS total FROM telemetry_retry_probe`,
            );
            gate();
            await Promise.race([
              bothRead,
              new Promise((r) => setTimeout(r, 500)),
            ]);
            await tx.execute(
              sql`INSERT INTO telemetry_retry_probe (id, total) VALUES (${randomUUID()}, ${(rows.rows[0]?.total ?? 0) + 1})`,
            );
          },
          {
            scope: 'messaging',
            isolationLevel: 'serializable',
            exhaustedMessage: 'conflict',
          },
        ),
      );
    await Promise.all([attempt(), attempt()]);

    const rows = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM telemetry_retry_probe`,
    );
    expect(rows.rows[0]!.count).toBe(2);
    expect(
      await telemetry.sum('orderflow.db.transaction.retries', {
        'orderflow.db.scope': 'messaging',
      }),
    ).toBeGreaterThan(retriesBefore);
    expect(
      spans('db.transaction').some((s) =>
        s.events.some((e) => e.name === 'db.transaction.retry'),
      ),
    ).toBe(true);
    await db.execute(sql`DROP TABLE telemetry_retry_probe`);
  });
});

describe('asynchronous execution and recovery', () => {
  const handles: Array<Pick<ManagedWorkerHandle, 'waitUntilReady' | 'close'>> =
    [];
  const processed: string[] = [];

  beforeAll(async () => {
    await db.execute(
      sql`TRUNCATE outbox_dead_letter_audits, inbox_messages, outbox_deliveries, outbox_events`,
    );
    const factory = app.get(QueueWorkerFactory);
    const inbox = app.get(InboxService);
    handles.push(
      factory.createWorker(CHECKOUT_PROCESSING_QUEUE, async (payload) => {
        await inbox.executeTransactionalConsumer(
          payload.deliveryId,
          payload.generation,
          'checkout.expiration',
          async () => {
            processed.push(payload.deliveryId);
          },
        );
      }),
      factory.createWorker(COMMERCE_EVENTS_QUEUE, async (payload, job) => {
        await inbox.executeTransactionalConsumer(
          payload.deliveryId,
          payload.generation,
          'payments.checkout_lifecycle',
          async () => {
            if (
              job.name === 'checkout.cancelled.v1' &&
              poison.has(payload.aggregateId)
            ) {
              throw new UnrecoverableError('POISON_EVENT');
            }
            processed.push(payload.deliveryId);
          },
        );
      }),
    );
    await Promise.all(handles.map((h) => h.waitUntilReady()));
  });

  afterAll(async () => {
    await Promise.all(handles.map((h) => h.close()));
  });

  const poison = new Set<string>();

  it('delayed expiration: separate short execution spans with causal context, no long-running span', async () => {
    const checkoutId = randomUUID();
    const delayMs = 1_500;
    const repo = app.get(MessagingRepository);
    const origin = await getTracer().startActiveSpan(
      'test.origin',
      { kind: SpanKind.SERVER },
      async (span) => {
        const published = await repo.transactionWithRetry(async (tx) => {
          const dbNow = await repo.readDatabaseTime(tx);
          return app.get(OutboxService).publishInTx(
            tx,
            {
              eventType: 'checkout.created.v1',
              aggregateType: 'checkout',
              aggregateId: checkoutId,
              payload: {
                checkoutId,
                customerUserId: 'verify-user',
                totalAmountMinor: 100,
                currency: 'USD',
                reservationExpiresAt: new Date(
                  dbNow.getTime() + delayMs,
                ).toISOString(),
              },
            },
            {
              availableAtByConsumer: {
                'checkout.expiration': new Date(dbNow.getTime() + delayMs),
              },
            },
          );
        });
        span.end();
        return { ctx: span.spanContext(), published };
      },
    );
    const deliveryId = origin.published.deliveries[0]!.id;
    const availableAt = origin.published.deliveries[0]!.availableAt.getTime();

    await app.get(OutboxRelayService).relayDueBatch();
    await waitUntil(
      () => processed.includes(deliveryId),
      10_000,
      'delayed job',
    );
    await waitUntil(
      () =>
        tracing
          .spans()
          .some(
            (s) =>
              s.name === `process ${CHECKOUT_PROCESSING_QUEUE}` &&
              s.spanContext().traceId === origin.ctx.traceId,
          ),
      5_000,
      'process span',
    );

    const inTrace = tracing
      .spans()
      .filter((s) => s.spanContext().traceId === origin.ctx.traceId);
    const add = inTrace.find((s) =>
      s.name.startsWith(`add ${CHECKOUT_PROCESSING_QUEUE}`),
    )!;
    const processSpan = inTrace.find(
      (s) => s.name === `process ${CHECKOUT_PROCESSING_QUEUE}`,
    )!;
    const ms = (t: [number, number]) => t[0] * 1_000 + t[1] / 1e6;
    expect(childOf(processSpan, add)).toBe(true);
    // Enqueue ends immediately; execution starts only once eligible.
    expect(ms(add.duration)).toBeLessThan(1_000);
    expect(ms(processSpan.startTime)).toBeGreaterThanOrEqual(availableAt - 50);
    for (const span of inTrace) {
      expect(ms(span.duration), span.name).toBeLessThan(delayMs);
    }
  });

  it('Redis outage, then worker restart: dispatch failure telemetry, durable pending work and preserved context', async () => {
    const deadRedis = `redis://127.0.0.1:${await getFreePort()}`;
    process.env = {
      ...originalEnv,
      QUEUE_REDIS_URL: deadRedis,
      QUEUE_PREFIX: queuePrefix,
      QUEUE_CONNECT_TIMEOUT_MS: '300',
    };
    const outage = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    const checkoutId = randomUUID();
    const repo = app.get(MessagingRepository);
    const failedBefore = await telemetry.sum('orderflow.messaging.events', {
      'orderflow.messaging.event': 'dispatch_failed',
    });

    const origin = await getTracer().startActiveSpan(
      'test.origin',
      async (span) => {
        const published = await repo.transactionWithRetry((tx) =>
          app.get(OutboxService).publishInTx(tx, cancelledEvent(checkoutId)),
        );
        span.end();
        return { ctx: span.spanContext(), published };
      },
    );
    const deliveryId = origin.published.deliveries[0]!.id;

    try {
      await outage.get(OutboxRelayService).relayDueBatch();
    } finally {
      await outage.close().catch(() => undefined);
      process.env = {
        ...originalEnv,
        PAYMENTS_PROVIDER: 'simulated',
        QUEUE_PREFIX: queuePrefix,
      };
    }

    const failedDispatch = spans('outbox.dispatch').find(
      (s) => s.attributes['orderflow.outbox.delivery_id'] === deliveryId,
    )!;
    expect(failedDispatch.status.code).toBe(SpanStatusCode.ERROR);
    expect(failedDispatch.attributes['orderflow.outbox.dispatch_outcome']).toBe(
      'rescheduled',
    );
    expect(
      await telemetry.sum('orderflow.messaging.events', {
        'orderflow.messaging.event': 'dispatch_failed',
      }),
    ).toBe(failedBefore + 1);
    const [pending] = await db
      .select({ state: outboxDeliveries.state })
      .from(outboxDeliveries)
      .where(eq(outboxDeliveries.id, deliveryId));
    expect(pending!.state).toBe('pending');

    // A restarted worker (the API module's relay, with healthy Redis) picks the
    // delivery up after backoff and continues the original trace.
    await waitUntil(
      async () => {
        await app.get(OutboxRelayService).relayDueBatch();
        return processed.includes(deliveryId);
      },
      15_000,
      'recovered delivery',
    );
    const dispatches = spans('outbox.dispatch').filter(
      (s) => s.attributes['orderflow.outbox.delivery_id'] === deliveryId,
    );
    expect(dispatches.length).toBeGreaterThanOrEqual(2);
    const recovered = dispatches.at(-1)!;
    expect(recovered.attributes['orderflow.outbox.dispatch_outcome']).toBe(
      'dispatched',
    );
    expect(recovered.spanContext().traceId).toBe(origin.ctx.traceId);
    expect(parentSpanId(recovered)).toBe(parentSpanId(failedDispatch));
  });

  it('dead-letter replay: dead-letter and replay telemetry with recovery', async () => {
    const checkoutId = randomUUID();
    poison.add(checkoutId);
    const repo = app.get(MessagingRepository);
    const deadBefore = await telemetry.sum('orderflow.messaging.events', {
      'orderflow.messaging.event': 'dead_lettered',
    });
    const replayedBefore = await telemetry.sum('orderflow.messaging.events', {
      'orderflow.messaging.event': 'replayed',
    });
    const { deliveries } = await repo.transactionWithRetry((tx) =>
      app.get(OutboxService).publishInTx(tx, cancelledEvent(checkoutId)),
    );
    const deliveryId = deliveries[0]!.id;
    await app.get(OutboxRelayService).relayDueBatch();
    await waitUntil(
      async () => {
        const [row] = await db
          .select({ state: outboxDeliveries.state })
          .from(outboxDeliveries)
          .where(eq(outboxDeliveries.id, deliveryId));
        return row?.state === 'dead_lettered';
      },
      10_000,
      'dead letter',
    );
    expect(
      await telemetry.sum('orderflow.messaging.events', {
        'orderflow.messaging.event': 'dead_lettered',
      }),
    ).toBe(deadBefore + 1);

    poison.delete(checkoutId);
    await app.get(DeadLetterService).replayDeadLetterById({
      deliveryId,
      actor: 'verification-suite',
      reason: 'poison fixed',
    });
    await waitUntil(
      async () => {
        await app.get(OutboxRelayService).relayDueBatch();
        return processed.includes(deliveryId);
      },
      10_000,
      'replayed delivery processed',
    );
    const replay = spans('outbox.replay').find(
      (s) => s.attributes['orderflow.outbox.delivery_id'] === deliveryId,
    )!;
    expect(replay.attributes['orderflow.outbox.replay_outcome']).toBe(
      'replayed',
    );
    expect(
      await telemetry.sum('orderflow.messaging.events', {
        'orderflow.messaging.event': 'replayed',
      }),
    ).toBe(replayedBefore + 1);
  });
});

describe('payments', () => {
  async function seedPendingCheckout() {
    const customer = await seedUser('pay-customer');
    const owner = await seedUser('pay-owner');
    const store = await seedStore(db, owner, 'active');
    const product = await seedProduct(db, store, 900);
    await app
      .get(InventoryService)
      .adjust(store.organizationId, product.id, owner, {
        type: 'increase',
        quantity: 3,
        operationId: randomUUID(),
      });
    const orders = app.get(OrdersFacade);
    const checkout = await db.transaction(async (tx) => {
      const dbNow = await orders.readDatabaseTime(tx);
      const created = await orders.createPendingCheckout(tx, {
        customerUserId: customer,
        sourceCartId: randomUUID(),
        sourceCartRevision: 1,
        idempotencyKey: randomUUID(),
        requestFingerprint: `fp-${randomUUID()}`,
        totalAmountMinor: 900,
        currency: 'USD',
        reservationExpiresAt: new Date(dbNow.getTime() + 15 * 60_000),
        createdAt: dbNow,
        storeOrders: [
          {
            organizationId: store.organizationId,
            storeId: store.id,
            storeNameSnapshot: store.name,
            storeSlugSnapshot: store.slug,
            subtotalMinor: 900,
            items: [
              {
                productId: product.id,
                productNameSnapshot: product.name,
                skuSnapshot: product.sku,
                unitPriceMinor: 900,
                quantity: 1,
                lineTotalMinor: 900,
              },
            ],
          },
        ],
      });
      const orderItems = await orders.readOrderItems(tx, created.id);
      await app.get(InventoryFacade).reserveForCheckout(tx, {
        checkoutId: created.id,
        actorUserId: customer,
        items: orderItems.map((i) => ({
          orderItemId: i.id,
          productId: i.productId,
          organizationId: i.organizationId,
          storeId: i.storeId,
          quantity: i.quantity,
        })),
      });
      return created;
    });
    return { customer, checkout };
  }

  it('provider timeout: gateway timeout telemetry, then reconciliation recovers', async () => {
    const { customer, checkout } = await seedPendingCheckout();
    const timeoutsBefore = await telemetry.sum('orderflow.gateway.calls', {
      'orderflow.gateway.outcome': 'timeout',
    });
    gatewayStore.nextCreateIntentFailures.push('timeout_before');

    const result = await app
      .get(PaymentsService)
      .initiatePayment(customer, checkout.id);
    expect(result.statusCode).toBe(202);

    const gatewaySpan = spans('payment.gateway.execute').at(-1)!;
    expect(gatewaySpan.kind).toBe(SpanKind.CLIENT);
    expect(gatewaySpan.attributes['orderflow.gateway.outcome']).toBe('timeout');
    expect(
      await telemetry.sum('orderflow.gateway.calls', {
        'orderflow.gateway.outcome': 'timeout',
      }),
    ).toBe(timeoutsBefore + 1);

    await db
      .update(paymentGatewayOperations)
      .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
      .where(eq(paymentGatewayOperations.paymentId, result.body.payment.id));
    await app.get(PaymentReconciliationService).runSweep();

    expect(gatewayStore.intents.size).toBe(1);
    expect(spans('payment.operation.execute').length).toBeGreaterThan(0);
    expect(
      await telemetry.sum('orderflow.payment.transitions', {
        'orderflow.transition': 'intent_created',
      }),
    ).toBeGreaterThanOrEqual(1);
  });

  it('late capture and duplicate provider events: one compensation, transitions counted once', async () => {
    const { customer, checkout } = await seedPendingCheckout();
    const service = app.get(PaymentsService);
    await service.initiatePayment(customer, checkout.id);
    const [payment] = await db
      .select()
      .from(payments)
      .where(eq(payments.checkoutId, checkout.id));
    await app.get(CheckoutService).cancel(customer, checkout.id);
    gatewayStore.simulateCapture(payment!.providerPaymentId!);

    const count = (transition: string) =>
      telemetry.sum('orderflow.payment.transitions', {
        'orderflow.transition': transition,
      });
    const capturedBefore = await count('captured');
    const requestedBefore = await telemetry.sum(
      'orderflow.refund.transitions',
      {
        'orderflow.transition': 'requested',
      },
    );

    const event = gatewayStore.createNormalizedEvent(
      payment!.providerPaymentId!,
      'payment_intent.succeeded',
      { providerEventId: `evt_dup_${randomUUID()}` },
    );
    await service.recordAndProcessProviderEvent(event);
    await service.recordAndProcessProviderEvent(event); // exact duplicate
    await app.get(PaymentReconciliationService).runSweep();

    expect(await count('captured')).toBe(capturedBefore + 1);
    expect(
      await telemetry.sum('orderflow.refund.transitions', {
        'orderflow.transition': 'requested',
      }),
    ).toBe(requestedBefore + 1);
    expect(gatewayStore.createRefundCalls).toBe(1);

    const refundRequest = spans('refund.request').find(
      (s) => s.attributes['orderflow.payment.id'] === payment!.id,
    );
    expect(refundRequest?.attributes['orderflow.refund.reason']).toBe(
      'checkout_cancelled',
    );
    expect(
      spans('refund.execute').some(
        (s) => s.status.code !== SpanStatusCode.ERROR,
      ),
    ).toBe(true);
  });
});
