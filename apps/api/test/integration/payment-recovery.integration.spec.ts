import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { and, eq, sql } from 'drizzle-orm';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import { CheckoutService } from '../../src/modules/checkout/checkout.service.js';
import { InventoryFacade } from '../../src/modules/inventory/inventory.facade.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import { OrdersFacade } from '../../src/modules/orders/orders.facade.js';
import { checkouts } from '../../src/modules/orders/orders.tables.js';
import {
  SIMULATED_GATEWAY_STORE,
  SimulatedGatewayStore,
} from '../../src/modules/payments/gateways/simulated.gateway.js';
import {
  PAYMENT_GATEWAY,
  type PaymentGateway,
} from '../../src/modules/payments/gateways/payment-gateway.contract.js';
import { PaymentOperationsService } from '../../src/modules/payments/payment-operations.service.js';
import { PaymentReconciliationService } from '../../src/modules/payments/payment-reconciliation.service.js';
import { PaymentsRepository } from '../../src/modules/payments/payments.repository.js';
import { PaymentsService } from '../../src/modules/payments/payments.service.js';
import {
  paymentGatewayOperations,
  paymentProviderEvents,
  paymentRefunds,
  payments,
} from '../../src/modules/payments/payments.tables.js';
import { seedProduct } from '../support/product-fixture.js';
import { seedStore } from '../support/store-fixture.js';

const ORIGINAL_PROVIDER = process.env.PAYMENTS_PROVIDER;

let mod: TestingModule;
let db: Database;
let storeFixture: SimulatedGatewayStore;
let paymentsService: PaymentsService;
let paymentsRepo: PaymentsRepository;
let operationsService: PaymentOperationsService;
let reconciliationService: PaymentReconciliationService;
let checkoutService: CheckoutService;
let ordersFacade: OrdersFacade;
let inventoryService: InventoryService;
let inventoryFacade: InventoryFacade;

async function bootModule(sharedStore: SimulatedGatewayStore) {
  return Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(SIMULATED_GATEWAY_STORE)
    .useValue(sharedStore)
    .compile();
}

beforeAll(async () => {
  process.env.PAYMENTS_PROVIDER = 'simulated';
  storeFixture = new SimulatedGatewayStore('sim_default');
  mod = await bootModule(storeFixture);
  db = mod.get(getDrizzleToken());
  paymentsService = mod.get(PaymentsService);
  paymentsRepo = mod.get(PaymentsRepository);
  operationsService = mod.get(PaymentOperationsService);
  reconciliationService = mod.get(PaymentReconciliationService);
  checkoutService = mod.get(CheckoutService);
  ordersFacade = mod.get(OrdersFacade);
  inventoryService = mod.get(InventoryService);
  inventoryFacade = mod.get(InventoryFacade);
});

afterAll(async () => {
  await mod?.close();
  if (ORIGINAL_PROVIDER === undefined) {
    delete process.env.PAYMENTS_PROVIDER;
  } else {
    process.env.PAYMENTS_PROVIDER = ORIGINAL_PROVIDER;
  }
});

beforeEach(() => {
  storeFixture.reset('sim_default');
});

