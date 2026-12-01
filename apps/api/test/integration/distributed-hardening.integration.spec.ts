import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import { QueueProducerService } from '../../src/infrastructure/queue/queue-producer.service.js';
import { QueueWorkerFactory } from '../../src/infrastructure/queue/queue-worker.factory.js';
import { PAYMENT_PROCESSING_QUEUE } from '../../src/infrastructure/queue/queue.constants.js';
import { buildDeterministicJobId } from '../../src/infrastructure/queue/queue.contracts.js';
import { CartService } from '../../src/modules/cart/cart.service.js';
import { CheckoutService } from '../../src/modules/checkout/checkout.service.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import {
  inboxMessages,
  outboxDeadLetterAudits,
  outboxDeliveries,
  outboxEvents,
} from '../../src/modules/messaging/messaging.tables.js';
import { checkouts } from '../../src/modules/orders/orders.tables.js';
import {
  PAYMENT_CIRCUIT_BREAKER,
  type PaymentCircuitBreaker,
} from '../../src/modules/payments/gateways/payment-circuit-breaker.js';
import {
  PAYMENT_GATEWAY,
  PaymentGatewayError,
  type PaymentGateway,
} from '../../src/modules/payments/gateways/payment-gateway.contract.js';
import {
  OperationLeaseLostError,
  PaymentOperationsService,
} from '../../src/modules/payments/payment-operations.service.js';
import { PaymentReconciliationService } from '../../src/modules/payments/payment-reconciliation.service.js';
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

const execFileAsync = promisify(execFile);

