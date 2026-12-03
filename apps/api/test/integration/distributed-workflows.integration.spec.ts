import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { and, eq, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import { CartService } from '../../src/modules/cart/cart.service.js';
import { CheckoutFacade } from '../../src/modules/checkout/checkout.facade.js';
import { CheckoutService } from '../../src/modules/checkout/checkout.service.js';
import { InventoryFacade } from '../../src/modules/inventory/inventory.facade.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import { MessagingFacade } from '../../src/modules/messaging/messaging.facade.js';
import {
  inboxMessages,
  outboxDeliveries,
  outboxEvents,
} from '../../src/modules/messaging/messaging.tables.js';
import { OrdersFacade } from '../../src/modules/orders/orders.facade.js';
import { checkouts } from '../../src/modules/orders/orders.tables.js';
import {
  PAYMENT_CIRCUIT_BREAKER,
  type PaymentCircuitBreaker,
} from '../../src/modules/payments/gateways/payment-circuit-breaker.js';
import { PaymentReconciliationService } from '../../src/modules/payments/payment-reconciliation.service.js';
import { PaymentsFacade } from '../../src/modules/payments/payments.facade.js';
import { PaymentsService } from '../../src/modules/payments/payments.service.js';
import {
  paymentGatewayOperations,
  paymentProviderEvents,
  paymentRefunds,
  payments,
} from '../../src/modules/payments/payments.tables.js';
import { WorkerModule } from '../../src/worker.module.js';
import { seedProduct } from '../support/product-fixture.js';
import { SimulatedGatewayHttpServer } from '../support/simulated-gateway-server.js';
import { seedStore } from '../support/store-fixture.js';

async function waitUntil(
  check: () => Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${label} within ${timeoutMs}ms`);
}

describe('Distributed checkout & payment workflows (Stage 03 integration)', () => {
  const originalEnv = { ...process.env };
  const modules: TestingModule[] = [];
  const servers: SimulatedGatewayHttpServer[] = [];

  async function flushRedisPrefix(redisUrl: string, prefix: string) {
    const client = new Redis(redisUrl);
    try {
      const keys = await client.keys(`${prefix}:*`);
      if (keys.length > 0) {
        await client.del(...keys);
      }
    } finally {
      await client.quit().catch(() => client.disconnect());
    }
  }

  async function cleanDatabase(db: Database) {
    await db.execute(
      sql`TRUNCATE inbox_messages, outbox_dead_letter_audits, outbox_deliveries, outbox_events, payment_provider_events, payment_gateway_operations, payment_refunds, payments, inventory_reservation_events, inventory_reservations, order_items, store_orders, checkouts, cart_items, carts CASCADE`,
    );
  }

  async function seedVerifiedCustomer(db: Database, prefix: string) {
    const id = randomUUID();
    await db.insert(user).values({
      id,
      name: prefix,
      email: `${prefix}-${id}@dist-wf.test`,
      emailVerified: true,
    });
    return id;
  }

  async function seedCartForCheckout(
    mod: TestingModule,
    db: Database,
    stock = 10,
  ) {
    const ownerId = await seedVerifiedCustomer(db, 'owner');
    const customerId = await seedVerifiedCustomer(db, 'buyer');
    const store = await seedStore(db, ownerId, 'active');
    const product = await seedProduct(db, store, 2_500);
    const inventoryService = mod.get(InventoryService);
    await inventoryService.adjust(store.organizationId, product.id, ownerId, {
      type: 'increase',
      quantity: stock,
      operationId: randomUUID(),
    });

    const cartService = mod.get(CartService);
    await cartService.put(customerId, product.id, 2);
    const quote = await mod.get(CheckoutService).quote(customerId);
    if (!quote.quoteToken || !quote.cartId) {
      throw new Error(
        'Expected quoteToken and cartId for eligible checkout quote',
      );
    }
    return {
      customerId,
      cartId: quote.cartId,
      product,
      store,
      quoteToken: quote.quoteToken,
    };
  }

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(async () => {
    while (modules.length > 0) {
      const mod = modules.pop()!;
      await mod.close();
    }
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await srv.close();
    }
    process.env = { ...originalEnv };
  });

  it('publishes checkout.created.v1 with delayed expiration, reschedules early delivery without inbox, and expires at deadline via worker consumers', async () => {
    const prefix = `orderflow_dw1_${randomUUID().slice(0, 8)}`;
    process.env = {
      ...originalEnv,
      NODE_ENV: 'test',
      PAYMENTS_PROVIDER: 'simulated',
      PAYMENTS_SIMULATED_SCOPE: 'sim_dw1',
      QUEUE_PREFIX: prefix,
      WORKER_CONSUMERS_ENABLED: 'true',
      OUTBOX_RELAY_INTERVAL_MS: '100',
      OUTBOX_REPAIR_INTERVAL_MS: '500',
      CHECKOUT_EXPIRATION_SWEEP_INTERVAL_MS: '60000',
      PAYMENTS_RECONCILIATION_INTERVAL_MS: '100',
    };

    const app = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    await app.init();
    modules.push(app);

    const db = app.get<Database>(getDrizzleToken());
    await cleanDatabase(db);

    const checkoutService = app.get(CheckoutService);
    const checkoutFacade = app.get(CheckoutFacade);
    const ordersFacade = app.get(OrdersFacade);
    const inventoryFacade = app.get(InventoryFacade);
    const inventoryService = app.get(InventoryService);
    const messagingFacade = app.get(MessagingFacade);

    // 1. Standard checkout creation publishes delayed checkout.created.v1 and reschedules early delivery without inbox.
    const { customerId, quoteToken, product, store } =
      await seedCartForCheckout(app, db);
    const created = await checkoutService.create(
      customerId,
      randomUUID(),
      quoteToken,
    );

    const [createdEvent] = await db
      .select()
      .from(outboxEvents)
      .where(
        and(
          eq(outboxEvents.aggregateId, created.id),
          eq(outboxEvents.eventType, 'checkout.created.v1'),
        ),
      );
    expect(createdEvent).toBeDefined();

    const [createdDelivery] = await db
      .select()
      .from(outboxDeliveries)
      .where(eq(outboxDeliveries.eventId, createdEvent!.id));
    expect(createdDelivery).toBeDefined();
    expect(createdDelivery!.consumer).toBe('checkout.expiration');
    expect(createdDelivery!.availableAt.toISOString()).toBe(
      created.reservationExpiresAt,
    );

    const earlyRes = await checkoutFacade.processExpirationDelivery(
      createdDelivery!.id,
      createdDelivery!.generation,
    );
    expect(earlyRes.status).toBe('rescheduled');

    const inboxRowsAfterEarly = await db
      .select()
      .from(inboxMessages)
      .where(eq(inboxMessages.eventId, createdEvent!.id));
    expect(inboxRowsAfterEarly).toHaveLength(0);

    // 2. Short-deadline pending checkout expires via WorkerConsumersService once deadline passes.
    const workerApp = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await workerApp.init();
    modules.push(workerApp);

    const seeded = await seedCartForCheckout(app, db, 10);
    const shortCheckout = await db.transaction(async (tx) => {
      const createdAt = await ordersFacade.readDatabaseTime(tx);
      const shortDeadline = new Date(createdAt.getTime() + 250);
      const detail = await ordersFacade.createPendingCheckout(tx, {
        customerUserId: seeded.customerId,
        sourceCartId: seeded.cartId,
        sourceCartRevision: 1,
        idempotencyKey: randomUUID(),
        requestFingerprint: `fp-${randomUUID()}`,
        totalAmountMinor: 5_000,
        currency: 'USD',
        reservationExpiresAt: shortDeadline,
        createdAt,
        storeOrders: [
          {
            organizationId: seeded.store.organizationId,
            storeId: seeded.store.id,
            storeNameSnapshot: seeded.store.name,
            storeSlugSnapshot: seeded.store.slug,
            subtotalMinor: 5_000,
            items: [
              {
                productId: seeded.product.id,
                productNameSnapshot: seeded.product.name,
                skuSnapshot: seeded.product.sku,
                unitPriceMinor: 2_500,
                quantity: 2,
                lineTotalMinor: 5_000,
              },
            ],
          },
        ],
      });
      await inventoryFacade.reserveForCheckout(tx, {
        checkoutId: detail.id,
        actorUserId: seeded.customerId,
        items: detail.storeOrders.flatMap((so) =>
          so.items.map((item) => ({
            orderItemId: item.id,
            productId: item.productId,
            organizationId: item.organizationId,
            storeId: item.storeId,
            quantity: item.quantity,
          })),
        ),
      });
      await messagingFacade.publishInTx(
        tx,
        {
          eventType: 'checkout.created.v1',
          aggregateType: 'checkout',
          aggregateId: detail.id,
          payload: {
            checkoutId: detail.id,
            customerUserId: detail.customerUserId,
            totalAmountMinor: detail.totalAmountMinor,
            currency: 'USD',
            reservationExpiresAt: shortDeadline.toISOString(),
          },
        },
        {
          availableAtByConsumer: {
            'checkout.expiration': shortDeadline,
          },
        },
      );
      return detail;
    });

    await waitUntil(
      async () => {
        const [row] = await db
          .select()
          .from(checkouts)
          .where(eq(checkouts.id, shortCheckout.id));
        const [expiredEvt] = await db
          .select()
          .from(outboxEvents)
          .where(
            and(
              eq(outboxEvents.aggregateId, shortCheckout.id),
              eq(outboxEvents.eventType, 'checkout.expired.v1'),
            ),
          );
        if (!expiredEvt) return false;
        const [lifecycleInbox] = await db
          .select()
          .from(inboxMessages)
          .where(
            and(
              eq(inboxMessages.eventId, expiredEvt.id),
              eq(inboxMessages.consumer, 'payments.checkout_lifecycle'),
            ),
          );
        return row?.status === 'expired' && Boolean(lifecycleInbox);
      },
      10_000,
      'worker expiration and checkout.expired.v1 consumption',
    );

    const invAfter = await inventoryService.read(
      seeded.store.organizationId,
      seeded.product.id,
    );
    expect(invAfter.reserved).toBe(0);
    expect(
      (await inventoryService.read(store.organizationId, product.id)).reserved,
    ).toBe(2);

    await flushRedisPrefix(process.env.REDIS_URL!, prefix);
  });

  it('coordinates checkout cancellation with payments while preserving review flags and retry budgets', async () => {
    const server = new SimulatedGatewayHttpServer('sim_dw2');
    servers.push(server);
    const simUrl = await server.start();

    const prefix = `orderflow_dw2_${randomUUID().slice(0, 8)}`;
    process.env = {
      ...originalEnv,
      NODE_ENV: 'test',
      PAYMENTS_PROVIDER: 'simulated',
      PAYMENTS_SIMULATED_SCOPE: 'sim_dw2',
      PAYMENTS_SIMULATED_URL: simUrl,
      QUEUE_PREFIX: prefix,
      WORKER_CONSUMERS_ENABLED: 'true',
      OUTBOX_RELAY_INTERVAL_MS: '100',
      OUTBOX_REPAIR_INTERVAL_MS: '500',
      CHECKOUT_EXPIRATION_SWEEP_INTERVAL_MS: '60000',
      PAYMENTS_RECONCILIATION_INTERVAL_MS: '100',
    };

    const app = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    await app.init();
    modules.push(app);

    const worker = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await worker.init();
    modules.push(worker);

    const db = app.get<Database>(getDrizzleToken());
    await cleanDatabase(db);

    const checkoutService = app.get(CheckoutService);
    const paymentsService = app.get(PaymentsService);

    // Case A: Checkout cancelled without any payment -> safe no-op without creating a payment.
    const noPay = await seedCartForCheckout(app, db);
    const cNoPay = await checkoutService.create(
      noPay.customerId,
      randomUUID(),
      noPay.quoteToken,
    );
    await checkoutService.cancel(noPay.customerId, cNoPay.id);

    await waitUntil(
      async () => {
        const [evt] = await db
          .select()
          .from(outboxEvents)
          .where(
            and(
              eq(outboxEvents.aggregateId, cNoPay.id),
              eq(outboxEvents.eventType, 'checkout.cancelled.v1'),
            ),
          );
        if (!evt) return false;
        const [inbox] = await db
          .select()
          .from(inboxMessages)
          .where(eq(inboxMessages.eventId, evt.id));
        return Boolean(inbox);
      },
      10_000,
      'checkout.cancelled.v1 without payment processed',
    );
    expect(
      await db
        .select()
        .from(payments)
        .where(eq(payments.checkoutId, cNoPay.id)),
    ).toHaveLength(0);

    // Case B: Checkout with awaiting_payment PaymentIntent -> cancellation triggers cancel_intent via worker.
    const withPay = await seedCartForCheckout(app, db);
    const cWithPay = await checkoutService.create(
      withPay.customerId,
      randomUUID(),
      withPay.quoteToken,
    );
    await paymentsService.initiatePayment(withPay.customerId, cWithPay.id);
    await checkoutService.cancel(withPay.customerId, cWithPay.id);

    await waitUntil(
      async () => {
        const [p] = await db
          .select()
          .from(payments)
          .where(eq(payments.checkoutId, cWithPay.id));
        return p?.collectionStatus === 'cancelled';
      },
      10_000,
      'worker cancelling payment after checkout cancellation',
    );

    // Case C: Payment with reviewRequired=true and existing attemptCount>0 must stay untouched.
    const reviewed = await seedCartForCheckout(app, db);
    const cReviewed = await checkoutService.create(
      reviewed.customerId,
      randomUUID(),
      reviewed.quoteToken,
    );
    await paymentsService.initiatePayment(reviewed.customerId, cReviewed.id);
    const [reviewedPay] = await db
      .select()
      .from(payments)
      .where(eq(payments.checkoutId, cReviewed.id));
    expect(reviewedPay).toBeDefined();

    await db
      .update(payments)
      .set({
        reviewRequired: true,
        reviewReasonCode: 'external_dispute_activity',
      })
      .where(eq(payments.id, reviewedPay!.id));

    const cancelOpId = randomUUID();
    await db.insert(paymentGatewayOperations).values({
      id: cancelOpId,
      paymentId: reviewedPay!.id,
      operationType: 'cancel_intent',
      idempotencyKey: `orderflow:cancel_intent:${reviewedPay!.id}`,
      requestFingerprint: `fp_${randomUUID()}`,
      status: 'uncertain',
      attemptCount: 3,
      firstAttemptAt: new Date(Date.now() - 60_000),
      nextAttemptAt: new Date(Date.now() + 60_000),
    });

    await checkoutService.cancel(reviewed.customerId, cReviewed.id);
    await waitUntil(
      async () => {
        const [evt] = await db
          .select()
          .from(outboxEvents)
          .where(
            and(
              eq(outboxEvents.aggregateId, cReviewed.id),
              eq(outboxEvents.eventType, 'checkout.cancelled.v1'),
            ),
          );
        if (!evt) return false;
        const [inbox] = await db
          .select()
          .from(inboxMessages)
          .where(eq(inboxMessages.eventId, evt.id));
        return Boolean(inbox);
      },
      10_000,
      'reviewed payment checkout.cancelled.v1 inbox',
    );

    const [payAfterReview] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, reviewedPay!.id));
    expect(payAfterReview).toBeDefined();
    expect(payAfterReview!.reviewRequired).toBe(true);
    expect(payAfterReview!.reviewReasonCode).toBe('external_dispute_activity');

    const [cancelOpAfter] = await db
      .select()
      .from(paymentGatewayOperations)
      .where(eq(paymentGatewayOperations.id, cancelOpId));
    expect(cancelOpAfter).toBeDefined();
    expect(cancelOpAfter!.attemptCount).toBe(3);
    expect(cancelOpAfter!.status).toBe('uncertain');

    await flushRedisPrefix(process.env.REDIS_URL!, prefix);
  });

  it('processes all five payment-processing work kinds over RemoteSimulatedPaymentGateway', async () => {
    const server = new SimulatedGatewayHttpServer('sim_dw3');
    servers.push(server);
    const simUrl = await server.start();

    const prefix = `orderflow_dw3_${randomUUID().slice(0, 8)}`;
    process.env = {
      ...originalEnv,
      NODE_ENV: 'test',
      PAYMENTS_PROVIDER: 'simulated',
      PAYMENTS_SIMULATED_SCOPE: 'sim_dw3',
      PAYMENTS_SIMULATED_URL: simUrl,
      QUEUE_PREFIX: prefix,
      WORKER_CONSUMERS_ENABLED: 'true',
      OUTBOX_RELAY_INTERVAL_MS: '100',
      OUTBOX_REPAIR_INTERVAL_MS: '500',
      CHECKOUT_EXPIRATION_SWEEP_INTERVAL_MS: '60000',
      PAYMENTS_RECONCILIATION_INTERVAL_MS: '100',
    };

    const app = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    await app.init();
    modules.push(app);

    const worker = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await worker.init();
    modules.push(worker);

    const db = app.get<Database>(getDrizzleToken());
    await cleanDatabase(db);

    const checkoutService = app.get(CheckoutService);
    const paymentsService = app.get(PaymentsService);

    // 1. Cross-process RemoteSimulatedPaymentGateway + worker reconcile_payment + verify_admin_request
    const s1 = await seedCartForCheckout(app, db);
    const c1 = await checkoutService.create(
      s1.customerId,
      randomUUID(),
      s1.quoteToken,
    );
    const p1Init = await paymentsService.initiatePayment(s1.customerId, c1.id);
    expect(p1Init.statusCode).toBe(200);
    const [p1Row] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, p1Init.body.payment.id));
    expect(p1Row?.providerPaymentId).toBeTruthy();
    const pi1 = p1Row!.providerPaymentId!;
    server.store.simulateCapture(pi1);

    await db
      .update(payments)
      .set({ nextReconcileAt: new Date(Date.now() - 1_000) })
      .where(eq(payments.id, p1Init.body.payment.id));

    await waitUntil(
      async () => {
        const [p] = await db
          .select()
          .from(payments)
          .where(eq(payments.id, p1Init.body.payment.id));
        const [c] = await db
          .select()
          .from(checkouts)
          .where(eq(checkouts.id, c1.id));
        return (
          p?.collectionStatus === 'captured' &&
          p?.applicationStatus === 'applied' &&
          c?.status === 'confirmed'
        );
      },
      10_000,
      'reconcile_payment worker confirming captured payment over RemoteSimulatedPaymentGateway',
    );

    await paymentsService.requestAdminReconciliation(
      p1Init.body.payment.id,
      'admin-user-1',
    );
    await waitUntil(
      async () => {
        const [p] = await db
          .select()
          .from(payments)
          .where(eq(payments.id, p1Init.body.payment.id));
        return p?.verificationStatus === 'verified';
      },
      10_000,
      'verify_admin_request worker job',
    );

    // 2. process_provider_event + execute_gateway_operation (create_compensating_refund) + reconcile_refund
    const s2 = await seedCartForCheckout(app, db);
    const c2 = await checkoutService.create(
      s2.customerId,
      randomUUID(),
      s2.quoteToken,
    );
    const p2Init = await paymentsService.initiatePayment(s2.customerId, c2.id);
    const p2Id = p2Init.body.payment.id;
    const [p2Row] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, p2Id));
    expect(p2Row?.providerPaymentId).toBeTruthy();
    const pi2 = p2Row!.providerPaymentId!;

    await checkoutService.cancel(s2.customerId, c2.id);
    server.store.simulateCapture(pi2);
    await db.insert(paymentProviderEvents).values({
      id: randomUUID(),
      provider: 'simulated',
      providerScope: 'sim_dw3',
      providerEventId: `evt_${randomUUID()}`,
      eventType: 'payment_intent.succeeded',
      providerObjectType: 'payment_intent',
      providerObjectId: pi2,
      paymentId: p2Id,
      correlationPaymentId: p2Id,
      correlationCheckoutId: c2.id,
      processingStatus: 'received',
      attemptCount: 0,
      nextAttemptAt: new Date(Date.now() - 1_000),
      receivedAt: new Date(Date.now() - 1_000),
    });

    await waitUntil(
      async () => {
        const [ref] = await db
          .select()
          .from(paymentRefunds)
          .where(eq(paymentRefunds.paymentId, p2Id));
        return ref?.status === 'succeeded' && Boolean(ref.providerRefundId);
      },
      10_000,
      'process_provider_event and compensating refund operation execution',
    );

    // Seed a processing refund in simulator + DB so reconcile_refund polls it to succeeded.
    const s2b = await seedCartForCheckout(app, db);
    const c2b = await checkoutService.create(
      s2b.customerId,
      randomUUID(),
      s2b.quoteToken,
    );
    await checkoutService.cancel(s2b.customerId, c2b.id);
    const pay2bId = randomUUID();
    const refund2bId = randomUUID();
    const pi2b = `pi_sim_ref_${randomUUID()}`;
    const re2b = `re_sim_ref_${randomUUID()}`;

    server.store.intents.set(pi2b, {
      providerScope: 'sim_dw3',
      providerPaymentId: pi2b,
      collectionStatus: 'captured',
      amountMinor: c2b.totalAmountMinor,
      capturedAmountMinor: c2b.totalAmountMinor,
      currency: 'usd',
      paymentMethodType: 'card',
      captureMethod: 'automatic',
      liveMode: false,
      correlationPaymentId: pay2bId,
      correlationCheckoutId: c2b.id,
      clientSecret: 'cs_sim',
      lastErrorCode: null,
      observedAt: new Date(),
    });
    server.store.refunds.set(re2b, {
      providerScope: 'sim_dw3',
      providerRefundId: re2b,
      providerPaymentId: pi2b,
      status: 'succeeded',
      amountMinor: c2b.totalAmountMinor,
      currency: 'usd',
      liveMode: false,
      correlationPaymentId: pay2bId,
      correlationRefundId: refund2bId,
      correlationCheckoutId: c2b.id,
      compensationReason: 'checkout_cancelled',
      failureCode: null,
      observedAt: new Date(),
    });

    await db.transaction(async (tx) => {
      await tx.insert(payments).values({
        id: pay2bId,
        checkoutId: c2b.id,
        customerUserId: s2b.customerId,
        provider: 'simulated',
        providerScope: 'sim_dw3',
        providerPaymentId: pi2b,
        expectedAmountMinor: c2b.totalAmountMinor,
        capturedAmountMinor: c2b.totalAmountMinor,
        currency: 'USD',
        collectionStatus: 'captured',
        capturedAt: new Date(),
        applicationStatus: 'rejected',
        rejectionReasonCode: 'checkout_cancelled',
        nextReconcileAt: new Date(Date.now() - 1_000),
      });
      await tx.insert(paymentRefunds).values({
        id: refund2bId,
        paymentId: pay2bId,
        provider: 'simulated',
        providerScope: 'sim_dw3',
        providerRefundId: re2b,
        amountMinor: c2b.totalAmountMinor,
        currency: 'USD',
        compensationReason: 'checkout_cancelled',
        status: 'processing',
      });
    });

    await waitUntil(
      async () => {
        const [ref] = await db
          .select()
          .from(paymentRefunds)
          .where(eq(paymentRefunds.id, refund2bId));
        return ref?.status === 'succeeded';
      },
      10_000,
      'reconcile_refund worker job',
    );

    await flushRedisPrefix(process.env.REDIS_URL!, prefix);
  });

  it('enforces circuit breaker deferrals without consuming attempts and still escalates expired replay windows', async () => {
    const server = new SimulatedGatewayHttpServer('sim_dw4');
    servers.push(server);
    const simUrl = await server.start();

    const prefix = `orderflow_dw4_${randomUUID().slice(0, 8)}`;
    process.env = {
      ...originalEnv,
      NODE_ENV: 'test',
      PAYMENTS_PROVIDER: 'simulated',
      PAYMENTS_SIMULATED_SCOPE: 'sim_dw4',
      PAYMENTS_SIMULATED_URL: simUrl,
      PAYMENTS_BREAKER_FAILURE_THRESHOLD: '2',
      PAYMENTS_BREAKER_OPEN_MS: '300',
      PAYMENTS_BREAKER_HALF_OPEN_MAX_PROBES: '1',
      QUEUE_PREFIX: prefix,
      WORKER_CONSUMERS_ENABLED: 'false',
    };

    const app = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    await app.init();
    modules.push(app);

    const worker = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await worker.init();
    modules.push(worker);

    const db = app.get<Database>(getDrizzleToken());
    await cleanDatabase(db);

    const checkoutService = app.get(CheckoutService);
    const workerReconciler = worker.get(PaymentReconciliationService);
    const workerBreaker = worker.get<PaymentCircuitBreaker>(
      PAYMENT_CIRCUIT_BREAKER,
    );
    const workerFacade = worker.get(PaymentsFacade);

    // Circuit breaker: open on transient outage, defer without incrementing attemptCount, and recover via half-open.
    server.store.nextCreateIntentFailures.push('unavailable', 'unavailable');
    const s3 = await seedCartForCheckout(app, db);
    const c3 = await checkoutService.create(
      s3.customerId,
      randomUUID(),
      s3.quoteToken,
    );
    const paymentId3 = randomUUID();
    const opId3 = randomUUID();
    await db.transaction(async (tx) => {
      await tx.insert(payments).values({
        id: paymentId3,
        checkoutId: c3.id,
        customerUserId: s3.customerId,
        provider: 'simulated',
        providerScope: 'sim_dw4',
        providerPaymentId: null,
        expectedAmountMinor: c3.totalAmountMinor,
        currency: 'USD',
        collectionStatus: 'provisioning',
        applicationStatus: 'pending',
      });
      await tx.insert(paymentGatewayOperations).values({
        id: opId3,
        paymentId: paymentId3,
        operationType: 'create_intent',
        idempotencyKey: `orderflow:create_intent:${paymentId3}`,
        requestFingerprint: `fp_${randomUUID()}`,
        status: 'pending',
        attemptCount: 0,
        nextAttemptAt: new Date(Date.now() - 1_000),
      });
    });

    workerBreaker.reset();
    await expect(
      workerReconciler.executeGatewayOperationById(opId3),
    ).resolves.toBe(false);
    await db
      .update(paymentGatewayOperations)
      .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
      .where(eq(paymentGatewayOperations.id, opId3));
    await expect(
      workerReconciler.executeGatewayOperationById(opId3),
    ).resolves.toBe(false);

    expect(workerBreaker.getState()).toBe('open');
    const [opAfterTrip] = await db
      .select()
      .from(paymentGatewayOperations)
      .where(eq(paymentGatewayOperations.id, opId3));
    expect(opAfterTrip).toBeDefined();
    expect(opAfterTrip!.attemptCount).toBe(2);

    const callsBeforeOpenDefer = server.store.createIntentCalls;
    await db
      .update(paymentGatewayOperations)
      .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
      .where(eq(paymentGatewayOperations.id, opId3));
    await expect(
      workerFacade.processPaymentWork('execute_gateway_operation', opId3),
    ).resolves.toBe(false);

    expect(server.store.createIntentCalls).toBe(callsBeforeOpenDefer);
    const [opAfterDefer] = await db
      .select()
      .from(paymentGatewayOperations)
      .where(eq(paymentGatewayOperations.id, opId3));
    expect(opAfterDefer).toBeDefined();
    expect(opAfterDefer!.attemptCount).toBe(2);
    expect(opAfterDefer!.lastErrorCode).toBe('PROVIDER_CIRCUIT_OPEN');

    await new Promise((r) => setTimeout(r, 350));
    await db
      .update(paymentGatewayOperations)
      .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
      .where(eq(paymentGatewayOperations.id, opId3));
    await expect(
      workerFacade.processPaymentWork('execute_gateway_operation', opId3),
    ).resolves.toBe(true);
    expect(workerBreaker.getState()).toBe('closed');

    // 4. Expired replay window must still escalate to review_required even while breaker is open.
    server.setTransportOutage(true);
    await expect(
      workerBreaker.execute(() => Promise.reject(new Error('forced_1'))),
    ).rejects.toThrow();
    await expect(
      workerBreaker.execute(() => Promise.reject(new Error('forced_2'))),
    ).rejects.toThrow();
    expect(workerBreaker.getState()).toBe('open');

    const s4 = await seedCartForCheckout(app, db);
    const c4 = await checkoutService.create(
      s4.customerId,
      randomUUID(),
      s4.quoteToken,
    );
    const paymentId4 = randomUUID();
    const opId4 = randomUUID();
    await db.transaction(async (tx) => {
      await tx.insert(payments).values({
        id: paymentId4,
        checkoutId: c4.id,
        customerUserId: s4.customerId,
        provider: 'simulated',
        providerScope: 'sim_dw4',
        providerPaymentId: null,
        expectedAmountMinor: c4.totalAmountMinor,
        currency: 'USD',
        collectionStatus: 'provisioning',
        applicationStatus: 'pending',
      });
      await tx.insert(paymentGatewayOperations).values({
        id: opId4,
        paymentId: paymentId4,
        operationType: 'create_intent',
        idempotencyKey: `orderflow:create_intent:${paymentId4}`,
        requestFingerprint: `fp_${randomUUID()}`,
        status: 'uncertain',
        attemptCount: 1,
        firstAttemptAt: new Date(Date.now() - 25 * 3_600_000),
        nextAttemptAt: new Date(Date.now() - 1_000),
      });
    });

    await expect(
      workerFacade.processPaymentWork('execute_gateway_operation', opId4),
    ).resolves.toBe(false);

    const [op4After] = await db
      .select()
      .from(paymentGatewayOperations)
      .where(eq(paymentGatewayOperations.id, opId4));
    expect(op4After).toBeDefined();
    expect(op4After!.status).toBe('review_required');
    expect(op4After!.lastErrorCode).toBe('create_intent_replay_window_expired');

    await flushRedisPrefix(process.env.REDIS_URL!, prefix);
  });
});
