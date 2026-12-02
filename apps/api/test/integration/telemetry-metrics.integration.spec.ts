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
import { InventoryFacade } from '../../src/modules/inventory/inventory.facade.js';
import { CheckoutExpirationService } from '../../src/modules/checkout/checkout-expiration.service.js';
import { PaymentsFacade } from '../../src/modules/payments/payments.facade.js';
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
    const CAP = 3;
    const workers: TestingModule[] = [];

    beforeAll(async () => {
      process.env = {
        ...originalEnv,
        QUEUE_PREFIX: `orderflow_metrics_${randomUUID().slice(0, 8)}`,
        // Observation is driven explicitly by the test.
        ORDERFLOW_BACKLOG_OBSERVATION_INTERVAL_MS: '300000',
        ORDERFLOW_BACKLOG_COUNT_CAP: String(CAP),
      };
      for (let i = 0; i < 2; i++) {
        const worker = await Test.createTestingModule({
          imports: [WorkerModule],
        }).compile();
        await worker.init();
        workers.push(worker);
      }
      // Expire overdue checkouts left by earlier suites before truncating outbox tables.
      await api.get(CheckoutExpirationService).runSweep(1000);
      await db.execute(
        sql`TRUNCATE outbox_dead_letter_audits, inbox_messages, outbox_deliveries, outbox_events`,
      );
    });

    afterAll(async () => {
      for (const worker of workers.splice(0)) await worker.close();
      // Leave no overdue pending checkout behind for other suites.
      await api.get(CheckoutExpirationService).runSweep(100);
    });

    type DeliveryShape = {
      state: 'pending' | 'dispatched' | 'processing' | 'dead_lettered';
      availableIn: number;
      nextAttemptIn?: number;
      leaseIn?: number;
    };

    async function insertDelivery(shape: DeliveryShape) {
      const eventId = randomUUID();
      const aggregateId = randomUUID();
      const at = (seconds: number) =>
        sql`clock_timestamp() + make_interval(secs => ${seconds})`;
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
          state: shape.state,
          availableAt: at(shape.availableIn),
          nextAttemptAt: at(shape.nextAttemptIn ?? 0),
          leaseOwner: shape.state === 'processing' ? 'w' : null,
          leaseUntil: shape.leaseIn === undefined ? null : at(shape.leaseIn),
          lastDispatchedAt: shape.state === 'dispatched' ? at(-1) : null,
          deadLetteredAt: shape.state === 'dead_lettered' ? at(-1) : null,
        });
      });
    }

    const observeAll = () =>
      Promise.all(
        workers.map((w) => w.get(WorkerTelemetryService).observeOnce()),
      );
    const outboxState = async (state: string) =>
      telemetry.gauge('orderflow.outbox.deliveries', {
        'orderflow.outbox.state': state,
      });

    it('classifies outbox work like the relay and repair loops, using PostgreSQL time', async () => {
      // Claimable now: past-due retry, and a future-scheduled expiration that
      // the relay dispatches early as a delayed job.
      await insertDelivery({
        state: 'pending',
        availableIn: -40,
        nextAttemptIn: -40,
      });
      await insertDelivery({
        state: 'pending',
        availableIn: 900,
        nextAttemptIn: -5,
      });
      // Retry backoff: not claimable yet.
      await insertDelivery({
        state: 'pending',
        availableIn: -10,
        nextAttemptIn: 60,
      });
      // Delayed job waiting in BullMQ with a live lease.
      await insertDelivery({
        state: 'dispatched',
        availableIn: 900,
        leaseIn: 960,
      });
      // Live and expired leases.
      await insertDelivery({
        state: 'processing',
        availableIn: -5,
        leaseIn: 30,
      });
      await insertDelivery({
        state: 'dispatched',
        availableIn: -100,
        leaseIn: -70,
      });
      await insertDelivery({ state: 'dead_lettered', availableIn: -100 });

      await observeAll();

      expect(await outboxState('due')).toEqual([2]);
      expect(await outboxState('backoff')).toEqual([1]);
      expect(await outboxState('scheduled')).toEqual([1]);
      expect(await outboxState('in_flight')).toEqual([1]);
      expect(await outboxState('lease_expired')).toEqual([1]);
      expect(await outboxState('dead_lettered')).toEqual([1]);
      // Both workers report the same global value; the series is not doubled.
      expect(await telemetry.gauge('orderflow.outbox.eligible')).toEqual([2]);
      const [dueAge] = await telemetry.gauge(
        'orderflow.outbox.oldest_eligible_age',
      );
      expect(dueAge).toBeGreaterThanOrEqual(39);
      expect(dueAge).toBeLessThan(120);
      const [leaseAge] = await telemetry.gauge(
        'orderflow.outbox.oldest_expired_lease_age',
      );
      expect(leaseAge).toBeGreaterThanOrEqual(69);
    });

    it('reports counts above the cap as capped lower bounds without hiding the oldest item', async () => {
      // CAP + 2 additional due deliveries; the oldest is far older than the rest.
      await insertDelivery({
        state: 'pending',
        availableIn: -3_600,
        nextAttemptIn: -3_600,
      });
      for (let i = 0; i < CAP + 1; i++) {
        await insertDelivery({
          state: 'pending',
          availableIn: -1,
          nextAttemptIn: -1,
        });
      }
      await observeAll();

      expect(await outboxState('due')).toEqual([CAP]);
      expect(
        await telemetry.gauge('orderflow.backlog.capped', {
          'orderflow.backlog.source': 'outbox',
          'orderflow.backlog.metric': 'due',
        }),
      ).toEqual([1]);
      expect(
        await telemetry.gauge('orderflow.backlog.capped', {
          'orderflow.backlog.source': 'outbox',
          'orderflow.backlog.metric': 'backoff',
        }),
      ).toEqual([0]);
      const [dueAge] = await telemetry.gauge(
        'orderflow.outbox.oldest_eligible_age',
      );
      expect(dueAge).toBeGreaterThanOrEqual(3_599);
    });

    it('reports overdue expirations, exhausted provider events and unresolved failed refunds', async () => {
      const overdue = await seedCart(5, 1);
      // A realistic overdue checkout: reserved inventory and a past deadline,
      // so other suites' global expiration sweeps can expire it normally.
      await db.transaction(async (tx) => {
        const dbNow = await api.get(OrdersFacade).readDatabaseTime(tx);
        const created = await api.get(OrdersFacade).createPendingCheckout(tx, {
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
        const items = await api
          .get(OrdersFacade)
          .readOrderItems(tx, created.id);
        await api.get(InventoryFacade).reserveForCheckout(tx, {
          checkoutId: created.id,
          actorUserId: overdue.customer,
          items: items.map((item) => ({
            orderItemId: item.id,
            productId: item.productId,
            organizationId: item.organizationId,
            storeId: item.storeId,
            quantity: item.quantity,
          })),
        });
      });
      // A future deadline is not overdue.
      const future = await seedCart(5, 1);
      await api
        .get(CheckoutService)
        .create(future.customer, randomUUID(), future.quote.quoteToken!);

      const exhaustedId = randomUUID();
      await db.execute(sql`
        INSERT INTO payment_provider_events (id, provider, provider_scope, provider_event_id, event_type, provider_object_type, provider_object_id, processing_status, attempt_count, next_attempt_at)
        VALUES (${exhaustedId}, 'simulated', 'sim_default', ${`evt_${exhaustedId}`}, 'payment_intent.succeeded', 'payment_intent', 'pi_x', 'failed', 10, clock_timestamp() - interval '30 seconds')`);
      const claimedId = randomUUID();
      await db.execute(sql`
        INSERT INTO payment_provider_events (id, provider, provider_scope, provider_event_id, event_type, provider_object_type, provider_object_id, processing_status, attempt_count, next_attempt_at, event_claim_until, event_fence_token)
        VALUES (${claimedId}, 'simulated', 'sim_default', ${`evt_${claimedId}`}, 'payment_intent.succeeded', 'payment_intent', 'pi_claimed', 'failed', 1, clock_timestamp() - interval '120 seconds', clock_timestamp() + interval '60 seconds', 1)`);

      await observeAll();

      expect(
        await telemetry.gauge('orderflow.checkout.expiration.overdue'),
      ).toEqual([1]);
      const [lateness] = await telemetry.gauge(
        'orderflow.checkout.expiration.oldest_overdue_age',
      );
      expect(lateness).toBeGreaterThanOrEqual(89);
      expect(
        await telemetry.gauge('orderflow.payment.provider_events', {
          'orderflow.payment.event_state': 'due',
        }),
      ).toEqual([1]);
      expect(
        await telemetry.gauge('orderflow.payment.provider_events', {
          'orderflow.payment.event_state': 'in_flight',
        }),
      ).toEqual([1]);
      expect(
        await telemetry.gauge('orderflow.payment.provider_events.exhausted'),
      ).toEqual([1]);
      const [eventAge] = await telemetry.gauge(
        'orderflow.payment.provider_events.oldest_due_age',
      );
      expect(eventAge).toBeGreaterThanOrEqual(29);
      expect(eventAge).toBeLessThan(90);
      // Refund states are reported separately; failed refunds are unresolved.
      expect(
        await telemetry.gauge('orderflow.refunds', {
          'orderflow.refund.state': 'failed',
        }),
      ).toEqual([0]);

      expect(
        (await telemetry.points('orderflow.invariant.unguarded'))
          .map((p) => [String(p.attributes['orderflow.invariant']), p.value])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      ).toEqual([
        ['duplicate_inventory_consumption', 0],
        ['duplicate_payment', 0],
        ['duplicate_refund', 0],
      ]);
      for (const source of ['outbox', 'checkout', 'payments', 'invariants']) {
        const [lastSuccess] = await telemetry.gauge(
          'orderflow.backlog.observation.last_success',
          { 'orderflow.backlog.source': source },
        );
        expect(lastSuccess, source).toBeGreaterThan(0);
      }
    });

    it('reports a failed observation as missing data, never as zero, and never-successful sources as 0', async () => {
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
      expect(await outboxState('due')).toEqual([]);
      expect(
        await telemetry.sum('orderflow.backlog.observation.errors', {
          'orderflow.backlog.source': 'outbox',
        }),
      ).toBe(errorsBefore + 1);
      // Other sources keep reporting.
      expect(
        await telemetry.gauge('orderflow.checkout.expiration.overdue'),
      ).toEqual([1]);

      // A fresh observer whose source never succeeds reports last_success = 0.
      await workers[0]!.close();
      const fresh = await Test.createTestingModule({
        imports: [WorkerModule],
      }).compile();
      vi.spyOn(
        fresh.get(PaymentsFacade),
        'observeInvariantGuards',
      ).mockRejectedValue(new Error('permission denied'));
      await fresh.init();
      workers.splice(0, 1, fresh);
      await fresh.get(WorkerTelemetryService).observeOnce();
      expect(
        await telemetry.gauge('orderflow.backlog.observation.last_success', {
          'orderflow.backlog.source': 'invariants',
        }),
      ).toEqual([0]);
    });
  });
});