describe('Distributed processing final hardening (PostgreSQL + Redis integration)', () => {
  const originalEnv = { ...process.env };
  const modules: TestingModule[] = [];
  const servers: SimulatedGatewayHttpServer[] = [];

  async function cleanDatabase(db: Database) {
    await db.execute(
      sql`TRUNCATE inbox_messages, outbox_dead_letter_audits, outbox_deliveries, outbox_events, payment_provider_events, payment_gateway_operations, payment_refunds, payments, inventory_reservation_events, inventory_reservations, order_items, store_orders, checkouts, cart_items, carts CASCADE`,
    );
  }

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

  async function seedCheckoutForPayment(
    mod: TestingModule,
    db: Database,
    stock = 10,
  ) {
    const ownerId = randomUUID();
    const customerId = randomUUID();
    await db.insert(user).values([
      {
        id: ownerId,
        name: 'owner',
        email: `owner-${ownerId}@hardening.test`,
        emailVerified: true,
      },
      {
        id: customerId,
        name: 'buyer',
        email: `buyer-${customerId}@hardening.test`,
        emailVerified: true,
      },
    ]);
    const store = await seedStore(db, ownerId, 'active');
    const product = await seedProduct(db, store, 2_500);
    await mod
      .get(InventoryService)
      .adjust(store.organizationId, product.id, ownerId, {
        type: 'increase',
        quantity: stock,
        operationId: randomUUID(),
      });
    await mod.get(CartService).put(customerId, product.id, 1);
    const quote = await mod.get(CheckoutService).quote(customerId);
    const checkout = await mod
      .get(CheckoutService)
      .create(customerId, randomUUID(), quote.quoteToken!);
    return { customerId, checkoutId: checkout.id };
  }

  async function bootDistributedPair(overrides: Record<string, string> = {}) {
    const gatewayServer = new SimulatedGatewayHttpServer('sim_hardening');
    await gatewayServer.start();
    servers.push(gatewayServer);

    const prefix = `orderflow_hard_${randomUUID().slice(0, 8)}`;
    Object.assign(process.env, {
      NODE_ENV: 'test',
      QUEUE_PREFIX: prefix,
      PAYMENTS_PROVIDER: 'simulated',
      PAYMENTS_SIMULATED_SCOPE: 'sim_hardening',
      PAYMENTS_SIMULATED_URL: gatewayServer.url,
      PAYMENTS_RECONCILIATION_ENABLED: 'true',
      PAYMENTS_RECONCILIATION_INTERVAL_MS: '60000',
      PAYMENTS_RECONCILIATION_BATCH_SIZE: '25',
      PAYMENTS_BREAKER_FAILURE_THRESHOLD: '2',
      PAYMENTS_BREAKER_OPEN_MS: '500',
      PAYMENTS_BREAKER_HALF_OPEN_MAX_PROBES: '1',
      WORKER_CONSUMERS_ENABLED: 'false',
      ...overrides,
    });

    const apiMod = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    await apiMod.init();
    modules.push(apiMod);

    const workerMod = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await workerMod.init();
    modules.push(workerMod);

    const db = apiMod.get<Database>(getDrizzleToken());
    await cleanDatabase(db);
    await flushRedisPrefix(process.env.REDIS_URL!, prefix);

    return { apiMod, workerMod, db, gatewayServer, prefix };
  }

  afterEach(async () => {
    while (modules.length > 0) {
      const mod = modules.pop()!;
      await mod.close().catch(() => undefined);
    }
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await srv.close().catch(() => undefined);
    }
    process.env = { ...originalEnv };
  });

  it('1 & 2. coalesces repeated scheduler passes and concurrent schedulers for the same record', async () => {
    const { apiMod, workerMod, db, gatewayServer } =
      await bootDistributedPair();
    const { customerId, checkoutId } = await seedCheckoutForPayment(apiMod, db);

    const initRes = await apiMod
      .get(PaymentsService)
      .initiatePayment(customerId, checkoutId, 'req-coalesce');
    const paymentId = initRes.body.payment.id;
    await db
      .update(payments)
      .set({ nextReconcileAt: new Date(Date.now() - 1_000) })
      .where(eq(payments.id, paymentId));

    const reconcilerA = workerMod.get(PaymentReconciliationService);
    const reconcilerB = apiMod.get(PaymentReconciliationService);
    const producer = workerMod.get(QueueProducerService);
    const queue = producer.getQueue(PAYMENT_PROCESSING_QUEUE);

    // Repeated scheduler passes across >100ms buckets while job remains queued.
    const first = await reconcilerA.scheduleDuePaymentWork(25);
    await new Promise((r) => setTimeout(r, 120));
    const second = await reconcilerA.scheduleDuePaymentWork(25);
    const [concurrentA, concurrentB] = await Promise.all([
      reconcilerA.scheduleDuePaymentWork(25),
      reconcilerB.scheduleDuePaymentWork(25),
    ]);

    expect(first).toBeGreaterThanOrEqual(1);
    expect(second).toBe(0);
    expect(concurrentA).toBe(0);
    expect(concurrentB).toBe(0);

    const waiting = await queue.getWaiting();
    const forPayment = waiting.filter((j) => j.data.recordId === paymentId);
    expect(forPayment).toHaveLength(1);
    expect(forPayment[0]!.id).toBe(
      buildDeterministicJobId('reconcile_payment', paymentId),
    );
    expect(gatewayServer.store.createIntentCalls).toBe(1);
  });

  it('3. skips stale jobs arriving before their authoritative due timestamp', async () => {
    const { apiMod, workerMod, db, gatewayServer } =
      await bootDistributedPair();
    const { customerId, checkoutId } = await seedCheckoutForPayment(apiMod, db);

    const initRes = await apiMod
      .get(PaymentsService)
      .initiatePayment(customerId, checkoutId, 'req-stale-due');
    const paymentId = initRes.body.payment.id;
    const callsBefore = gatewayServer.store.retrieveIntentCalls;

    await db
      .update(payments)
      .set({ nextReconcileAt: new Date(Date.now() + 60_000) })
      .where(eq(payments.id, paymentId));

    const ran = await workerMod
      .get(PaymentReconciliationService)
      .reconcilePaymentById(paymentId);
    expect(ran).toBe(false);
    expect(gatewayServer.store.retrieveIntentCalls).toBe(callsBefore);
  });

  it('4. prevents starvation when captured+applied/rejected or failing records exceed batch size', async () => {
    const { apiMod, workerMod, db, gatewayServer } = await bootDistributedPair({
      PAYMENTS_RECONCILIATION_BATCH_SIZE: '2',
    });

    // Seed 3 captured+applied payments (permanently ineligible for intent reconcile)
    // and 3 awaiting_payment payments that should be reconciled fairly.
    const capturedIds: string[] = [];
    const activeIds: string[] = [];

    for (let i = 0; i < 3; i++) {
      const { customerId, checkoutId } = await seedCheckoutForPayment(
        apiMod,
        db,
      );
      const res = await apiMod
        .get(PaymentsService)
        .initiatePayment(customerId, checkoutId, `req-cap-${i}`);
      const paymentId = res.body.payment.id;
      const [row] = await db
        .select()
        .from(payments)
        .where(eq(payments.id, paymentId));
      // Simulate captured & applied AND stale nextReconcileAt in the past.
      await db
        .update(payments)
        .set({
          collectionStatus: 'captured',
          applicationStatus: 'applied',
          capturedAmountMinor: row!.expectedAmountMinor,
          capturedAt: new Date(),
          appliedAt: new Date(),
          nextReconcileAt: new Date(Date.now() - 10_000),
          updatedAt: new Date(Date.now() - 60_000),
        })
        .where(eq(payments.id, paymentId));
      capturedIds.push(paymentId);
    }

    for (let i = 0; i < 3; i++) {
      const { customerId, checkoutId } = await seedCheckoutForPayment(
        apiMod,
        db,
      );
      const res = await apiMod
        .get(PaymentsService)
        .initiatePayment(customerId, checkoutId, `req-act-${i}`);
      await db
        .update(payments)
        .set({
          nextReconcileAt: new Date(Date.now() - 1_000),
          updatedAt: new Date(Date.now() - (3 - i) * 1_000),
        })
        .where(eq(payments.id, res.body.payment.id));
      activeIds.push(res.body.payment.id);
    }

    const repo = workerMod.get(PaymentsRepository);
    const dueBatch1 = await repo.listDuePaymentIdsForReconcile(
      repo.executor,
      2,
    );
    expect(dueBatch1).toHaveLength(2);
    for (const id of dueBatch1) {
      expect(capturedIds).not.toContain(id);
      expect(activeIds).toContain(id);
    }

    // Now fail the oldest active payment so it gets backoff, and verify the 3rd active payment is picked up!
    gatewayServer.store.nextRetrieveIntentFailures.push('unavailable');
    await workerMod
      .get(PaymentReconciliationService)
      .reconcilePaymentById(dueBatch1[0]!);

    const dueBatch2 = await repo.listDuePaymentIdsForReconcile(
      repo.executor,
      2,
    );
    expect(dueBatch2).not.toContain(dueBatch1[0]!);
    expect(dueBatch2).toContain(activeIds[2]!);
  });

  it('5. circuit opening between claim preparation and provider admission does not consume attemptCount or firstAttemptAt', async () => {
    const { apiMod, workerMod, db, gatewayServer } =
      await bootDistributedPair();
    const { customerId, checkoutId } = await seedCheckoutForPayment(apiMod, db);

    // Ensure create_intent is pending with attemptCount=0 by making gateway unavailable once?
    // Better: insert checkout, start with a fresh payment + pending create_intent op, then test claimInTx -> barrier -> circuit opens!
    const initRes = await apiMod
      .get(PaymentsService)
      .initiatePayment(customerId, checkoutId, 'req-barrier');
    const paymentId = initRes.body.payment.id;

    // Create a fresh pending operation row for cancel_intent (after expiring checkout) to test claimInTx -> barrier -> circuit opens.
    await db
      .update(checkouts)
      .set({
        status: 'cancelled',
        cancelledAt: new Date(),
      })
      .where(eq(checkouts.id, checkoutId));

    const ops = workerMod.get(PaymentOperationsService);
    const repo = workerMod.get(PaymentsRepository);
    const breaker = workerMod.get<PaymentCircuitBreaker>(
      PAYMENT_CIRCUIT_BREAKER,
    );

    // Prepare cancel_intent operation without executing yet.
    const cancelOpId = randomUUID();
    await db.insert(paymentGatewayOperations).values({
      id: cancelOpId,
      paymentId,
      operationType: 'cancel_intent',
      refundId: null,
      idempotencyKey: `orderflow:cancel_intent:${paymentId}`,
      requestFingerprint: 'fp-cancel',
      status: 'pending',
      attemptCount: 0,
      firstAttemptAt: null,
      nextAttemptAt: new Date(),
      fenceToken: 0,
    });

    // Phase 1: Claim lease in TX while circuit is CLOSED.
    const claimed = await repo.transactionWithRetry(async (tx) => {
      const op = await repo.lockOperationById(tx, cancelOpId);
      return ops.claimInTx(tx, op!, 'worker-barrier');
    });
    expect(claimed).not.toBeNull();
    expect(claimed!.attemptCount).toBe(0);
    expect(claimed!.firstAttemptAt).toBeNull();

    // Deterministic barrier: while worker holds claimed lease, another call trips the circuit breaker OPEN.
    gatewayServer.store.nextRetrieveIntentFailures.push(
      'unavailable',
      'unavailable',
    );
    await expect(
      ops.runReadWithTimeout((gw) =>
        gw.retrievePaymentIntent({
          provider: 'simulated',
          providerScope: 'sim_hardening',
          providerPaymentId: initRes.body.payment.id,
        }),
      ),
    ).rejects.toThrow();
    await expect(
      ops.runReadWithTimeout((gw) =>
        gw.retrievePaymentIntent({
          provider: 'simulated',
          providerScope: 'sim_hardening',
          providerPaymentId: initRes.body.payment.id,
        }),
      ),
    ).rejects.toThrow();
    expect(breaker.getState()).toBe('open');

    // Phase 2: Worker proceeds to provider admission — circuit rejects locally!
    const callsBefore = gatewayServer.store.cancelIntentCalls;
    let caught: unknown;
    try {
      await ops.executeOperationWithAdmission(
        claimed!.id,
        claimed!.fenceToken,
        (gw) =>
          gw.cancelPaymentIntent({
            provider: 'simulated',
            providerScope: 'sim_hardening',
            paymentId,
            checkoutId,
            providerPaymentId: 'pi_unused',
            idempotencyKey: claimed!.idempotencyKey,
          }),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PaymentGatewayError);
    expect((caught as PaymentGatewayError).code).toBe('PROVIDER_CIRCUIT_OPEN');

    await ops.recordOperationFailure(
      checkoutId,
      paymentId,
      claimed!.id,
      claimed!.fenceToken,
      caught,
    );

    const [opAfterCircuit] = await db
      .select()
      .from(paymentGatewayOperations)
      .where(eq(paymentGatewayOperations.id, cancelOpId));
    expect(opAfterCircuit!.attemptCount).toBe(0);
    expect(opAfterCircuit!.firstAttemptAt).toBeNull();
    expect(opAfterCircuit!.status).toBe('pending');
    expect(opAfterCircuit!.lastErrorCode).toBe('PROVIDER_CIRCUIT_OPEN');
    expect(gatewayServer.store.cancelIntentCalls).toBe(callsBefore);
  });

  it('6 & 7. defers webhooks and expected compensation refund verification during open circuit/outage without exhausting retries or misclassifying', async () => {
    const { apiMod, workerMod, db, gatewayServer } = await bootDistributedPair({
      PAYMENTS_MAX_RETRY_ATTEMPTS: '2',
    });
    const { customerId, checkoutId } = await seedCheckoutForPayment(apiMod, db);

    const initRes = await apiMod
      .get(PaymentsService)
      .initiatePayment(customerId, checkoutId, 'req-webhook-outage');
    const paymentId = initRes.body.payment.id;
    const [paymentRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId));
    const providerPaymentId = paymentRow!.providerPaymentId!;

    // Capture & reject payment, creating a local compensating refund with providerRefundId.
    gatewayServer.store.simulateCapture(providerPaymentId);
    await db
      .update(payments)
      .set({
        collectionStatus: 'captured',
        capturedAmountMinor: paymentRow!.expectedAmountMinor,
        capturedAt: new Date(),
        applicationStatus: 'rejected',
        rejectionReasonCode: 'checkout_cancelled',
      })
      .where(eq(payments.id, paymentId));

    const refundId = randomUUID();
    const providerRefundId = `re_sim_${randomUUID().slice(0, 8)}`;
    await db.insert(paymentRefunds).values({
      id: refundId,
      paymentId,
      provider: 'simulated',
      providerScope: 'sim_hardening',
      providerRefundId,
      amountMinor: paymentRow!.expectedAmountMinor,
      currency: 'USD',
      compensationReason: 'checkout_cancelled',
      status: 'processing',
    });

    // Open the circuit breaker.
    const breaker = workerMod.get<PaymentCircuitBreaker>(
      PAYMENT_CIRCUIT_BREAKER,
    );
    const ops = workerMod.get(PaymentOperationsService);
    gatewayServer.store.nextRetrieveIntentFailures.push(
      'unavailable',
      'unavailable',
    );
    await expect(
      ops.runReadWithTimeout((gw) =>
        gw.retrievePaymentIntent({
          provider: 'simulated',
          providerScope: 'sim_hardening',
          providerPaymentId,
        }),
      ),
    ).rejects.toThrow();
    await expect(
      ops.runReadWithTimeout((gw) =>
        gw.retrievePaymentIntent({
          provider: 'simulated',
          providerScope: 'sim_hardening',
          providerPaymentId,
        }),
      ),
    ).rejects.toThrow();
    expect(breaker.getState()).toBe('open');

    // 6. Webhook event for payment_intent deferred 5 times while circuit open -> attemptCount stays 0, NOT review_required.
    const piEventId = randomUUID();
    await db.insert(paymentProviderEvents).values({
      id: piEventId,
      provider: 'simulated',
      providerScope: 'sim_hardening',
      providerEventId: `evt_pi_${randomUUID().slice(0, 8)}`,
      eventType: 'payment_intent.succeeded',
      providerObjectType: 'payment_intent',
      providerObjectId: providerPaymentId,
      processingStatus: 'received',
    });

    const paymentsSvc = workerMod.get(PaymentsService);
    for (let i = 0; i < 4; i++) {
      await db
        .update(paymentProviderEvents)
        .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(eq(paymentProviderEvents.id, piEventId));
      await paymentsSvc.processRecordedEvent(piEventId);
    }

    const [piEventAfter] = await db
      .select()
      .from(paymentProviderEvents)
      .where(eq(paymentProviderEvents.id, piEventId));
    expect(piEventAfter!.processingStatus).toBe('failed');
    expect(piEventAfter!.attemptCount).toBe(0);
    expect(piEventAfter!.lastErrorCode).toBe('PROVIDER_CIRCUIT_OPEN');

    // 7. charge.refunded with chargeIdForRefundLookup during outage must NOT misclassify as unexpected_external_refund.
    const chargeEventId = randomUUID();
    await db.insert(paymentProviderEvents).values({
      id: chargeEventId,
      provider: 'simulated',
      providerScope: 'sim_hardening',
      providerEventId: `evt_chg_${randomUUID().slice(0, 8)}`,
      eventType: 'charge.refunded',
      providerObjectType: 'payment_intent',
      providerObjectId: providerPaymentId,
      chargeIdForRefundLookup: 'ch_sim_1',
      chargeRefundAmountMinor: paymentRow!.expectedAmountMinor,
      chargeRefundCurrency: 'USD',
      processingStatus: 'received',
    });

    await paymentsSvc.processRecordedEvent(chargeEventId);
    const [chgWhileOpen] = await db
      .select()
      .from(paymentProviderEvents)
      .where(eq(paymentProviderEvents.id, chargeEventId));
    expect(chgWhileOpen!.processingStatus).toBe('failed');
    expect(chgWhileOpen!.attemptCount).toBe(0);
    expect(chgWhileOpen!.lastErrorCode).toBe('PROVIDER_CIRCUIT_OPEN');

    // Now close circuit, but fail retrieveRefund until maxRetryAttempts=2 is reached.
    breaker.reset();
    gatewayServer.store.nextRetrieveRefundFailures.push(
      'unavailable',
      'unavailable',
    );
    for (let i = 0; i < 2; i++) {
      await db
        .update(paymentProviderEvents)
        .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(eq(paymentProviderEvents.id, chargeEventId));
      await paymentsSvc.processRecordedEvent(chargeEventId);
    }

    const [chgExhausted] = await db
      .select()
      .from(paymentProviderEvents)
      .where(eq(paymentProviderEvents.id, chargeEventId));
    const [paymentAfterOutage] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId));
    expect(chgExhausted!.processingStatus).toBe('review_required');
    expect(chgExhausted!.lastErrorCode).not.toBe('unexpected_external_refund');
    expect(paymentAfterOutage!.reviewReasonCode).not.toBe(
      'unexpected_external_refund',
    );
  });

  it('8. applies late successful observations after lease expiry safely without clobbering newer claims', async () => {
    const { apiMod, workerMod, db, gatewayServer } =
      await bootDistributedPair();
    const { customerId, checkoutId } = await seedCheckoutForPayment(apiMod, db);

    const initRes = await apiMod
      .get(PaymentsService)
      .initiatePayment(customerId, checkoutId, 'req-late-obs');
    const paymentId = initRes.body.payment.id;
    const [paymentRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId));
    const providerPaymentId = paymentRow!.providerPaymentId!;

    gatewayServer.store.simulateCapture(providerPaymentId);

    // Worker A acquires reconcile lease, reads version, then lease expires with NO other worker claiming.
    const repo = workerMod.get(PaymentsRepository);
    const version = await repo.transactionWithRetry(async (tx) => {
      await repo.updatePayment(tx, paymentId, {
        reconcileClaimOwner: 'worker-A',
        reconcileClaimUntil: new Date(Date.now() - 1_000),
        reconcileFenceToken: 1,
      });
      return repo.readPaymentVersion(tx, paymentId);
    });

    const obs = await workerMod
      .get<PaymentGateway>(PAYMENT_GATEWAY)
      .retrievePaymentIntent({
        provider: 'simulated',
        providerScope: 'sim_hardening',
        providerPaymentId,
      });

    // Late observation applies because version still matches.
    const applied = await workerMod
      .get(PaymentsService)
      .applyVerifiedPaymentObservation(obs, {
        expectedPaymentId: paymentId,
        expectedPaymentVersion: version,
      });
    expect(applied.matched).toBe(true);

    const [after] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId));
    expect(after!.collectionStatus).toBe('captured');
  });

  it('9. recovers missing Redis jobs and retained terminal jobs from PostgreSQL', async () => {
    const { apiMod, workerMod, db, prefix } = await bootDistributedPair();
    const { customerId, checkoutId } = await seedCheckoutForPayment(apiMod, db);

    const initRes = await apiMod
      .get(PaymentsService)
      .initiatePayment(customerId, checkoutId, 'req-redis-loss');
    const paymentId = initRes.body.payment.id;
    await db
      .update(payments)
      .set({ nextReconcileAt: new Date(Date.now() - 1_000) })
      .where(eq(payments.id, paymentId));

    const reconciler = workerMod.get(PaymentReconciliationService);
    const producer = workerMod.get(QueueProducerService);
    const queue = producer.getQueue(PAYMENT_PROCESSING_QUEUE);
    const jobId = buildDeterministicJobId('reconcile_payment', paymentId);

    expect(await reconciler.scheduleDuePaymentWork(25)).toBeGreaterThanOrEqual(
      1,
    );
    expect(await queue.getJob(jobId)).toBeDefined();

    // Simulate Redis data loss (flush queue keys).
    await flushRedisPrefix(process.env.REDIS_URL!, prefix);
    expect(await queue.getJob(jobId)).toBeUndefined();

    // Scheduler recovers the missing Redis job from PostgreSQL.
    expect(await reconciler.scheduleDuePaymentWork(25)).toBeGreaterThanOrEqual(
      1,
    );
    const recoveredJob = await queue.getJob(jobId);
    expect(recoveredJob).toBeDefined();

    // Simulate retained terminal (completed) job in Redis while payment is still due in PostgreSQL.
    const workerFactory = workerMod.get(QueueWorkerFactory);
    let resolveCompleted!: () => void;
    const completedDone = new Promise<void>((resolve) => {
      resolveCompleted = resolve;
    });
    const tempWorker = workerFactory.createWorker(
      PAYMENT_PROCESSING_QUEUE,
      async () => {
        resolveCompleted();
      },
    );
    await tempWorker.waitUntilReady();
    await completedDone;
    await tempWorker.close();

    const retainedJob = await queue.getJob(jobId);
    expect(retainedJob).toBeDefined();
    expect(await retainedJob!.getState()).toBe('completed');

    // enqueueCoalesced / scheduleDuePaymentWork recovers retained terminal job and re-enqueues!
    const res = await producer.enqueueCoalesced(
      PAYMENT_PROCESSING_QUEUE,
      'reconcile_payment',
      {
        schemaVersion: 1,
        workKind: 'reconcile_payment',
        recordId: paymentId,
        generation: 2,
      },
      { jobId },
    );
    expect(res.enqueued).toBe(true);
    const finalJob = await queue.getJob(jobId);
    expect(finalJob).toBeDefined();
    expect(await finalJob!.getState()).toBe('waiting');
  });

  it('10, 11, 12. enforces inbox identity FK, DLQ audit immutability, and runs operator CLI without Redis', async () => {
    const { apiMod, db } = await bootDistributedPair();
    const { checkoutId } = await seedCheckoutForPayment(apiMod, db);

    const eventId = randomUUID();
    const deliveryId = randomUUID();
    await db.insert(outboxEvents).values({
      id: eventId,
      eventType: 'checkout.cancelled.v1',
      aggregateType: 'checkout',
      aggregateId: checkoutId,
      payload: { checkoutId },
    });
    await db.insert(outboxDeliveries).values({
      id: deliveryId,
      eventId,
      consumer: 'payments.checkout_lifecycle',
      queueName: 'commerce-events',
      state: 'dead_lettered',
      deadLetteredAt: new Date(),
      lastErrorCode: 'TEST_DLQ',
      processAttempts: 5,
    });

    // 10. Inbox identity constraint rejects mismatched event_id or consumer.
    await expect(
      db.insert(inboxMessages).values({
        consumer: 'checkout.expiration',
        eventId,
        deliveryId,
      }),
    ).rejects.toThrow();

    // 12. Run messaging.cli.js worker:status, dlq:list, and dlq:replay with an UNREACHABLE Redis URL!
    const cliPath = path.resolve(process.cwd(), 'dist/messaging.cli.js');
    const cliEnv = {
      ...process.env,
      REDIS_URL: 'redis://127.0.0.1:1',
      QUEUE_REDIS_URL: 'redis://127.0.0.1:1',
    };

    const statusOut = await execFileAsync('node', [cliPath, 'worker:status'], {
      env: cliEnv,
    });
    const statusJson = JSON.parse(statusOut.stdout);
    expect(statusJson.outbox.countsByState.dead_lettered).toBe(1);
    expect(statusJson.duePaymentWork).toBeDefined();

    const listOut = await execFileAsync('node', [cliPath, 'dlq:list'], {
      env: cliEnv,
    });
    const listJson = JSON.parse(listOut.stdout);
    expect(listJson.deadLetters).toHaveLength(1);
    expect(listJson.deadLetters[0].deliveryId).toBe(deliveryId);

    const replayOut = await execFileAsync(
      'node',
      [
        cliPath,
        'dlq:replay',
        '--delivery-id',
        deliveryId,
        '--reason',
        'redis outage recovery',
        '--actor',
        'oncall-test',
      ],
      { env: cliEnv },
    );
    const replayJson = JSON.parse(replayOut.stdout);
    expect(replayJson.delivery.state).toBe('pending');
    expect(replayJson.delivery.generation).toBe(2);

    // 11. Dead-letter audit immutability: UPDATE and DELETE are rejected.
    const [auditRow] = await db
      .select()
      .from(outboxDeadLetterAudits)
      .where(eq(outboxDeadLetterAudits.deliveryId, deliveryId));
    expect(auditRow).toBeDefined();

    await expect(
      db
        .update(outboxDeadLetterAudits)
        .set({ reason: 'tampered' })
        .where(eq(outboxDeadLetterAudits.id, auditRow!.id)),
    ).rejects.toThrow();

    await expect(
      db
        .delete(outboxDeadLetterAudits)
        .where(eq(outboxDeadLetterAudits.id, auditRow!.id)),
    ).rejects.toThrow();
  });

  it('13. stale reconciliation failure does not override newer verified capture or review decision even when fence matches', async () => {
    const { apiMod, workerMod, db, gatewayServer } =
      await bootDistributedPair();
    const { customerId, checkoutId } = await seedCheckoutForPayment(apiMod, db);

    const initRes = await apiMod
      .get(PaymentsService)
      .initiatePayment(customerId, checkoutId, 'req-stale-reconcile-fail');
    const paymentId = initRes.body.payment.id;
    const [paymentRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId));
    const providerPaymentId = paymentRow!.providerPaymentId!;

    await db
      .update(payments)
      .set({ nextReconcileAt: new Date(Date.now() - 1_000) })
      .where(eq(payments.id, paymentId));

    const gateway = workerMod.get<PaymentGateway>(PAYMENT_GATEWAY);
    let resolveInFlight!: () => void;
    const inFlight = new Promise<void>((r) => {
      resolveInFlight = r;
    });
    let releaseFailure!: () => void;
    const waitFailure = new Promise<void>((r) => {
      releaseFailure = r;
    });

    const spy = vi
      .spyOn(gateway, 'retrievePaymentIntent')
      .mockImplementationOnce(async () => {
        resolveInFlight();
        await waitFailure;
        throw new PaymentGatewayError(
          'PROVIDER_IDENTITY_MISMATCH',
          false,
          false,
        );
      });

    const reconcilePromise = workerMod
      .get(PaymentReconciliationService)
      .reconcilePaymentById(paymentId);

    try {
      await inFlight;

      // While reconcileSinglePayment is in-flight, a verified capture arrives via webhook observation.
      const capturedObs =
        gatewayServer.store.simulateCapture(providerPaymentId);
      const applied = await workerMod
        .get(PaymentsService)
        .applyVerifiedPaymentObservation(capturedObs, {
          expectedPaymentId: paymentId,
        });
      expect(applied.matched).toBe(true);

      releaseFailure();
      expect(await reconcilePromise).toBe(false);
    } finally {
      spy.mockRestore();
    }

    const [after] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId));
    expect(after!.collectionStatus).toBe('captured');
    expect(after!.applicationStatus).toBe('applied');
    expect(after!.reviewRequired).toBe(false);
    expect(after!.reviewReasonCode).toBeNull();
    expect(after!.reconcileClaimOwner).toBeNull();
    expect(after!.reconcileClaimUntil).toBeNull();
  });

  it('14. operation admission revalidates lease expiration, retry budget, and replay window using PostgreSQL time', async () => {
    const { apiMod, workerMod, db, gatewayServer } = await bootDistributedPair({
      PAYMENTS_MAX_RETRY_ATTEMPTS: '3',
      PAYMENTS_IDEMPOTENCY_REPLAY_WINDOW_MS: '60000',
    });
    const { customerId, checkoutId } = await seedCheckoutForPayment(apiMod, db);

    const initRes = await apiMod
      .get(PaymentsService)
      .initiatePayment(customerId, checkoutId, 'req-admission-reval');
    const paymentId = initRes.body.payment.id;

    const ops = workerMod.get(PaymentOperationsService);
    const opId = randomUUID();
    const firstAttempt = new Date(Date.now() - 10_000);
    await db.insert(paymentGatewayOperations).values({
      id: opId,
      paymentId,
      operationType: 'cancel_intent',
      refundId: null,
      idempotencyKey: `orderflow:cancel_intent:${paymentId}`,
      requestFingerprint: 'fp-admit-reval',
      status: 'in_progress',
      attemptCount: 1,
      firstAttemptAt: firstAttempt,
      claimOwner: 'worker-1',
      claimUntil: new Date(Date.now() - 1_000), // Expired lease!
      fenceToken: 1,
    });

    const callsBefore = gatewayServer.store.cancelIntentCalls;

    // 1. Expired lease must reject admission.
    await expect(
      ops.executeOperationWithAdmission(opId, 1, (gw) =>
        gw.cancelPaymentIntent({
          provider: 'simulated',
          providerScope: 'sim_hardening',
          paymentId,
          checkoutId,
          providerPaymentId: 'pi_unused',
          idempotencyKey: `orderflow:cancel_intent:${paymentId}`,
        }),
      ),
    ).rejects.toBeInstanceOf(OperationLeaseLostError);

    // 2. Exhausted retry budget must reject admission even with active lease.
    await db
      .update(paymentGatewayOperations)
      .set({
        claimUntil: new Date(Date.now() + 30_000),
        attemptCount: 3,
      })
      .where(eq(paymentGatewayOperations.id, opId));

    await expect(
      ops.executeOperationWithAdmission(opId, 1, (gw) =>
        gw.cancelPaymentIntent({
          provider: 'simulated',
          providerScope: 'sim_hardening',
          paymentId,
          checkoutId,
          providerPaymentId: 'pi_unused',
          idempotencyKey: `orderflow:cancel_intent:${paymentId}`,
        }),
      ),
    ).rejects.toBeInstanceOf(OperationLeaseLostError);

    // 3. Expired replay window must reject admission even with active lease & remaining attempts.
    const { customerId: customerId2, checkoutId: checkoutId2 } =
      await seedCheckoutForPayment(apiMod, db);
    const initRes2 = await apiMod
      .get(PaymentsService)
      .initiatePayment(customerId2, checkoutId2, 'req-admission-reval-2');
    const paymentId2 = initRes2.body.payment.id;
    const expiredOpId = randomUUID();
    const expiredFirstAttempt = new Date(Date.now() - 120_000);
    await db.insert(paymentGatewayOperations).values({
      id: expiredOpId,
      paymentId: paymentId2,
      operationType: 'cancel_intent',
      refundId: null,
      idempotencyKey: `orderflow:cancel_intent:${paymentId2}`,
      requestFingerprint: 'fp-admit-reval-2',
      status: 'in_progress',
      attemptCount: 1,
      firstAttemptAt: expiredFirstAttempt,
      claimOwner: 'worker-1',
      claimUntil: new Date(Date.now() + 30_000),
      fenceToken: 1,
    });

    await expect(
      ops.executeOperationWithAdmission(expiredOpId, 1, (gw) =>
        gw.cancelPaymentIntent({
          provider: 'simulated',
          providerScope: 'sim_hardening',
          paymentId: paymentId2,
          checkoutId: checkoutId2,
          providerPaymentId: 'pi_unused',
          idempotencyKey: `orderflow:cancel_intent:${paymentId2}`,
        }),
      ),
    ).rejects.toBeInstanceOf(OperationLeaseLostError);

    const [opRow] = await db
      .select()
      .from(paymentGatewayOperations)
      .where(eq(paymentGatewayOperations.id, opId));
    expect(opRow!.attemptCount).toBe(3);
    expect(opRow!.firstAttemptAt!.getTime()).toBe(firstAttempt.getTime());

    const [expiredOpRow] = await db
      .select()
      .from(paymentGatewayOperations)
      .where(eq(paymentGatewayOperations.id, expiredOpId));
    expect(expiredOpRow!.attemptCount).toBe(1);
    expect(expiredOpRow!.firstAttemptAt!.getTime()).toBe(
      expiredFirstAttempt.getTime(),
    );
    expect(gatewayServer.store.cancelIntentCalls).toBe(callsBefore);
  });

  it('15. circuit-opening race after event claim does not consume webhook retry budget', async () => {
    const { apiMod, workerMod, db, gatewayServer } =
      await bootDistributedPair();
    const { customerId, checkoutId } = await seedCheckoutForPayment(apiMod, db);

    const initRes = await apiMod
      .get(PaymentsService)
      .initiatePayment(customerId, checkoutId, 'req-evt-race');
    const paymentId = initRes.body.payment.id;
    const [paymentRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId));
    const providerPaymentId = paymentRow!.providerPaymentId!;

    const eventId = randomUUID();
    await db.insert(paymentProviderEvents).values({
      id: eventId,
      provider: 'simulated',
      providerScope: 'sim_hardening',
      providerEventId: `evt_race_${randomUUID().slice(0, 8)}`,
      eventType: 'payment_intent.succeeded',
      providerObjectType: 'payment_intent',
      providerObjectId: providerPaymentId,
      processingStatus: 'received',
    });

    const repo = workerMod.get(PaymentsRepository);
    const ops = workerMod.get(PaymentOperationsService);
    const breaker = workerMod.get<PaymentCircuitBreaker>(
      PAYMENT_CIRCUIT_BREAKER,
    );

    let resolveClaimed!: () => void;
    const claimedReached = new Promise<void>((r) => {
      resolveClaimed = r;
    });
    let releaseBarrier!: () => void;
    const waitBarrier = new Promise<void>((r) => {
      releaseBarrier = r;
    });

    const origClaim = repo.claimProviderEvent.bind(repo);
    const claimSpy = vi
      .spyOn(repo, 'claimProviderEvent')
      .mockImplementationOnce(async (id, leaseMs) => {
        const res = await origClaim(id, leaseMs);
        resolveClaimed();
        await waitBarrier;
        return res;
      });

    const callsBefore = gatewayServer.store.retrieveIntentCalls;
    const processPromise = workerMod
      .get(PaymentsService)
      .processRecordedEvent(eventId);

    try {
      await claimedReached;

      // Trip the circuit breaker OPEN while the webhook worker holds the event claim.
      gatewayServer.store.nextRetrieveIntentFailures.push(
        'unavailable',
        'unavailable',
      );
      await expect(
        ops.runReadWithTimeout((gw) =>
          gw.retrievePaymentIntent({
            provider: 'simulated',
            providerScope: 'sim_hardening',
            providerPaymentId,
          }),
        ),
      ).rejects.toThrow();
      await expect(
        ops.runReadWithTimeout((gw) =>
          gw.retrievePaymentIntent({
            provider: 'simulated',
            providerScope: 'sim_hardening',
            providerPaymentId,
          }),
        ),
      ).rejects.toThrow();
      expect(breaker.getState()).toBe('open');

      releaseBarrier();
      expect(await processPromise).toBe(false);
    } finally {
      claimSpy.mockRestore();
    }

    const [after] = await db
      .select()
      .from(paymentProviderEvents)
      .where(eq(paymentProviderEvents.id, eventId));
    expect(after!.attemptCount).toBe(0);
    expect(after!.processingStatus).toBe('failed');
    expect(after!.lastErrorCode).toBe('PROVIDER_CIRCUIT_OPEN');
    // Only the 2 failure calls that tripped the breaker executed against the provider.
    expect(gatewayServer.store.retrieveIntentCalls).toBe(callsBefore + 2);
  });
});
