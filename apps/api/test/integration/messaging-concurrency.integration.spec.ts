import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { UnrecoverableError } from 'bullmq';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { runTransactionWithRetry } from '../../src/infrastructure/database/transaction-retry.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import { CheckoutExpirationService } from '../../src/modules/checkout/checkout-expiration.service.js';
import { CheckoutService } from '../../src/modules/checkout/checkout.service.js';
import { InventoryFacade } from '../../src/modules/inventory/inventory.facade.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import {
  inventoryItems,
  inventoryReservationEvents,
  inventoryReservations,
} from '../../src/modules/inventory/inventory.tables.js';
import { InboxService } from '../../src/modules/messaging/inbox.service.js';
import { MessagingRepository } from '../../src/modules/messaging/messaging.repository.js';
import {
  inboxMessages,
  outboxDeliveries,
  outboxEvents,
} from '../../src/modules/messaging/messaging.tables.js';
import { OutboxRelayService } from '../../src/modules/messaging/outbox-relay.service.js';
import { OutboxService } from '../../src/modules/messaging/outbox.service.js';
import { OrdersFacade } from '../../src/modules/orders/orders.facade.js';
import { checkouts } from '../../src/modules/orders/orders.tables.js';
import { PaymentReconciliationService } from '../../src/modules/payments/payment-reconciliation.service.js';
import { PaymentsService } from '../../src/modules/payments/payments.service.js';
import {
  paymentRefunds,
  payments,
} from '../../src/modules/payments/payments.tables.js';
import { WorkerModule } from '../../src/worker.module.js';
import { seedProduct } from '../support/product-fixture.js';
import { SimulatedGatewayHttpServer } from '../support/simulated-gateway-server.js';
import { seedStore } from '../support/store-fixture.js';