async function seedCheckout(ttlMs = 15 * 60_000) {
  const customerId = randomUUID();
  const ownerId = randomUUID();
  await db.insert(user).values([
    {
      id: customerId,
      name: 'Cust',
      email: `cust-${customerId}@pay-rec.test`,
      emailVerified: true,
    },
    {
      id: ownerId,
      name: 'Owner',
      email: `owner-${ownerId}@pay-rec.test`,
      emailVerified: true,
    },
  ]);
  const store = await seedStore(db, ownerId, 'active');
  const product = await seedProduct(db, store, 1500);
  await inventoryService.adjust(store.organizationId, product.id, ownerId, {
    type: 'increase',
    quantity: 5,
    operationId: randomUUID(),
  });

  const checkout = await db.transaction(async (tx) => {
    const dbNow = await ordersFacade.readDatabaseTime(tx);
    const created = await ordersFacade.createPendingCheckout(tx, {
      customerUserId: customerId,
      sourceCartId: randomUUID(),
      sourceCartRevision: 1,
      idempotencyKey: randomUUID(),
      requestFingerprint: `fp-${randomUUID()}`,
      totalAmountMinor: 1500,
      currency: 'USD',
      reservationExpiresAt: new Date(dbNow.getTime() + ttlMs),
      createdAt: dbNow,
      storeOrders: [
        {
          organizationId: store.organizationId,
          storeId: store.id,
          storeNameSnapshot: store.name,
          storeSlugSnapshot: store.slug,
          subtotalMinor: 1500,
          items: [
            {
              productId: product.id,
              productNameSnapshot: product.name,
              skuSnapshot: product.sku,
              unitPriceMinor: 1500,
              quantity: 1,
              lineTotalMinor: 1500,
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

  return { customerId, checkout };
}

describe('Payment operation recovery, leases, fencing & replay limits (PostgreSQL integration)', () => {
  it('reclaims an abandoned webhook lease and fences the paused worker before payment and event writes', async () => {
    const { checkout, customerId } = await seedCheckout();
    const init = await paymentsService.initiatePayment(customerId, checkout.id);
    const [payment] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, init.body.payment.id));
    const providerPaymentId = payment!.providerPaymentId!;
    const gateway = mod.get<PaymentGateway>(PAYMENT_GATEWAY);
    const observed = await gateway.retrievePaymentIntent({
      provider: gateway.provider,
      providerScope: gateway.providerScope,
      providerPaymentId,
    });
    const eventId = randomUUID();
    await db.insert(paymentProviderEvents).values({
      id: eventId,
      provider: gateway.provider,
      providerScope: gateway.providerScope,
      providerEventId: randomUUID(),
      eventType: 'payment_intent.processing',
      providerObjectType: 'payment_intent',
      providerObjectId: providerPaymentId,
    });
    let resolveReading!: () => void;
    const readingPromise = new Promise<void>((resolve) => {
      resolveReading = resolve;
    });
    let resolveResume!: () => void;
    const resumePromise = new Promise<void>((resolve) => {
      resolveResume = resolve;
    });
    const spy = vi
      .spyOn(gateway, 'retrievePaymentIntent')
      .mockImplementationOnce(async () => {
        resolveReading();
        await resumePromise;
        return { ...observed, amountMinor: 1 };
      });
    const staleWorker = paymentsService.processRecordedEvent(eventId);
    try {
      await readingPromise;
      expect(await paymentsService.processRecordedEvent(eventId)).toBe(false);
      await db
        .update(paymentProviderEvents)
        .set({ eventClaimUntil: new Date(0) })
        .where(eq(paymentProviderEvents.id, eventId));
      expect(await paymentsService.processRecordedEvent(eventId)).toBe(true);
    } finally {
      resolveResume();
      await staleWorker;
      spy.mockRestore();
    }
    expect(await paymentsRepo.readProviderEventById(db, eventId)).toMatchObject(
      {
        processingStatus: 'processed',
        eventFenceToken: 2,
        attemptCount: 2,
        lastErrorCode: null,
      },
    );
    expect(
      (await db.select().from(payments).where(eq(payments.id, payment!.id)))[0]
        ?.reviewRequired,
    ).toBe(false);
  });

  it('recovers timeout_before and timeout_after create_intent cleanly without creating duplicate provider intents', async () => {
    // 1. Timeout before provider execution -> reconciliation executes once and succeeds.
    const c1 = await seedCheckout();
    storeFixture.nextCreateIntentFailures.push('timeout_before');
    const r1 = await paymentsService.initiatePayment(
      c1.customerId,
      c1.checkout.id,
    );
    expect(r1.statusCode).toBe(202);
    expect(r1.body.outcome).toBe('pending_reconciliation');
    expect(storeFixture.intents.size).toBe(0);

    await db
      .update(paymentGatewayOperations)
      .set({ nextAttemptAt: new Date(Date.now() - 1000) })
      .where(eq(paymentGatewayOperations.paymentId, r1.body.payment.id));
    await reconciliationService.runSweep();
    expect(storeFixture.intents.size).toBe(1);

    // 2. Timeout after provider execution (response lost) -> replay binds existing intent with no duplicate.
    storeFixture.reset('sim_default');
    const c2 = await seedCheckout();
    storeFixture.nextCreateIntentFailures.push('timeout_after');
    const r2 = await paymentsService.initiatePayment(
      c2.customerId,
      c2.checkout.id,
    );
    expect(r2.statusCode).toBe(202);
    expect(storeFixture.intents.size).toBe(1);

    await db
      .update(paymentGatewayOperations)
      .set({ nextAttemptAt: new Date(Date.now() - 1000) })
      .where(eq(paymentGatewayOperations.paymentId, r2.body.payment.id));

    await reconciliationService.runSweep();
    expect(storeFixture.intents.size).toBe(1);
    const recovered = await paymentsService.readCustomerPaymentByCheckout(
      c2.customerId,
      c2.checkout.id,
    );
    expect(recovered.collectionStatus).toBe('awaiting_payment');
  });

  it('recovers across simulated service restart when DB commit fails after provider intent creation', async () => {
    const { customerId, checkout } = await seedCheckout();
    const origUpdate = paymentsRepo.updatePayment.bind(paymentsRepo);
    const spy = vi
      .spyOn(paymentsRepo, 'updatePayment')
      .mockImplementationOnce(async () => {
        throw new Error('Crash before binding providerPaymentId in Tx B');
      })
      .mockImplementation((tx, id, patch) => origUpdate(tx, id, patch));

    try {
      await expect(
        paymentsService.initiatePayment(customerId, checkout.id),
      ).rejects.toThrow('Crash before binding providerPaymentId in Tx B');
    } finally {
      spy.mockRestore();
    }

    expect(storeFixture.intents.size).toBe(1);

    // Recreate Nest module using the same persistent provider store and Postgres container.
    const restartedMod = await bootModule(storeFixture);
    try {
      const restartedReconciler = restartedMod.get(
        PaymentReconciliationService,
      );
      const restartedPayments = restartedMod.get(PaymentsService);

      // Force claim lease expiry immediately so restarted instance recovers the orphaned in_progress op.
      await db.execute(
        sql`UPDATE payment_gateway_operations SET claim_until = now() - interval '1 minute'`,
      );
      await restartedReconciler.runSweep();

      expect(storeFixture.intents.size).toBe(1);
      const finalState = await restartedPayments.readCustomerPaymentByCheckout(
        customerId,
        checkout.id,
      );
      expect(finalState.collectionStatus).toBe('awaiting_payment');
    } finally {
      await restartedMod.close();
    }
  });

  it('handles refund timeout_after, processing, failed, and succeeded recovery with concurrent workers and fence checks', async () => {
    const { customerId, checkout } = await seedCheckout();
    await paymentsService.initiatePayment(customerId, checkout.id);
    const [pRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.checkoutId, checkout.id));

    await checkoutService.cancel(customerId, checkout.id);
    storeFixture.simulateCapture(pRow!.providerPaymentId!);
    await paymentsService.recordAndProcessProviderEvent(
      storeFixture.createNormalizedEvent(
        pRow!.providerPaymentId!,
        'payment_intent.succeeded',
      ),
    );

    // Inject timeout_after on first refund call: provider creates refund in processing state.
    storeFixture.nextCreateRefundFailures.push('timeout_after');
    await reconciliationService.runSweep();
    expect(storeFixture.refunds.size).toBe(1);

    // Move provider refund to processing then failed then succeeded, running concurrent sweeps.
    const [providerRefundId] = [...storeFixture.refunds.keys()];
    storeFixture.simulateRefundStatus(providerRefundId!, 'processing');

    await db.execute(
      sql`UPDATE payment_gateway_operations SET next_attempt_at = now() - interval '1 minute' WHERE payment_id = ${pRow!.id} AND operation_type = 'create_compensating_refund'`,
    );

    await Promise.all([
      reconciliationService.runSweep(),
      reconciliationService.runSweep(),
    ]);
    expect(storeFixture.refunds.size).toBe(1);

    let pay = await paymentsService.readCustomerPaymentByCheckout(
      customerId,
      checkout.id,
    );
    expect(pay.refund!.status).toBe('processing');

    storeFixture.simulateRefundStatus(providerRefundId!, 'failed', {
      failureCode: 'bank_rejected',
    });
    await db.execute(
      sql`UPDATE payment_refunds SET next_reconcile_at = now() - interval '1 minute' WHERE payment_id = ${pRow!.id}`,
    );
    await reconciliationService.runSweep();
    pay = await paymentsService.readCustomerPaymentByCheckout(
      customerId,
      checkout.id,
    );
    expect(pay.refund!.status).toBe('failed');

    // Stale worker with outdated fenceToken must be ignored.
    const [refundOp] = await db
      .select()
      .from(paymentGatewayOperations)
      .where(eq(paymentGatewayOperations.paymentId, pRow!.id));
    const staleResult = await operationsService.recordOperationFailure(
      checkout.id,
      pRow!.id,
      refundOp!.id,
      refundOp!.fenceToken - 1,
      new Error('stale worker error'),
    );
    expect(staleResult.escalated).toBe(false);

    // Provider refund ultimately succeeds via retrieveRefund polling.
    storeFixture.simulateRefundStatus(providerRefundId!, 'succeeded');
    await db.execute(
      sql`UPDATE payment_refunds SET next_reconcile_at = now() - interval '1 minute' WHERE payment_id = ${pRow!.id}`,
    );
    await reconciliationService.runSweep();
    pay = await paymentsService.readCustomerPaymentByCheckout(
      customerId,
      checkout.id,
    );
    expect(pay.refund!.status).toBe('succeeded');
    expect(storeFixture.refunds.size).toBe(1);
  });

  it('escalates uncertain create_intent operations past the 23-hour replay window to review_required without calling provider', async () => {
    const { customerId, checkout } = await seedCheckout();
    const expiredAttemptAt = new Date(Date.now() - 25 * 3_600_000);
    const paymentId = randomUUID();

    await db.transaction(async (tx) => {
      await paymentsRepo.insertPayment(tx, {
        id: paymentId,
        checkoutId: checkout.id,
        customerUserId: customerId,
        provider: 'simulated',
        providerScope: 'sim_default',
        providerPaymentId: null,
        expectedAmountMinor: checkout.totalAmountMinor,
        currency: 'USD',
        collectionStatus: 'provisioning',
        applicationStatus: 'pending',
        createdAt: expiredAttemptAt,
        updatedAt: expiredAttemptAt,
      });
      await paymentsRepo.insertOperation(tx, {
        id: randomUUID(),
        paymentId,
        operationType: 'create_intent',
        refundId: null,
        idempotencyKey: `orderflow:create_intent:${paymentId}`,
        requestFingerprint: 'fp-expired-replay-test',
        status: 'uncertain',
        attemptCount: 1,
        firstAttemptAt: expiredAttemptAt,
        nextAttemptAt: new Date(Date.now() - 60_000),
        claimOwner: null,
        claimUntil: null,
        fenceToken: 1,
        lastErrorCode: 'PROVIDER_TIMEOUT_AFTER',
        createdAt: expiredAttemptAt,
        updatedAt: expiredAttemptAt,
      });
    });

    const callsBefore = storeFixture.createIntentCalls;
    await reconciliationService.runSweep();
    expect(storeFixture.createIntentCalls).toBe(callsBefore);

    const [pRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId));
    expect(pRow!.reviewRequired).toBe(true);
    expect(pRow!.reviewReasonCode).toBe('create_intent_replay_window_expired');
  });

  it('resolves exhausted cancel_intent review when a verified capture arrives on an expired checkout, scheduling exactly one compensating refund even on duplicate observations', async () => {
    const { customerId, checkout } = await seedCheckout(250);
    const init = await paymentsService.initiatePayment(customerId, checkout.id);
    const paymentId = init.body.payment.id;
    const [initialPayment] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId));
    const providerPaymentId = initialPayment!.providerPaymentId!;

    // Wait for checkout reservation deadline to expire naturally, then queue cancel_intent at max attempts.
    await new Promise((resolve) => setTimeout(resolve, 350));
    await db.transaction(async (tx) => {
      const locked = await paymentsRepo.lockPaymentByCheckoutId(
        tx,
        checkout.id,
      );
      const dbNow = await paymentsRepo.readDatabaseTime(tx);
      const cancelOp = await paymentsService.ensureCancelIntentOpInTx(
        tx,
        locked!,
        dbNow,
      );
      await tx
        .update(paymentGatewayOperations)
        .set({
          status: 'uncertain',
          attemptCount: 10,
          firstAttemptAt: new Date(dbNow.getTime() - 60_000),
          nextAttemptAt: new Date(dbNow.getTime() - 1_000),
          lastErrorCode: 'PROVIDER_TIMEOUT',
        })
        .where(eq(paymentGatewayOperations.id, cancelOp!.id));
    });

    // Sweep attempts to claim cancel_intent -> attempts exhausted -> review_required.
    await reconciliationService.runSweep();
    const [flagged] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId));
    expect(flagged!.reviewRequired).toBe(true);
    expect(flagged!.reviewReasonCode).toBe('operation_attempts_exhausted');

    // Verified provider capture arrives despite earlier cancel_intent exhaustion.
    storeFixture.simulateCapture(providerPaymentId);
    const firstCapture = await paymentsService.recordAndProcessProviderEvent(
      storeFixture.createNormalizedEvent(
        providerPaymentId,
        'payment_intent.succeeded',
      ),
    );
    expect(firstCapture.accepted).toBe(true);

    const [afterCapture] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId));
    expect(afterCapture!.collectionStatus).toBe('captured');
    expect(afterCapture!.applicationStatus).toBe('rejected');
    expect(afterCapture!.rejectionReasonCode).toBe('checkout_expired');
    expect(afterCapture!.reviewRequired).toBe(false);
    expect(afterCapture!.reviewReasonCode).toBeNull();

    const [checkoutAfter] = await db
      .select()
      .from(checkouts)
      .where(eq(checkouts.id, checkout.id));
    expect(checkoutAfter!.status).toBe('expired');

    const refundsAfterFirst = await db
      .select()
      .from(paymentRefunds)
      .where(eq(paymentRefunds.paymentId, paymentId));
    expect(refundsAfterFirst).toHaveLength(1);

    // Duplicate verified capture observation must not create additional refunds.
    await paymentsService.recordAndProcessProviderEvent(
      storeFixture.createNormalizedEvent(
        providerPaymentId,
        'payment_intent.succeeded',
      ),
    );
    await reconciliationService.runSweep();

    const refundsAfterDuplicate = await db
      .select()
      .from(paymentRefunds)
      .where(eq(paymentRefunds.paymentId, paymentId));
    expect(refundsAfterDuplicate).toHaveLength(1);
    expect(refundsAfterDuplicate[0]!.status).toBe('succeeded');
    expect(storeFixture.refunds.size).toBe(1);
  });

  it('preserves genuine financial mismatch and dispute review flags even when a matching capture observation arrives', async () => {
    // 1. Dispute review flag must remain protected.
    const disputeCase = await seedCheckout();
    const initDispute = await paymentsService.initiatePayment(
      disputeCase.customerId,
      disputeCase.checkout.id,
    );
    const [disputePay] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, initDispute.body.payment.id));

    await db.insert(paymentProviderEvents).values({
      id: randomUUID(),
      provider: 'simulated',
      providerScope: 'sim_default',
      providerEventId: `evt_dispute_${randomUUID()}`,
      eventType: 'charge.dispute.created',
      providerObjectType: 'payment_intent',
      providerObjectId: disputePay!.providerPaymentId!,
    });
    await reconciliationService.runSweep();

    let [disputeRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, disputePay!.id));
    expect(disputeRow!.reviewRequired).toBe(true);
    expect(disputeRow!.reviewReasonCode).toBe('external_dispute_activity');

    storeFixture.simulateCapture(disputePay!.providerPaymentId!);
    await paymentsService.recordAndProcessProviderEvent(
      storeFixture.createNormalizedEvent(
        disputePay!.providerPaymentId!,
        'payment_intent.succeeded',
      ),
    );

    [disputeRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, disputePay!.id));
    expect(disputeRow!.collectionStatus).toBe('captured');
    expect(disputeRow!.applicationStatus).toBe('pending');
    expect(disputeRow!.reviewRequired).toBe(true);
    expect(disputeRow!.reviewReasonCode).toBe('external_dispute_activity');

    // 2. Amount mismatch flag must remain protected.
    const mismatchCase = await seedCheckout();
    const initMismatch = await paymentsService.initiatePayment(
      mismatchCase.customerId,
      mismatchCase.checkout.id,
    );
    const [mismatchPay] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, initMismatch.body.payment.id));

    const badObs = storeFixture.simulateCapture(
      mismatchPay!.providerPaymentId!,
      {
        capturedAmountMinor: 999,
      },
    );
    await paymentsService.applyVerifiedPaymentObservation(badObs, {
      expectedPaymentId: mismatchPay!.id,
    });

    let [mismatchRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, mismatchPay!.id));
    expect(mismatchRow!.reviewRequired).toBe(true);
    expect(mismatchRow!.reviewReasonCode).toBe('captured_amount_mismatch');

    const cleanObs = storeFixture.simulateCapture(
      mismatchPay!.providerPaymentId!,
    );
    await paymentsService.applyVerifiedPaymentObservation(cleanObs, {
      expectedPaymentId: mismatchPay!.id,
    });

    [mismatchRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, mismatchPay!.id));
    expect(mismatchRow!.reviewRequired).toBe(true);
    expect(mismatchRow!.reviewReasonCode).toBe('captured_amount_mismatch');
    expect(mismatchRow!.applicationStatus).toBe('pending');
  });

  it('preserves a late successful provider response after claim expiry on the last allowed attempt without replaying mutations', async () => {
    const { customerId, checkout } = await seedCheckout();
    const paymentId = randomUUID();
    const opId = randomUUID();
    const now = new Date();

    await db.transaction(async (tx) => {
      await paymentsRepo.insertPayment(tx, {
        id: paymentId,
        checkoutId: checkout.id,
        customerUserId: customerId,
        provider: 'simulated',
        providerScope: 'sim_default',
        providerPaymentId: null,
        expectedAmountMinor: checkout.totalAmountMinor,
        currency: 'USD',
        collectionStatus: 'provisioning',
        applicationStatus: 'pending',
        createdAt: now,
        updatedAt: now,
      });
      await paymentsRepo.insertOperation(tx, {
        id: opId,
        paymentId,
        operationType: 'create_intent',
        refundId: null,
        idempotencyKey: `orderflow:create_intent:${paymentId}`,
        requestFingerprint: 'fp-late-response-last-attempt',
        status: 'uncertain',
        attemptCount: 9,
        firstAttemptAt: new Date(now.getTime() - 60_000),
        nextAttemptAt: new Date(now.getTime() - 1_000),
        claimOwner: null,
        claimUntil: null,
        fenceToken: 9,
        lastErrorCode: 'PROVIDER_TIMEOUT',
        createdAt: now,
        updatedAt: now,
      });
    });

    const gateway = mod.get<PaymentGateway>(PAYMENT_GATEWAY);
    const origCreate = gateway.createPaymentIntent.bind(gateway);
    let resolveInFlight!: () => void;
    const inFlightPromise = new Promise<void>((resolve) => {
      resolveInFlight = resolve;
    });
    let resolveResume!: () => void;
    const resumePromise = new Promise<void>((resolve) => {
      resolveResume = resolve;
    });

    const spy = vi
      .spyOn(gateway, 'createPaymentIntent')
      .mockImplementationOnce(async (input) => {
        const obs = await origCreate(input);
        resolveInFlight();
        await resumePromise;
        return obs;
      });

    // Worker 1 takes the 10th (last allowed) attempt and blocks before committing Tx B.
    const worker1 = paymentsService.initiatePayment(customerId, checkout.id);
    try {
      await inFlightPromise;
      expect(storeFixture.createIntentCalls).toBe(1);

      // Expire Worker 1's claim lease and let reconciliation escalate the exhausted op.
      await db
        .update(paymentGatewayOperations)
        .set({ claimUntil: new Date(0) })
        .where(eq(paymentGatewayOperations.id, opId));
      await reconciliationService.runSweep();

      // No duplicate provider mutation was issued; op escalated to review_required.
      expect(storeFixture.createIntentCalls).toBe(1);
      const [escalatedPay] = await db
        .select()
        .from(payments)
        .where(eq(payments.id, paymentId));
      expect(escalatedPay!.reviewRequired).toBe(true);
      expect(escalatedPay!.reviewReasonCode).toBe(
        'operation_attempts_exhausted',
      );
    } finally {
      resolveResume();
      await worker1;
      spy.mockRestore();
    }

    // Worker 1's late verified response must still bind providerPaymentId and resolve the recoverable review.
    const [finalPay] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId));
    expect(finalPay!.providerPaymentId).toBeTruthy();
    expect(finalPay!.collectionStatus).toBe('awaiting_payment');
    expect(finalPay!.reviewRequired).toBe(false);
    expect(finalPay!.reviewReasonCode).toBeNull();

    const [finalOp] = await db
      .select()
      .from(paymentGatewayOperations)
      .where(eq(paymentGatewayOperations.id, opId));
    expect(finalOp!.status).toBe('succeeded');
    expect(storeFixture.intents.size).toBe(1);
  });

  it('enforces expired replay windows across cancel_intent and create_compensating_refund operations without calling provider', async () => {
    // 1. cancel_intent past 23h replay window
    const c1 = await seedCheckout();
    const init1 = await paymentsService.initiatePayment(
      c1.customerId,
      c1.checkout.id,
    );
    const expiredAt = new Date(Date.now() - 25 * 3_600_000);
    await checkoutService.cancel(c1.customerId, c1.checkout.id);
    await db.transaction(async (tx) => {
      const locked = await paymentsRepo.lockPaymentByCheckoutId(
        tx,
        c1.checkout.id,
      );
      const cancelOp = await paymentsService.ensureCancelIntentOpInTx(
        tx,
        locked!,
        expiredAt,
      );
      await tx
        .update(paymentGatewayOperations)
        .set({
          status: 'uncertain',
          attemptCount: 1,
          firstAttemptAt: expiredAt,
          nextAttemptAt: new Date(Date.now() - 60_000),
          lastErrorCode: 'PROVIDER_TIMEOUT_AFTER',
        })
        .where(eq(paymentGatewayOperations.id, cancelOp!.id));
    });

    const cancelCallsBefore = storeFixture.cancelIntentCalls;
    await reconciliationService.runSweep();
    expect(storeFixture.cancelIntentCalls).toBe(cancelCallsBefore);

    const [cancelPay] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, init1.body.payment.id));
    expect(cancelPay!.reviewRequired).toBe(true);
    expect(cancelPay!.reviewReasonCode).toBe(
      'cancel_intent_replay_window_expired',
    );

    // 2. create_compensating_refund past 23h replay window
    const c2 = await seedCheckout();
    const init2 = await paymentsService.initiatePayment(
      c2.customerId,
      c2.checkout.id,
    );
    const [pay2] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, init2.body.payment.id));
    await checkoutService.cancel(c2.customerId, c2.checkout.id);
    storeFixture.simulateCapture(pay2!.providerPaymentId!);
    await paymentsService.recordAndProcessProviderEvent(
      storeFixture.createNormalizedEvent(
        pay2!.providerPaymentId!,
        'payment_intent.succeeded',
      ),
    );

    await db
      .update(paymentGatewayOperations)
      .set({
        status: 'uncertain',
        attemptCount: 1,
        firstAttemptAt: expiredAt,
        nextAttemptAt: new Date(Date.now() - 60_000),
        lastErrorCode: 'PROVIDER_TIMEOUT_AFTER',
      })
      .where(
        and(
          eq(paymentGatewayOperations.paymentId, pay2!.id),
          eq(
            paymentGatewayOperations.operationType,
            'create_compensating_refund',
          ),
        ),
      );

    const refundCallsBefore = storeFixture.createRefundCalls;
    await reconciliationService.runSweep();
    expect(storeFixture.createRefundCalls).toBe(refundCallsBefore);

    const [refundPay] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, pay2!.id));
    expect(refundPay!.reviewRequired).toBe(true);
    expect(refundPay!.reviewReasonCode).toBe(
      'create_compensating_refund_replay_window_expired',
    );
  });
});
