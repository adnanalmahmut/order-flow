import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { and, eq, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import { CheckoutExpirationService } from '../../src/modules/checkout/checkout-expiration.service.js';
import { InventoryFacade } from '../../src/modules/inventory/inventory.facade.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import {
  inventoryItems,
  inventoryReservationEvents,
} from '../../src/modules/inventory/inventory.tables.js';
import { OrdersFacade } from '../../src/modules/orders/orders.facade.js';
import {
  checkouts,
  storeOrders,
} from '../../src/modules/orders/orders.tables.js';
import {
  PAYMENT_CIRCUIT_BREAKER,
  type PaymentCircuitBreaker,
} from '../../src/modules/payments/gateways/payment-circuit-breaker.js';
import { PaymentReconciliationService } from '../../src/modules/payments/payment-reconciliation.service.js';
import { PaymentsFacade } from '../../src/modules/payments/payments.facade.js';
import { PaymentsRepository } from '../../src/modules/payments/payments.repository.js';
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

describe('Stage 03 — Payment resilience and financial invariant verification (HTTP simulator + multi-worker)', () => {
  const originalEnv = { ...process.env };
  let simServer: SimulatedGatewayHttpServer;
  let simUrl: string;
  let redisUrl: string;

  beforeAll(async () => {
    redisUrl = process.env.REDIS_URL!;
    simServer = new SimulatedGatewayHttpServer('sim_resilience');
    simUrl = await simServer.start();
  }, 30_000);

  afterAll(async () => {
    process.env = { ...originalEnv };
    await simServer?.close();
  }, 30_000);

  beforeEach(() => {
    simServer.store.reset('sim_resilience');
    simServer.setDelayMs(0);
    simServer.setTransportOutage(false);
    simServer.setRequestHook(null);
    simServer.setAfterHook(null);
  });

  async function bootApp(extraEnv: Record<string, string> = {}) {
    const queuePrefix = `orderflow_pay_res_${randomUUID().slice(0, 8)}`;
    process.env = {
      ...originalEnv,
      REDIS_URL: redisUrl,
      QUEUE_REDIS_URL: redisUrl,
      QUEUE_PREFIX: queuePrefix,
      PAYMENTS_PROVIDER: 'simulated',
      PAYMENTS_SIMULATED_SCOPE: 'sim_resilience',
      PAYMENTS_SIMULATED_URL: simUrl,
      PAYMENTS_RECONCILIATION_ENABLED: 'false',
      CHECKOUT_EXPIRATION_SWEEP_ENABLED: 'false',
      WORKER_CONSUMERS_ENABLED: 'false',
      ...extraEnv,
    };

    const mod = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    await mod.init();
    const db = mod.get<Database>(getDrizzleToken());

    return {
      mod,
      db,
      queuePrefix,
      async cleanup() {
        await mod.close();
        const client = new Redis(redisUrl);
        try {
          const keys = await client.keys(`${queuePrefix}:*`);
          if (keys.length > 0) await client.del(...keys);
        } finally {
          await client.quit().catch(() => client.disconnect());
        }
      },
    };
  }

  async function bootWorker(extraEnv: Record<string, string> = {}) {
    const queuePrefix = `orderflow_pay_w_${randomUUID().slice(0, 8)}`;
    process.env = {
      ...originalEnv,
      REDIS_URL: redisUrl,
      QUEUE_REDIS_URL: redisUrl,
      QUEUE_PREFIX: queuePrefix,
      PAYMENTS_PROVIDER: 'simulated',
      PAYMENTS_SIMULATED_SCOPE: 'sim_resilience',
      PAYMENTS_SIMULATED_URL: simUrl,
      PAYMENTS_RECONCILIATION_ENABLED: 'false',
      WORKER_CONSUMERS_ENABLED: 'false',
      ...extraEnv,
    };
    const mod = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await mod.init();
    return {
      mod,
      async cleanup() {
        await mod.close();
        const client = new Redis(redisUrl);
        try {
          const keys = await client.keys(`${queuePrefix}:*`);
          if (keys.length > 0) await client.del(...keys);
        } finally {
          await client.quit().catch(() => client.disconnect());
        }
      },
    };
  }

  async function seedPendingCheckout(
    mod: Awaited<ReturnType<typeof bootApp>>['mod'],
    db: Database,
    ttlMs = 15 * 60_000,
    amountMinor = 2_400,
  ) {
    const customerId = `cust-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    await db.insert(user).values([
      {
        id: customerId,
        name: 'Customer',
        email: `${customerId}@pay-resilience.test`,
        emailVerified: true,
      },
      {
        id: ownerId,
        name: 'Owner',
        email: `${ownerId}@pay-resilience.test`,
        emailVerified: true,
      },
    ]);
    const store = await seedStore(db, ownerId, 'active');
    const product = await seedProduct(db, store, amountMinor);
    const inventoryService = mod.get(InventoryService);
    await inventoryService.adjust(store.organizationId, product.id, ownerId, {
      type: 'increase',
      quantity: 5,
      operationId: randomUUID(),
    });

    const ordersFacade = mod.get(OrdersFacade);
    const inventoryFacade = mod.get(InventoryFacade);

    const checkout = await db.transaction(async (tx) => {
      const dbNow = await ordersFacade.readDatabaseTime(tx);
      const created = await ordersFacade.createPendingCheckout(tx, {
        customerUserId: customerId,
        sourceCartId: randomUUID(),
        sourceCartRevision: 1,
        idempotencyKey: randomUUID(),
        requestFingerprint: `fp-${randomUUID()}`,
        totalAmountMinor: amountMinor,
        currency: 'USD',
        reservationExpiresAt: new Date(dbNow.getTime() + ttlMs),
        createdAt: dbNow,
        storeOrders: [
          {
            organizationId: store.organizationId,
            storeId: store.id,
            storeNameSnapshot: store.name,
            storeSlugSnapshot: store.slug,
            subtotalMinor: amountMinor,
            items: [
              {
                productId: product.id,
                productNameSnapshot: product.name,
                skuSnapshot: product.sku,
                unitPriceMinor: amountMinor,
                quantity: 1,
                lineTotalMinor: amountMinor,
              },
            ],
          },
        ],
      });
      const orderItem = created.storeOrders[0]!.items[0]!;
      await inventoryFacade.reserveForCheckout(tx, {
        checkoutId: created.id,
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
      return created;
    });

    return { customerId, checkout, store, product };
  }

  async function truncateDomainTables(db: Database) {
    await db.execute(
      sql`TRUNCATE inbox_messages, outbox_dead_letter_audits, outbox_deliveries, outbox_events, payment_provider_events, payment_gateway_operations, payment_refunds, payments, inventory_reservation_events, inventory_reservations, order_items, store_orders, checkouts CASCADE`,
    );
  }

  it('recovers ambiguous drop_before, drop_after, and timeout_after outcomes across create_intent, cancel_intent, and compensating refund without duplicate provider mutations', async () => {
    const appCtx = await bootApp();
    try {
      const { mod, db } = appCtx;
      await truncateDomainTables(db);
      const paymentsService = mod.get(PaymentsService);
      const reconService = mod.get(PaymentReconciliationService);
      const repo = mod.get(PaymentsRepository);

      // 1. Transport drop BEFORE create_intent mutation -> safe retry creates exactly 1 intent.
      const s1 = await seedPendingCheckout(mod, db);
      let droppedOnce = false;
      simServer.setRequestHook((path, _body, req, res) => {
        if (path === '/v1/payment-intents' && !droppedOnce) {
          droppedOnce = true;
          req.socket.destroy();
          res.destroy();
        }
      });
      const r1 = await paymentsService.initiatePayment(
        s1.customerId,
        s1.checkout.id,
      );
      simServer.setRequestHook(null);
      expect(r1.statusCode).toBe(202);
      expect(simServer.store.intents.size).toBe(0);

      await db
        .update(paymentGatewayOperations)
        .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(eq(paymentGatewayOperations.paymentId, r1.body.payment.id));
      await reconService.runSweep();
      expect(simServer.store.intents.size).toBe(1);
      const p1 = await paymentsService.readCustomerPaymentByCheckout(
        s1.customerId,
        s1.checkout.id,
      );
      expect(p1.collectionStatus).toBe('awaiting_payment');

      // 2. Transport drop AFTER create_intent mutation -> provider created intent, response lost, idempotent replay binds without duplicate.
      const s2 = await seedPendingCheckout(mod, db);
      let droppedAfterCreate = false;
      simServer.setAfterHook((path, _body, req, res) => {
        if (path === '/v1/payment-intents' && !droppedAfterCreate) {
          droppedAfterCreate = true;
          req.socket.destroy();
          res.destroy();
        }
      });
      const r2 = await paymentsService.initiatePayment(
        s2.customerId,
        s2.checkout.id,
      );
      simServer.setAfterHook(null);
      expect(r2.statusCode).toBe(202);
      expect(simServer.store.intents.size).toBe(2);

      const callsBeforeCreateReplay = simServer.store.createIntentCalls;
      await db
        .update(paymentGatewayOperations)
        .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(eq(paymentGatewayOperations.paymentId, r2.body.payment.id));
      await reconService.runSweep();
      expect(simServer.store.createIntentCalls).toBe(
        callsBeforeCreateReplay + 1,
      );
      expect(simServer.store.intents.size).toBe(2);
      const p2 = await paymentsService.readCustomerPaymentByCheckout(
        s2.customerId,
        s2.checkout.id,
      );
      expect(p2.collectionStatus).toBe('awaiting_payment');

      // 3. Ambiguous timeout_after on cancel_intent -> replay binds cancelled state without double cancel error.
      simServer.store.nextCancelIntentFailures.push('timeout_after');
      const [p2Row] = await db
        .select()
        .from(payments)
        .where(eq(payments.id, r2.body.payment.id));
      await db.transaction(async (tx) => {
        const locked = await repo.lockPaymentById(tx, p2Row!.id);
        const dbNow = await repo.readDatabaseTime(tx);
        await paymentsService.ensureCancelIntentOpInTx(tx, locked!, dbNow);
      });
      await db
        .update(paymentGatewayOperations)
        .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(
          and(
            eq(paymentGatewayOperations.paymentId, p2Row!.id),
            eq(paymentGatewayOperations.operationType, 'cancel_intent'),
          ),
        );
      await reconService.runSweep();
      const [cancelOpMid] = await db
        .select()
        .from(paymentGatewayOperations)
        .where(
          and(
            eq(paymentGatewayOperations.paymentId, p2Row!.id),
            eq(paymentGatewayOperations.operationType, 'cancel_intent'),
          ),
        );
      expect(cancelOpMid!.status).toBe('uncertain');
      expect(
        simServer.store.intents.get(p2Row!.providerPaymentId!)
          ?.collectionStatus,
      ).toBe('cancelled');

      await db
        .update(paymentGatewayOperations)
        .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(eq(paymentGatewayOperations.id, cancelOpMid!.id));
      await reconService.runSweep();
      const [cancelOpDone] = await db
        .select()
        .from(paymentGatewayOperations)
        .where(eq(paymentGatewayOperations.id, cancelOpMid!.id));
      expect(cancelOpDone!.status).toBe('succeeded');

      // 4. Transport drop AFTER create_compensating_refund -> retry converges refund without double refund.
      const s3 = await seedPendingCheckout(mod, db, 150);
      const init3 = await paymentsService.initiatePayment(
        s3.customerId,
        s3.checkout.id,
      );
      const [p3Row] = await db
        .select()
        .from(payments)
        .where(eq(payments.id, init3.body.payment.id));
      // Expire checkout, then capture payment externally to force compensating refund.
      await new Promise((r) => setTimeout(r, 250));
      await mod.get(CheckoutExpirationService).runSweep();
      simServer.store.simulateCapture(p3Row!.providerPaymentId!);

      let droppedRefundAfter = false;
      simServer.setAfterHook((path, _body, req, res) => {
        if (path === '/v1/refunds' && !droppedRefundAfter) {
          droppedRefundAfter = true;
          req.socket.destroy();
          res.destroy();
        }
      });
      await paymentsService.recordAndProcessProviderEvent(
        simServer.store.createNormalizedEvent(
          p3Row!.providerPaymentId!,
          'payment_intent.succeeded',
        ),
      );
      await db
        .update(paymentGatewayOperations)
        .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(eq(paymentGatewayOperations.paymentId, p3Row!.id));
      await reconService.runSweep();
      simServer.setAfterHook(null);

      // Refund exists on simulator, DB op is uncertain.
      expect(simServer.store.refunds.size).toBe(1);
      const [refundOpMid] = await db
        .select()
        .from(paymentGatewayOperations)
        .where(
          and(
            eq(paymentGatewayOperations.paymentId, p3Row!.id),
            eq(
              paymentGatewayOperations.operationType,
              'create_compensating_refund',
            ),
          ),
        );
      expect(refundOpMid!.status).toBe('uncertain');

      await db
        .update(paymentGatewayOperations)
        .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(eq(paymentGatewayOperations.id, refundOpMid!.id));
      await reconService.runSweep();

      expect(simServer.store.refunds.size).toBe(1);
      const [refundRow] = await db
        .select()
        .from(paymentRefunds)
        .where(eq(paymentRefunds.paymentId, p3Row!.id));
      expect(refundRow?.status).toBe('succeeded');
      expect(refundRow?.providerRefundId).toBeTruthy();

      // 5. Expired replay window escalates to review_required without issuing another gateway call.
      const s4 = await seedPendingCheckout(mod, db);
      const oldPaymentId = randomUUID();
      const oldOpId = randomUUID();
      const expiredFirstAttempt = new Date(Date.now() - 25 * 3_600_000);
      await db.transaction(async (tx) => {
        await tx.insert(payments).values({
          id: oldPaymentId,
          checkoutId: s4.checkout.id,
          customerUserId: s4.customerId,
          provider: 'simulated',
          providerScope: 'sim_resilience',
          providerPaymentId: null,
          expectedAmountMinor: s4.checkout.totalAmountMinor,
          currency: 'USD',
          collectionStatus: 'provisioning',
          applicationStatus: 'pending',
          createdAt: expiredFirstAttempt,
          updatedAt: expiredFirstAttempt,
        });
        await tx.insert(paymentGatewayOperations).values({
          id: oldOpId,
          paymentId: oldPaymentId,
          operationType: 'create_intent',
          idempotencyKey: `orderflow:create_intent:${oldPaymentId}`,
          requestFingerprint: `fp-${randomUUID()}`,
          status: 'uncertain',
          attemptCount: 1,
          firstAttemptAt: expiredFirstAttempt,
          nextAttemptAt: new Date(Date.now() - 60_000),
        });
      });
      const beforeExpiredCalls = simServer.store.createIntentCalls;
      await reconService.runSweep();
      expect(simServer.store.createIntentCalls).toBe(beforeExpiredCalls);
      const [oldPayAfter] = await db
        .select()
        .from(payments)
        .where(eq(payments.id, oldPaymentId));
      expect(oldPayAfter?.reviewRequired).toBe(true);
      expect(oldPayAfter?.reviewReasonCode).toBe(
        'create_intent_replay_window_expired',
      );
    } finally {
      await appCtx.cleanup();
    }
  }, 60_000);

  it('resolves capture-vs-expiration barrier races safely, prevents duplicate application across concurrent workers, and tolerates out-of-order/duplicate events', async () => {
    const appCtx = await bootApp();
    const workerA = await bootWorker();
    const workerB = await bootWorker();
    try {
      const { mod, db } = appCtx;
      await truncateDomainTables(db);
      const paymentsService = mod.get(PaymentsService);
      const reconService = mod.get(PaymentReconciliationService);

      // 1. Barrier between cancel_intent start and execution while checkout expires & provider captures.
      const raceSeed = await seedPendingCheckout(mod, db, 250);
      const initRace = await paymentsService.initiatePayment(
        raceSeed.customerId,
        raceSeed.checkout.id,
      );
      const [racePay] = await db
        .select()
        .from(payments)
        .where(eq(payments.id, initRace.body.payment.id));
      const raceProviderId = racePay!.providerPaymentId!;

      await new Promise((r) => setTimeout(r, 320));
      await mod.get(CheckoutExpirationService).runSweep();
      const repo = mod.get(PaymentsRepository);
      await db.transaction(async (tx) => {
        const locked = await repo.lockPaymentById(tx, racePay!.id);
        const dbNow = await repo.readDatabaseTime(tx);
        await paymentsService.ensureCancelIntentOpInTx(tx, locked!, dbNow);
      });
      await db
        .update(paymentGatewayOperations)
        .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(
          and(
            eq(paymentGatewayOperations.paymentId, racePay!.id),
            eq(paymentGatewayOperations.operationType, 'cancel_intent'),
          ),
        );

      let cancelAtBarrier!: () => void;
      const barrierEntered = new Promise<void>((r) => {
        cancelAtBarrier = r;
      });
      let releaseCancel!: () => void;
      const barrierHold = new Promise<void>((r) => {
        releaseCancel = r;
      });
      simServer.setRequestHook(async (path) => {
        if (path === '/v1/payment-intents/cancel') {
          cancelAtBarrier();
          await barrierHold;
        }
      });

      const cancelSweepPromise = reconService.runSweep();
      await barrierEntered;
      // While worker is blocked before provider cancel_intent, provider captures the intent!
      simServer.store.simulateCapture(raceProviderId);
      releaseCancel();
      await cancelSweepPromise;
      simServer.setRequestHook(null);

      // Cancel fails cleanly (INTENT_ALREADY_CAPTURED -> non-retryable / reconcile), capture triggers compensating refund.
      await paymentsService.recordAndProcessProviderEvent(
        simServer.store.createNormalizedEvent(
          raceProviderId,
          'payment_intent.succeeded',
        ),
      );
      await db
        .update(paymentGatewayOperations)
        .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(eq(paymentGatewayOperations.paymentId, racePay!.id));
      await reconService.runSweep();

      const [racePayAfter] = await db
        .select()
        .from(payments)
        .where(eq(payments.id, racePay!.id));
      const [raceRefund] = await db
        .select()
        .from(paymentRefunds)
        .where(eq(paymentRefunds.paymentId, racePay!.id));
      expect(racePayAfter!.collectionStatus).toBe('captured');
      expect(racePayAfter!.applicationStatus).toBe('rejected');
      expect(raceRefund?.status).toBe('succeeded');

      // 2. Concurrent multi-worker capture processing + duplicate / out-of-order events.
      const concSeed = await seedPendingCheckout(mod, db);
      const initConc = await paymentsService.initiatePayment(
        concSeed.customerId,
        concSeed.checkout.id,
      );
      const [concPay] = await db
        .select()
        .from(payments)
        .where(eq(payments.id, initConc.body.payment.id));
      const concProviderId = concPay!.providerPaymentId!;
      simServer.store.simulateCapture(concProviderId);

      // Two workers concurrently process capture (one via provider event, one via reconcile_payment).
      const captureEvt = simServer.store.createNormalizedEvent(
        concProviderId,
        'payment_intent.succeeded',
      );
      const eventRowId = randomUUID();
      await db.insert(paymentProviderEvents).values({
        id: eventRowId,
        provider: captureEvt.provider,
        providerScope: captureEvt.providerScope,
        providerEventId: captureEvt.providerEventId,
        eventType: captureEvt.eventType,
        providerObjectType: captureEvt.providerObjectType,
        providerObjectId: captureEvt.providerObjectId,
        correlationPaymentId: concPay!.id,
        correlationCheckoutId: concSeed.checkout.id,
      });

      await Promise.all([
        workerA.mod
          .get(PaymentsFacade)
          .processPaymentWork('process_provider_event', eventRowId),
        workerB.mod
          .get(PaymentsFacade)
          .processPaymentWork('reconcile_payment', concPay!.id),
      ]);

      // Duplicate provider event is idempotently ignored.
      const dupRes =
        await paymentsService.recordAndProcessProviderEvent(captureEvt);
      expect(dupRes.duplicate).toBe(true);

      // Late/out-of-order payment_intent.payment_failed must NOT downgrade confirmed checkout or applied payment.
      await paymentsService.recordAndProcessProviderEvent(
        simServer.store.createNormalizedEvent(
          concProviderId,
          'payment_intent.payment_failed',
        ),
      );

      const [concPayFinal] = await db
        .select()
        .from(payments)
        .where(eq(payments.id, concPay!.id));
      const [concCheckoutFinal] = await db
        .select()
        .from(checkouts)
        .where(eq(checkouts.id, concSeed.checkout.id));
      const ordersRows = await db
        .select()
        .from(storeOrders)
        .where(eq(storeOrders.checkoutId, concSeed.checkout.id));
      const [invRow] = await db
        .select()
        .from(inventoryItems)
        .where(eq(inventoryItems.productId, concSeed.product.id));
      const evRows = await db
        .select()
        .from(inventoryReservationEvents)
        .where(eq(inventoryReservationEvents.checkoutId, concSeed.checkout.id));

      expect(concPayFinal?.collectionStatus).toBe('captured');
      expect(concPayFinal?.applicationStatus).toBe('applied');
      expect(concCheckoutFinal?.status).toBe('confirmed');
      expect(ordersRows).toHaveLength(1);
      expect(invRow?.onHand).toBe(4);
      expect(invRow?.reserved).toBe(0);
      expect(evRows.filter((e) => e.eventType === 'consumed')).toHaveLength(1);
    } finally {
      simServer.setRequestHook(null);
      await workerA.cleanup();
      await workerB.cleanup();
      await appCtx.cleanup();
    }
  }, 60_000);

  it('trips circuit breaker on transient outages without burning retry budgets during open rejection, isolates exhausted events, and passes 1-to-1 financial audit after recovery', async () => {
    const appCtx = await bootApp({
      PAYMENTS_BREAKER_FAILURE_THRESHOLD: '2',
      PAYMENTS_BREAKER_OPEN_MS: '450',
      PAYMENTS_BREAKER_HALF_OPEN_MAX_PROBES: '1',
      PAYMENTS_MAX_RETRY_ATTEMPTS: '4',
    });
    try {
      const { mod, db } = appCtx;
      await truncateDomainTables(db);
      const paymentsService = mod.get(PaymentsService);
      const reconService = mod.get(PaymentReconciliationService);
      const breaker = mod.get<PaymentCircuitBreaker>(PAYMENT_CIRCUIT_BREAKER);

      // 1. Seed checkouts & payments while simulator is healthy.
      const sTerm = await seedPendingCheckout(mod, db);
      const s1 = await seedPendingCheckout(mod, db);
      const s2 = await seedPendingCheckout(mod, db);
      const s3 = await seedPendingCheckout(mod, db);

      // Verify non-retryable 422 business errors never trip the circuit breaker.
      const iTerm = await paymentsService.initiatePayment(
        sTerm.customerId,
        sTerm.checkout.id,
      );
      simServer.store.nextRetrieveIntentFailures.push('terminal_error');
      await db.execute(
        sql`UPDATE payments SET next_reconcile_at = now() - interval '1 second' WHERE id = ${iTerm.body.payment.id}`,
      );
      await reconService.reconcilePaymentById(iTerm.body.payment.id);
      expect(breaker.getState()).toBe('closed');

      const i1 = await paymentsService.initiatePayment(
        s1.customerId,
        s1.checkout.id,
      );
      const i2 = await paymentsService.initiatePayment(
        s2.customerId,
        s2.checkout.id,
      );
      const [pay1] = await db
        .select()
        .from(payments)
        .where(eq(payments.id, i1.body.payment.id));
      const [pay2] = await db
        .select()
        .from(payments)
        .where(eq(payments.id, i2.body.payment.id));

      // 2. Enable 503 outage -> 2 transient failures open the circuit breaker.
      simServer.setTransportOutage(true);
      await expect(
        paymentsService.initiatePayment(s3.customerId, s3.checkout.id),
      ).rejects.toThrow();
      await db.execute(
        sql`UPDATE payments SET next_reconcile_at = now() - interval '1 second' WHERE id = ${pay1!.id}`,
      );
      await reconService.reconcilePaymentById(pay1!.id);
      expect(breaker.getState()).toBe('open');

      // Capture calls count + pending op/event attemptCount before local circuit rejection.
      const callsWhileOpen =
        simServer.store.createIntentCalls +
        simServer.store.retrieveIntentCalls +
        simServer.store.cancelIntentCalls +
        simServer.store.createRefundCalls;

      const s4 = await seedPendingCheckout(mod, db);
      const op4Id = randomUUID();
      const p4Id = randomUUID();
      await db.transaction(async (tx) => {
        await tx.insert(payments).values({
          id: p4Id,
          checkoutId: s4.checkout.id,
          customerUserId: s4.customerId,
          provider: 'simulated',
          providerScope: 'sim_resilience',
          providerPaymentId: null,
          expectedAmountMinor: s4.checkout.totalAmountMinor,
          currency: 'USD',
          collectionStatus: 'provisioning',
          applicationStatus: 'pending',
        });
        await tx.insert(paymentGatewayOperations).values({
          id: op4Id,
          paymentId: p4Id,
          operationType: 'create_intent',
          idempotencyKey: `orderflow:create_intent:${p4Id}`,
          requestFingerprint: `fp-${randomUUID()}`,
          status: 'pending',
          attemptCount: 0,
          nextAttemptAt: new Date(Date.now() - 1_000),
        });
      });

      const evtId = randomUUID();
      await db.insert(paymentProviderEvents).values({
        id: evtId,
        provider: 'simulated',
        providerScope: 'sim_resilience',
        providerEventId: randomUUID(),
        eventType: 'payment_intent.succeeded',
        providerObjectType: 'payment_intent',
        providerObjectId: pay2!.providerPaymentId!,
        correlationPaymentId: pay2!.id,
        correlationCheckoutId: s2.checkout.id,
      });

      // Local circuit-open rejections must NOT hit simulator or consume retry attempt counts!
      await reconService.executeGatewayOperationById(op4Id);
      await reconService.processProviderEventById(evtId);

      const callsAfterLocalReject =
        simServer.store.createIntentCalls +
        simServer.store.retrieveIntentCalls +
        simServer.store.cancelIntentCalls +
        simServer.store.createRefundCalls;
      expect(callsAfterLocalReject).toBe(callsWhileOpen);

      const [op4Mid] = await db
        .select()
        .from(paymentGatewayOperations)
        .where(eq(paymentGatewayOperations.id, op4Id));
      const [evtMid] = await db
        .select()
        .from(paymentProviderEvents)
        .where(eq(paymentProviderEvents.id, evtId));
      expect(op4Mid?.attemptCount).toBe(0);
      expect(evtMid?.attemptCount).toBe(0);

      // 3. Failed half-open probe re-opens breaker; recovery clears and drains everything.
      await new Promise((r) => setTimeout(r, 500));
      expect(breaker.getState()).toBe('half_open');
      await db.execute(
        sql`UPDATE payments SET next_reconcile_at = now() - interval '1 second' WHERE id = ${pay1!.id}`,
      );
      await reconService.reconcilePaymentById(pay1!.id);
      expect(breaker.getState()).toBe('open');

      await new Promise((r) => setTimeout(r, 500));
      simServer.setTransportOutage(false);
      simServer.store.simulateCapture(pay2!.providerPaymentId!);

      await db.execute(
        sql`UPDATE payment_gateway_operations SET next_attempt_at = now() - interval '1 second' WHERE status IN ('pending', 'uncertain')`,
      );
      await db.execute(
        sql`UPDATE payment_provider_events SET next_attempt_at = now() - interval '1 second' WHERE processing_status IN ('received', 'failed')`,
      );
      await reconService.runSweep();
      expect(breaker.getState()).toBe('closed');

      const [op4Done] = await db
        .select()
        .from(paymentGatewayOperations)
        .where(eq(paymentGatewayOperations.id, op4Id));
      const [evtDone] = await db
        .select()
        .from(paymentProviderEvents)
        .where(eq(paymentProviderEvents.id, evtId));
      expect(op4Done?.status).toBe('succeeded');
      expect(evtDone?.processingStatus).toBe('processed');

      // 4. Exhausted non-financial event is isolated cleanly while 1-to-1 PostgreSQL-to-simulator parity holds.
      const exhaustedEvtId = randomUUID();
      await db.insert(paymentProviderEvents).values({
        id: exhaustedEvtId,
        provider: 'simulated',
        providerScope: 'sim_resilience',
        providerEventId: randomUUID(),
        eventType: 'payment_intent.processing',
        providerObjectType: 'payment_intent',
        providerObjectId: 'pi_sim_nonexistent_exhaust_test',
        attemptCount: 4,
      });
      await reconService.processProviderEventById(exhaustedEvtId);
      const [exhaustedRow] = await db
        .select()
        .from(paymentProviderEvents)
        .where(eq(paymentProviderEvents.id, exhaustedEvtId));
      expect(exhaustedRow?.processingStatus).toBe('review_required');
      expect(exhaustedRow?.nextAttemptAt).toBeNull();

      // 5. Full 1-to-1 PostgreSQL-to-simulator financial audit.
      const dbPayRows = await db
        .select()
        .from(payments)
        .where(eq(payments.providerScope, 'sim_resilience'));
      const simIntents = Array.from(simServer.store.intents.values());
      expect(simIntents.length).toBe(dbPayRows.length);
      for (const simIntent of simIntents) {
        const match = dbPayRows.find(
          (p) => p.providerPaymentId === simIntent.providerPaymentId,
        );
        expect(match).toBeTruthy();
        expect(match!.expectedAmountMinor).toBe(simIntent.amountMinor);
        expect(match!.currency.toLowerCase()).toBe(
          simIntent.currency.toLowerCase(),
        );
      }
      const dbRefundRows = await db.select().from(paymentRefunds);
      expect(simServer.store.refunds.size).toBe(dbRefundRows.length);
    } finally {
      await appCtx.cleanup();
    }
  }, 60_000);
});