describe('Messaging, expiration & retry concurrency (PostgreSQL + Redis integration)', () => {
  const originalEnv = { ...process.env };
  const modules: TestingModule[] = [];
  let simServer: SimulatedGatewayHttpServer;
  let simUrl: string;

  beforeAll(async () => {
    simServer = new SimulatedGatewayHttpServer('sim_msg_conc');
    simUrl = await simServer.start();
  }, 30_000);

  afterAll(async () => {
    await simServer?.close();
    process.env = { ...originalEnv };
  }, 30_000);

  afterEach(async () => {
    while (modules.length > 0) {
      await modules.pop()?.close();
    }
    process.env = { ...originalEnv };
    simServer.store.reset('sim_msg_conc');
  });

  async function bootWorker(overrides: Record<string, string> = {}) {
    process.env = {
      ...originalEnv,
      QUEUE_PREFIX: `orderflow_conc_${randomUUID().slice(0, 8)}`,
      WORKER_CONSUMERS_ENABLED: 'false',
      CHECKOUT_EXPIRATION_SWEEP_ENABLED: 'false',
      PAYMENTS_RECONCILIATION_ENABLED: 'false',
      PAYMENTS_PROVIDER: 'simulated',
      PAYMENTS_SIMULATED_SCOPE: 'sim_msg_conc',
      PAYMENTS_SIMULATED_URL: simUrl,
      OUTBOX_MAX_PROCESS_ATTEMPTS: '3',
      ...overrides,
    };
    const mod = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await mod.init();
    modules.push(mod);
    const db = mod.get<Database>(getDrizzleToken());
    return { mod, db };
  }

  async function seedVerifiedUser(db: Database, prefix: string) {
    const id = randomUUID();
    await db.insert(user).values({
      id,
      name: prefix,
      email: `${prefix}-${id}@msg-conc.test`,
      emailVerified: true,
    });
    return id;
  }

  async function seedExpiredPendingCheckout(
    mod: TestingModule,
    db: Database,
    store: Awaited<ReturnType<typeof seedStore>>,
    product: Awaited<ReturnType<typeof seedProduct>>,
    customerId: string,
    offsetMs: number,
  ) {
    const orders = mod.get(OrdersFacade);
    const inventory = mod.get(InventoryFacade);
    const outbox = mod.get(OutboxService);

    return db.transaction(async (tx) => {
      const dbNow = await orders.readDatabaseTime(tx);
      const expiresAt = new Date(dbNow.getTime() + offsetMs);
      const createdAt = new Date(
        Math.min(dbNow.getTime() - 10_000, expiresAt.getTime() - 1_000),
      );
      const checkout = await orders.createPendingCheckout(tx, {
        customerUserId: customerId,
        sourceCartId: randomUUID(),
        sourceCartRevision: 1,
        idempotencyKey: randomUUID(),
        requestFingerprint: `fp-${randomUUID()}`,
        totalAmountMinor: product.priceMinor,
        currency: 'USD',
        reservationExpiresAt: expiresAt,
        createdAt,
        storeOrders: [
          {
            organizationId: store.organizationId,
            storeId: store.id,
            storeNameSnapshot: store.name,
            storeSlugSnapshot: store.slug,
            subtotalMinor: product.priceMinor,
            items: [
              {
                productId: product.id,
                productNameSnapshot: product.name,
                skuSnapshot: product.sku,
                unitPriceMinor: product.priceMinor,
                quantity: 1,
                lineTotalMinor: product.priceMinor,
              },
            ],
          },
        ],
      });
      const orderItem = checkout.storeOrders[0]!.items[0]!;
      await inventory.reserveForCheckout(tx, {
        checkoutId: checkout.id,
        actorUserId: customerId,
        items: [
          {
            orderItemId: orderItem.id,
            productId: product.id,
            organizationId: store.organizationId,
            storeId: store.id,
            quantity: 1,
          },
        ],
      });
      const published = await outbox.publishInTx(
        tx,
        {
          eventType: 'checkout.created.v1',
          aggregateType: 'checkout',
          aggregateId: checkout.id,
          payload: {
            checkoutId: checkout.id,
            customerUserId: customerId,
            totalAmountMinor: checkout.totalAmountMinor,
            currency: 'USD',
            reservationExpiresAt: expiresAt.toISOString(),
          },
        },
        {
          occurredAt: createdAt,
          availableAtByConsumer: {
            'checkout.expiration': expiresAt,
          },
        },
      );
      return {
        checkout,
        delivery: published.deliveries[0]!,
      };
    });
  }

  it('recovers real PostgreSQL serialization (40001) and deadlock (40P01) failures with backoff without duplicating writes', async () => {
    const { db } = await bootWorker();
    const owner = await seedVerifiedUser(db, 'retry-owner');
    const store = await seedStore(db, owner, 'active');
    const p1 = await seedProduct(db, store, 400);
    const p2 = await seedProduct(db, store, 500);

    // 1. Real 40001 SSI conflict recovery under SERIALIZABLE without duplicate side effect.
    const probeIdA = randomUUID();
    const probeIdB = randomUUID();
    await db.execute(
      sql`CREATE TABLE IF NOT EXISTS retry_probe (id uuid primary key, tag text not null)`,
    );
    await db.execute(sql`TRUNCATE retry_probe`);

    let bothRead!: () => void;
    let reads = 0;
    const ready = new Promise<void>((r) => {
      bothRead = r;
    });

    await Promise.all([
      runTransactionWithRetry(
        db,
        async (tx) => {
          await tx.execute(sql`SELECT count(*) FROM retry_probe`);
          reads += 1;
          if (reads === 2) bothRead();
          if (reads < 3) await ready;
          await tx.execute(
            sql`INSERT INTO retry_probe (id, tag) VALUES (${probeIdA}, 'txA') ON CONFLICT DO NOTHING`,
          );
        },
        {
          scope: 'test-ssi',
          isolationLevel: 'serializable',
          exhaustedMessage: 'conflict',
          maxAttempts: 4,
          backoff: { initialDelayMs: 10, maxDelayMs: 40 },
        },
      ),
      runTransactionWithRetry(
        db,
        async (tx) => {
          await tx.execute(sql`SELECT count(*) FROM retry_probe`);
          reads += 1;
          if (reads === 2) bothRead();
          if (reads < 3) await ready;
          await tx.execute(
            sql`INSERT INTO retry_probe (id, tag) VALUES (${probeIdB}, 'txB') ON CONFLICT DO NOTHING`,
          );
        },
        {
          scope: 'test-ssi',
          isolationLevel: 'serializable',
          exhaustedMessage: 'conflict',
          maxAttempts: 4,
          backoff: { initialDelayMs: 10, maxDelayMs: 40 },
        },
      ),
    ]);

    const probeCount = await db.execute<{ cnt: number }>(
      sql`SELECT count(*)::int AS cnt FROM retry_probe`,
    );
    expect(probeCount.rows[0]?.cnt).toBe(2);

    // 2. Real 40P01 deadlock recovery: two transactions lock products in opposite order.
    let p1Locked!: () => void;
    let p2Locked!: () => void;
    const p1Done = new Promise<void>((r) => {
      p1Locked = r;
    });
    const p2Done = new Promise<void>((r) => {
      p2Locked = r;
    });
    let tx1Attempts = 0;
    let tx2Attempts = 0;

    await Promise.all([
      runTransactionWithRetry(
        db,
        async (tx) => {
          tx1Attempts += 1;
          await tx.execute(
            sql`SELECT id FROM products WHERE id = ${p1.id} FOR UPDATE`,
          );
          if (tx1Attempts === 1) {
            p1Locked();
            await p2Done;
          }
          await tx.execute(
            sql`SELECT id FROM products WHERE id = ${p2.id} FOR UPDATE`,
          );
        },
        {
          scope: 'test-deadlock',
          exhaustedMessage: 'deadlock',
          maxAttempts: 4,
          backoff: { initialDelayMs: 10, maxDelayMs: 40 },
        },
      ),
      runTransactionWithRetry(
        db,
        async (tx) => {
          tx2Attempts += 1;
          await tx.execute(
            sql`SELECT id FROM products WHERE id = ${p2.id} FOR UPDATE`,
          );
          if (tx2Attempts === 1) {
            p2Locked();
            await p1Done;
          }
          await tx.execute(
            sql`SELECT id FROM products WHERE id = ${p1.id} FOR UPDATE`,
          );
        },
        {
          scope: 'test-deadlock',
          exhaustedMessage: 'deadlock',
          maxAttempts: 4,
          backoff: { initialDelayMs: 10, maxDelayMs: 40 },
        },
      ),
    ]);

    expect(tx1Attempts + tx2Attempts).toBeGreaterThanOrEqual(3);
  });

  it('processes concurrent inbox deliveries, duplicate deliveries, and outbox relay without contention failures or DLQ entries', async () => {
    const { mod, db } = await bootWorker();
    const outbox = mod.get(OutboxService);
    const inbox = mod.get(InboxService);
    const relay = mod.get(OutboxRelayService);
    const repo = mod.get(MessagingRepository);

    const published = await Promise.all(
      Array.from({ length: 25 }, async () => {
        const checkoutId = randomUUID();
        return repo.transactionWithRetry((tx) =>
          outbox.publishInTx(tx, {
            eventType: 'checkout.cancelled.v1',
            aggregateType: 'checkout',
            aggregateId: checkoutId,
            payload: {
              checkoutId,
              customerUserId: 'conc-user',
              cancelledAt: new Date().toISOString(),
            },
          }),
        );
      }),
    );

    // Process 25 distinct deliveries concurrently at generation 1.
    const consumerResults = await Promise.all(
      published.map((p) =>
        inbox.executeTransactionalConsumer(
          p.deliveries[0]!.id,
          1,
          'payments.checkout_lifecycle',
          async () => ({ outcome: 'processed' }),
        ),
      ),
    );
    expect(consumerResults.every((r) => r.status === 'processed')).toBe(true);

    // Also verify concurrent relay + consumer execution on another 25 deliveries.
    const relayBatch = await Promise.all(
      Array.from({ length: 25 }, async () => {
        const checkoutId = randomUUID();
        return repo.transactionWithRetry((tx) =>
          outbox.publishInTx(tx, {
            eventType: 'checkout.cancelled.v1',
            aggregateType: 'checkout',
            aggregateId: checkoutId,
            payload: {
              checkoutId,
              customerUserId: 'conc-relay-user',
              cancelledAt: new Date().toISOString(),
            },
          }),
        );
      }),
    );
    const relayRes = await relay.relayDueBatch(500);
    expect(relayRes.claimed).toBeGreaterThanOrEqual(25);
    expect(relayRes.failed).toBe(0);

    const relayedDeliveries = await db
      .select()
      .from(outboxDeliveries)
      .where(
        inArray(
          outboxDeliveries.id,
          relayBatch.map((p) => p.deliveries[0]!.id),
        ),
      );
    expect(relayedDeliveries).toHaveLength(25);
    expect(relayedDeliveries.every((d) => d.state === 'dispatched')).toBe(true);

    const relayedResults = await Promise.all(
      relayedDeliveries.map((d) =>
        inbox.executeTransactionalConsumer(
          d.id,
          d.generation,
          'payments.checkout_lifecycle',
          async () => ({ outcome: 'processed' }),
        ),
      ),
    );
    expect(relayedResults.every((r) => r.status === 'processed')).toBe(true);

    const deliveryIds = [...published, ...relayBatch].map(
      (p) => p.deliveries[0]!.id,
    );
    const rows = await db
      .select()
      .from(outboxDeliveries)
      .where(inArray(outboxDeliveries.id, deliveryIds));
    expect(rows).toHaveLength(50);
    expect(rows.every((r) => r.state === 'completed')).toBe(true);

    // Duplicate delivery race: two distinct deliveries for the same (consumer, event_id) race tryInsertInbox.
    const dupCheckoutId = randomUUID();
    const dupPublished = await repo.transactionWithRetry((tx) =>
      outbox.publishInTx(tx, {
        eventType: 'checkout.cancelled.v1',
        aggregateType: 'checkout',
        aggregateId: dupCheckoutId,
        payload: {
          checkoutId: dupCheckoutId,
          customerUserId: 'dup-user',
          cancelledAt: new Date().toISOString(),
        },
      }),
    );
    const d1 = dupPublished.deliveries[0]!;
    let runs = 0;
    const dupOutcomes = await Promise.all(
      Array.from({ length: 5 }, () =>
        inbox.executeTransactionalConsumer(
          d1.id,
          1,
          'payments.checkout_lifecycle',
          async () => {
            runs += 1;
          },
        ),
      ),
    );
    expect(runs).toBe(1);
    expect(dupOutcomes.filter((r) => r.status === 'processed')).toHaveLength(1);
    expect(dupOutcomes.filter((r) => r.status === 'duplicate')).toHaveLength(4);
    expect(
      await db.$count(
        inboxMessages,
        eq(inboxMessages.eventId, dupPublished.event.id),
      ),
    ).toBe(1);
  });

  it('expires 20 concurrent checkouts once across competing delivery workers and sweep with exact stock release and zero DLQ', async () => {
    const { mod, db } = await bootWorker();
    const inventory = mod.get(InventoryService);
    const expiration = mod.get(CheckoutExpirationService);

    const owner = await seedVerifiedUser(db, 'exp-owner');
    const store = await seedStore(db, owner, 'active');
    const product = await seedProduct(db, store, 1000);
    await inventory.adjust(store.organizationId, product.id, owner, {
      type: 'increase',
      quantity: 50,
      operationId: randomUUID(),
    });

    const seeded = await Promise.all(
      Array.from({ length: 20 }, async (_, idx) => {
        const cust = await seedVerifiedUser(db, `exp-cust-${idx}`);
        return seedExpiredPendingCheckout(
          mod,
          db,
          store,
          product,
          cust,
          -5_000,
        );
      }),
    );

    expect(
      await inventory.read(store.organizationId, product.id),
    ).toMatchObject({ onHand: 50, reserved: 20, available: 30 });

    // Race all 20 event-driven expiration deliveries concurrently against two sweep passes.
    const [sweepA, sweepB, ...deliveryRes] = await Promise.all([
      expiration.runSweep(20),
      expiration.runSweep(20),
      ...seeded.map((item) =>
        expiration.processExpirationDelivery(item.delivery.id, 1),
      ),
    ]);

    expect(sweepA + sweepB).toBeGreaterThanOrEqual(0);
    expect(
      deliveryRes.every(
        (r) =>
          r.status === 'processed' ||
          r.status === 'duplicate' ||
          r.status === 'stale',
      ),
    ).toBe(true);

    const checkoutIds = seeded.map((s) => s.checkout.id);
    const checkoutRows = await db
      .select()
      .from(checkouts)
      .where(inArray(checkouts.id, checkoutIds));
    expect(checkoutRows).toHaveLength(20);
    expect(checkoutRows.every((c) => c.status === 'expired')).toBe(true);

    const resRows = await db
      .select()
      .from(inventoryReservations)
      .where(inArray(inventoryReservations.checkoutId, checkoutIds));
    expect(resRows).toHaveLength(20);
    expect(resRows.every((r) => r.status === 'released')).toBe(true);

    const releasedEvents = await db
      .select()
      .from(inventoryReservationEvents)
      .where(
        and(
          inArray(inventoryReservationEvents.checkoutId, checkoutIds),
          eq(inventoryReservationEvents.eventType, 'released'),
        ),
      );
    expect(releasedEvents).toHaveLength(20);

    expect(
      await inventory.read(store.organizationId, product.id),
    ).toMatchObject({ onHand: 50, reserved: 0, available: 50 });

    const dlqRows = await db
      .select()
      .from(outboxDeliveries)
      .where(
        and(
          inArray(
            outboxDeliveries.id,
            seeded.map((s) => s.delivery.id),
          ),
          eq(outboxDeliveries.state, 'dead_lettered'),
        ),
      );
    expect(dlqRows).toHaveLength(0);
  });

  it('resolves expiration vs payment capture races cleanly without double release or duplicate compensation', async () => {
    const { mod, db } = await bootWorker();
    const inventory = mod.get(InventoryService);
    const expiration = mod.get(CheckoutExpirationService);
    const paymentsService = mod.get(PaymentsService);

    const owner = await seedVerifiedUser(db, 'race-owner');
    const store = await seedStore(db, owner, 'active');
    const product = await seedProduct(db, store, 1500);
    await inventory.adjust(store.organizationId, product.id, owner, {
      type: 'increase',
      quantity: 30,
      operationId: randomUUID(),
    });

    const raceRuns = 8;
    const scenarios = [];
    for (let i = 0; i < raceRuns; i += 1) {
      const cust = await seedVerifiedUser(db, `race-cust-${i}`);
      const seeded = await seedExpiredPendingCheckout(
        mod,
        db,
        store,
        product,
        cust,
        i % 2 === 0 ? 5_000 : 350,
      );
      await paymentsService.initiatePayment(cust, seeded.checkout.id);
      scenarios.push({ cust, seeded, waitExpired: i % 2 === 1 });
    }

    for (const entry of scenarios) {
      if (entry.waitExpired) {
        await new Promise((r) => setTimeout(r, 400));
      }
      const paymentRow = await db
        .select()
        .from(payments)
        .where(eq(payments.checkoutId, entry.seeded.checkout.id))
        .then((rows) => rows[0]!);
      expect(paymentRow.collectionStatus).toBe('awaiting_payment');

      const capturedObs = simServer.store.simulateCapture(
        paymentRow.providerPaymentId!,
      );

      await Promise.all([
        expiration.processExpirationDelivery(entry.seeded.delivery.id, 1),
        expiration.runSweep(10),
        paymentsService.applyVerifiedPaymentObservation(capturedObs, {
          expectedPaymentId: paymentRow.id,
        }),
      ]);

      const [finalCheckout] = await db
        .select()
        .from(checkouts)
        .where(eq(checkouts.id, entry.seeded.checkout.id));
      const [finalRes] = await db
        .select()
        .from(inventoryReservations)
        .where(eq(inventoryReservations.checkoutId, entry.seeded.checkout.id));
      const [finalPay] = await db
        .select()
        .from(payments)
        .where(eq(payments.checkoutId, entry.seeded.checkout.id));
      const refunds = finalPay
        ? await db
            .select()
            .from(paymentRefunds)
            .where(eq(paymentRefunds.paymentId, finalPay.id))
        : [];

      expect(['confirmed', 'expired']).toContain(finalCheckout!.status);
      if (finalCheckout!.status === 'confirmed') {
        expect(finalRes!.status).toBe('consumed');
        expect(finalPay?.applicationStatus).toBe('applied');
        expect(refunds).toHaveLength(0);
      } else {
        expect(finalRes!.status).toBe('released');
        if (finalPay?.collectionStatus === 'captured') {
          expect(finalPay.applicationStatus).toBe('rejected');
          expect(refunds).toHaveLength(1);
        }
      }
    }

    // Drain any compensating refunds or cancel operations created by the race so shared DB stays clean.
    await mod.get(PaymentReconciliationService).runSweep();
    for (const entry of scenarios) {
      const [finalPay] = await db
        .select()
        .from(payments)
        .where(eq(payments.checkoutId, entry.seeded.checkout.id));
      if (finalPay) {
        const settledRefunds = await db
          .select()
          .from(paymentRefunds)
          .where(eq(paymentRefunds.paymentId, finalPay.id));
        for (const r of settledRefunds) {
          expect(r.status).toBe('succeeded');
        }
      }
    }

    expect(
      await inventory.read(store.organizationId, product.id),
    ).toMatchObject({ reserved: 0 });
  });

  it('routes permanent UnrecoverableError failures directly to DLQ', async () => {
    const { mod, db } = await bootWorker({ OUTBOX_MAX_PROCESS_ATTEMPTS: '5' });
    const outbox = mod.get(OutboxService);
    const inbox = mod.get(InboxService);
    const repo = mod.get(MessagingRepository);

    const checkoutId = randomUUID();
    const { deliveries } = await repo.transactionWithRetry((tx) =>
      outbox.publishInTx(tx, {
        eventType: 'checkout.cancelled.v1',
        aggregateType: 'checkout',
        aggregateId: checkoutId,
        payload: {
          checkoutId,
          customerUserId: 'perm-fail-user',
          cancelledAt: new Date().toISOString(),
        },
      }),
    );
    const deliveryId = deliveries[0]!.id;

    await expect(
      inbox.executeTransactionalConsumer(
        deliveryId,
        1,
        'payments.checkout_lifecycle',
        async () => {
          throw new UnrecoverableError('PERMANENT_PAYLOAD_ERROR');
        },
      ),
    ).rejects.toThrow(UnrecoverableError);

    const row = await repo.readDeliveryById(db, deliveryId);
    expect(row?.state).toBe('dead_lettered');
    expect(row?.processAttempts).toBe(1);
    expect(row?.deadLetteredAt).not.toBeNull();
    expect(row?.lastErrorCode).toBe('UnrecoverableError');

    const events = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, checkoutId));
    expect(events).toHaveLength(1);
  });
});
