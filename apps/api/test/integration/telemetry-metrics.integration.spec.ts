import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import { CHECKOUT_PROCESSING_QUEUE } from '../../src/infrastructure/queue/queue.constants.js';
import { CartService } from '../../src/modules/cart/cart.service.js';
import { CheckoutService } from '../../src/modules/checkout/checkout.service.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import { MessagingFacade } from '../../src/modules/messaging/messaging.facade.js';
import { OrdersFacade } from '../../src/modules/orders/orders.facade.js';
import {
  outboxDeliveries,
  outboxEvents,
} from '../../src/modules/messaging/messaging.tables.js';
import { WorkerModule } from '../../src/worker.module.js';
import { WorkerTelemetryService } from '../../src/worker-telemetry.service.js';
import { installInMemoryMetrics } from '../support/in-memory-metrics.js';
import { seedProduct } from '../support/product-fixture.js';
import { seedStore } from '../support/store-fixture.js';

describe('metrics semantics against PostgreSQL', () => {
  const originalEnv = { ...process.env };
  let telemetry: ReturnType<typeof installInMemoryMetrics>;
  let api: TestingModule;
  let db: Database;

  beforeAll(async () => {
    telemetry = installInMemoryMetrics();
    api = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await api.init();
    db = api.get(getDrizzleToken());
  });

  afterAll(async () => {
    await api?.close();
    await telemetry.uninstall();
    process.env = { ...originalEnv };
  });

  async function seedUser(prefix: string) {
    const id = randomUUID();
    await db.insert(user).values({
      id,
      name: prefix,
      email: `${prefix}-${id}@metrics-int.test`,
      emailVerified: true,
    });
    return id;
  }

  async function seedCart(stock: number, quantity: number) {
    const owner = await seedUser('owner');
    const customer = await seedUser('customer');
    const store = await seedStore(db, owner, 'active');
    const product = await seedProduct(db, store, 500);
    if (stock > 0) {
      await api
        .get(InventoryService)
        .adjust(store.organizationId, product.id, owner, {
          type: 'increase',
          quantity: stock,
          operationId: randomUUID(),
        });
    }
    await api.get(CartService).put(customer, product.id, quantity);
    const quote = await api.get(CheckoutService).quote(customer);
    return { customer, quote, store, product, owner };
  }

  it('counts committed checkout transitions once and ignores idempotent replays', async () => {
    const checkout = api.get(CheckoutService);
    const createdBefore = await telemetry.sum(
      'orderflow.checkout.transitions',
      {
        'orderflow.transition': 'created',
      },
    );
    const reservedBefore = await telemetry.sum('orderflow.inventory.outcomes', {
      'orderflow.outcome': 'reserved',
    });

    const { customer, quote } = await seedCart(5, 2);
    const key = randomUUID();
    const first = await checkout.create(customer, key, quote.quoteToken!);
    const replay = await checkout.create(customer, key, quote.quoteToken!);
    expect(replay.id).toBe(first.id);

    expect(
      await telemetry.sum('orderflow.checkout.transitions', {
        'orderflow.transition': 'created',
      }),
    ).toBe(createdBefore + 1);
    expect(
      await telemetry.sum('orderflow.inventory.outcomes', {
        'orderflow.outcome': 'reserved',
      }),
    ).toBe(reservedBefore + 1);

    const cancelledBefore = await telemetry.sum(
      'orderflow.checkout.transitions',
      { 'orderflow.transition': 'cancelled' },
    );
    await checkout.cancel(customer, first.id);
    await checkout.cancel(customer, first.id); // already cancelled: no transition
    expect(
      await telemetry.sum('orderflow.checkout.transitions', {
        'orderflow.transition': 'cancelled',
      }),
    ).toBe(cancelledBefore + 1);
  });

  it('records business rejections without a committed transition', async () => {
    const checkout = api.get(CheckoutService);
    const { customer, quote, store, product, owner } = await seedCart(3, 2);
    // Stock drops after quoting, so creation is rejected inside the transaction.
    await api
      .get(InventoryService)
      .adjust(store.organizationId, product.id, owner, {
        type: 'decrease',
        quantity: 2,
        operationId: randomUUID(),
      });
    const createdBefore = await telemetry.sum(
      'orderflow.checkout.transitions',
      {
        'orderflow.transition': 'created',
      },
    );
    const rejectedBefore = await telemetry.sum('orderflow.inventory.outcomes', {
      'orderflow.outcome': 'rejected',
    });

    await expect(
      checkout.create(customer, randomUUID(), quote.quoteToken!),
    ).rejects.toMatchObject({
      response: { code: 'CHECKOUT_INSUFFICIENT_STOCK' },
    });

    expect(
      await telemetry.sum('orderflow.checkout.transitions', {
        'orderflow.transition': 'created',
      }),
    ).toBe(createdBefore);
    expect(
      await telemetry.sum('orderflow.inventory.outcomes', {
        'orderflow.outcome': 'rejected',
      }),
    ).toBe(rejectedBefore + 1);
  });

  it('never exposes entity identifiers as metric attributes', async () => {
    const uuid =
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    for (const name of await telemetry.metricNames()) {
      for (const point of await telemetry.points(name)) {
        for (const value of Object.values(point.attributes)) {
          expect(String(value), `${name}`).not.toMatch(uuid);
        }
      }
    }
  });

  describe('durable backlog observation', () => {
    const workers: TestingModule[] = [];

    beforeAll(async () => {
      process.env = {
        ...originalEnv,
        QUEUE_PREFIX: `orderflow_metrics_${randomUUID().slice(0, 8)}`,
        // Observation is driven explicitly by the test.
        ORDERFLOW_BACKLOG_OBSERVATION_INTERVAL_MS: '300000',
      };
      for (let i = 0; i < 2; i++) {
        const worker = await Test.createTestingModule({
          imports: [WorkerModule],
        }).compile();
        await worker.init();
        workers.push(worker);
      }
      await db.execute(
        sql`TRUNCATE outbox_dead_letter_audits, inbox_messages, outbox_deliveries, outbox_events`,
      );
      await db.execute(
        sql`UPDATE checkouts SET status = 'cancelled', cancelled_at = clock_timestamp() WHERE status = 'pending_payment'`,
      );
    });

    afterAll(async () => {
      for (const worker of workers.splice(0)) await worker.close();
    });

    async function insertDelivery(availableInSeconds: number) {
      const eventId = randomUUID();
      const aggregateId = randomUUID();
      await db.transaction(async (tx) => {
        await tx.insert(outboxEvents).values({
          id: eventId,
          eventType: 'checkout.created.v1',
          aggregateType: 'checkout',
          aggregateId,
          payload: { checkoutId: aggregateId },
        });
        await tx.insert(outboxDeliveries).values({
          id: randomUUID(),
          eventId,
          consumer: 'checkout.expiration',
          queueName: CHECKOUT_PROCESSING_QUEUE,
          state: 'pending',
          availableAt: sql`clock_timestamp() + make_interval(secs => ${availableInSeconds})`,
          nextAttemptAt: sql`clock_timestamp() + make_interval(secs => ${Math.min(availableInSeconds, 0)})`,
        });
      });
    }

    it('reports eligible and overdue work from PostgreSQL time, excluding future-scheduled work, without double counting', async () => {
      await insertDelivery(-45); // eligible for ~45 s
      await insertDelivery(900); // delayed checkout expiration: not eligible
      const checkout = api.get(CheckoutService);
      // Checkouts are immutable apart from status transitions, so the overdue
      // fixture is created with a past deadline directly.
      const overdue = await seedCart(5, 1);
      await db.transaction(async (tx) => {
        const dbNow = await api.get(OrdersFacade).readDatabaseTime(tx);
        await api.get(OrdersFacade).createPendingCheckout(tx, {
          customerUserId: overdue.customer,
          sourceCartId: randomUUID(),
          sourceCartRevision: 1,
          idempotencyKey: randomUUID(),
          requestFingerprint: `fp-${randomUUID()}`,
          totalAmountMinor: 500,
          currency: 'USD',
          reservationExpiresAt: new Date(dbNow.getTime() - 90_000),
          createdAt: new Date(dbNow.getTime() - 120_000),
          storeOrders: [
            {
              organizationId: overdue.store.organizationId,
              storeId: overdue.store.id,
              storeNameSnapshot: overdue.store.name,
              storeSlugSnapshot: overdue.store.slug,
              subtotalMinor: 500,
              items: [
                {
                  productId: overdue.product.id,
                  productNameSnapshot: overdue.product.name,
                  skuSnapshot: overdue.product.sku,
                  unitPriceMinor: 500,
                  quantity: 1,
                  lineTotalMinor: 500,
                },
              ],
            },
          ],
        });
      });
      const future = await seedCart(5, 1);
      await checkout.create(
        future.customer,
        randomUUID(),
        future.quote.quoteToken!,
      );

      const observers = workers.map((w) => w.get(WorkerTelemetryService));
      await Promise.all(observers.map((o) => o.observeOnce()));

      // Both workers observe the same global scope; series are identical and
      // the exported value is the backlog itself, not a sum across workers.
      const eligible = await telemetry.gauge('orderflow.outbox.eligible', {
        'orderflow.observation.scope': 'global',
      });
      expect(eligible).toEqual([1]);
      const [age] = await telemetry.gauge(
        'orderflow.outbox.oldest_eligible_age',
      );
      expect(age).toBeGreaterThanOrEqual(44);
      expect(age).toBeLessThan(120);

      expect(
        await telemetry.gauge('orderflow.checkout.expiration.overdue'),
      ).toEqual([1]);
      const [lateness] = await telemetry.gauge(
        'orderflow.checkout.expiration.oldest_overdue_age',
      );
      expect(lateness).toBeGreaterThanOrEqual(89);

      // Financial uniqueness guards are present and validated.
      expect(
        (await telemetry.points('orderflow.invariant.unguarded'))
          .map((p) => [String(p.attributes['orderflow.invariant']), p.value])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      ).toEqual([
        ['duplicate_inventory_consumption', 0],
        ['duplicate_payment', 0],
        ['duplicate_refund', 0],
      ]);

      expect(
        await telemetry.gauge('orderflow.backlog.observation.last_success', {
          'orderflow.backlog.source': 'outbox',
        }),
      ).toHaveLength(1);
    });

    it('reports a failed observation as missing data, never as zero', async () => {
      const observer = workers[0]!.get(WorkerTelemetryService);
      const messaging = workers[0]!.get(MessagingFacade);
      const errorsBefore = await telemetry.sum(
        'orderflow.backlog.observation.errors',
        { 'orderflow.backlog.source': 'outbox' },
      );
      // Only one observer remains registered for this assertion.
      await workers[1]!.close();
      workers.splice(1, 1);

      const spy = vi
        .spyOn(messaging, 'observeBacklog')
        .mockRejectedValueOnce(new Error('connection terminated'));
      await observer.observeOnce();
      spy.mockRestore();

      expect(await telemetry.gauge('orderflow.outbox.eligible')).toEqual([]);
      expect(
        await telemetry.sum('orderflow.backlog.observation.errors', {
          'orderflow.backlog.source': 'outbox',
        }),
      ).toBe(errorsBefore + 1);
      // Other sources keep reporting.
      expect(
        await telemetry.gauge('orderflow.checkout.expiration.overdue'),
      ).toEqual([1]);
    });
  });
});
