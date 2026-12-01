import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';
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
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import { OrdersFacade } from '../../src/modules/orders/orders.facade.js';
import { checkouts } from '../../src/modules/orders/orders.tables.js';
import {
  SIMULATED_GATEWAY_STORE,
  SimulatedGatewayStore,
} from '../../src/modules/payments/gateways/simulated.gateway.js';
import { PaymentReconciliationService } from '../../src/modules/payments/payment-reconciliation.service.js';
import { PaymentsRepository } from '../../src/modules/payments/payments.repository.js';
import { PaymentsService } from '../../src/modules/payments/payments.service.js';
import {
  paymentProviderEvents,
  paymentRefunds,
  payments,
} from '../../src/modules/payments/payments.tables.js';
import { seedProduct } from '../support/product-fixture.js';
import { seedStore } from '../support/store-fixture.js';

const ORIGINAL_PROVIDER = process.env.PAYMENTS_PROVIDER;

let mod: TestingModule;
let db: Database;
let pool: Pool;
let storeFixture: SimulatedGatewayStore;
let paymentsService: PaymentsService;
let paymentsRepo: PaymentsRepository;
let reconciliationService: PaymentReconciliationService;
let checkoutService: CheckoutService;
let ordersFacade: OrdersFacade;
let inventoryService: InventoryService;

beforeAll(async () => {
  process.env.PAYMENTS_PROVIDER = 'simulated';
  storeFixture = new SimulatedGatewayStore('sim_default');
  mod = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(SIMULATED_GATEWAY_STORE)
    .useValue(storeFixture)
    .compile();
  db = mod.get(getDrizzleToken());
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  paymentsService = mod.get(PaymentsService);
  paymentsRepo = mod.get(PaymentsRepository);
  reconciliationService = mod.get(PaymentReconciliationService);
  checkoutService = mod.get(CheckoutService);
  ordersFacade = mod.get(OrdersFacade);
  inventoryService = mod.get(InventoryService);
});

afterAll(async () => {
  await pool?.end();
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

async function seedVerifiedUser(prefix: string) {
  const id = randomUUID();
  await db.insert(user).values({
    id,
    name: prefix,
    email: `${prefix}-${id}@pay-orch.test`,
    emailVerified: true,
  });
  return id;
}

async function seedMultiStorePendingCheckout(
  options: {
    ttlMs?: number;
    priceA?: number;
    priceB?: number;
  } = {},
) {
  const customerId = await seedVerifiedUser('cust');
  const ownerA = await seedVerifiedUser('owner-a');
  const ownerB = await seedVerifiedUser('owner-b');
  const storeA = await seedStore(db, ownerA, 'active');
  const storeB = await seedStore(db, ownerB, 'active');
  const priceA = options.priceA ?? 1200;
  const priceB = options.priceB ?? 800;
  const prodA = await seedProduct(db, storeA, priceA);
  const prodB = await seedProduct(db, storeB, priceB);

  await inventoryService.adjust(storeA.organizationId, prodA.id, ownerA, {
    type: 'increase',
    quantity: 6,
    operationId: randomUUID(),
  });
  await inventoryService.adjust(storeB.organizationId, prodB.id, ownerB, {
    type: 'increase',
    quantity: 4,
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
      totalAmountMinor: priceA * 2 + priceB,
      currency: 'USD',
      reservationExpiresAt: new Date(
        dbNow.getTime() + (options.ttlMs ?? 15 * 60_000),
      ),
      createdAt: dbNow,
      storeOrders: [
        {
          organizationId: storeA.organizationId,
          storeId: storeA.id,
          storeNameSnapshot: storeA.name,
          storeSlugSnapshot: storeA.slug,
          subtotalMinor: priceA * 2,
          items: [
            {
              productId: prodA.id,
              productNameSnapshot: prodA.name,
              skuSnapshot: prodA.sku,
              unitPriceMinor: priceA,
              quantity: 2,
              lineTotalMinor: priceA * 2,
            },
          ],
        },
        {
          organizationId: storeB.organizationId,
          storeId: storeB.id,
          storeNameSnapshot: storeB.name,
          storeSlugSnapshot: storeB.slug,
          subtotalMinor: priceB,
          items: [
            {
              productId: prodB.id,
              productNameSnapshot: prodB.name,
              skuSnapshot: prodB.sku,
              unitPriceMinor: priceB,
              quantity: 1,
              lineTotalMinor: priceB,
            },
          ],
        },
      ],
    });
    const orderItems = created.storeOrders.flatMap((so) => so.items);
    const { InventoryFacade } =
      await import('../../src/modules/inventory/inventory.facade.js');
    await mod.get(InventoryFacade).reserveForCheckout(tx, {
      checkoutId: created.id,
      actorUserId: customerId,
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

  return { customerId, storeA, storeB, prodA, prodB, checkout };
}

describe('Payment orchestration & compensation (PostgreSQL integration)', () => {
  it('supports retryable card decline, requires_action, processing, idempotent capture, and stale post-capture events', async () => {
    const ctx = await seedMultiStorePendingCheckout();

    // Concurrent + repeated initiate calls create exactly 1 payment and 1 provider intent.
    const [init1, init2] = await Promise.all([
      paymentsService.initiatePayment(ctx.customerId, ctx.checkout.id),
      paymentsService.initiatePayment(ctx.customerId, ctx.checkout.id),
    ]);
    expect(storeFixture.createIntentCalls).toBe(1);
    const [paymentRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.checkoutId, ctx.checkout.id));
    expect(paymentRow).toBeDefined();
    expect(init1.body.payment.id).toBe(paymentRow!.id);
    expect(init2.body.payment.id).toBe(paymentRow!.id);

    const piId = paymentRow!.providerPaymentId!;

    // Retryable decline keeps same intent nonterminal; requires_action & processing progress cleanly.
    storeFixture.simulateCardDecline(piId, 'card_declined');
    await paymentsService.recordAndProcessProviderEvent(
      storeFixture.createNormalizedEvent(piId, 'payment_intent.payment_failed'),
    );
    storeFixture.simulateRequiresAction(piId);
    await paymentsService.recordAndProcessProviderEvent(
      storeFixture.createNormalizedEvent(
        piId,
        'payment_intent.requires_action',
      ),
    );
    storeFixture.simulateProcessing(piId);
    await paymentsService.recordAndProcessProviderEvent(
      storeFixture.createNormalizedEvent(piId, 'payment_intent.processing'),
    );

    const midState = await paymentsService.readCustomerPaymentByCheckout(
      ctx.customerId,
      ctx.checkout.id,
    );
    expect(midState.collectionStatus).toBe('processing');
    expect(midState.applicationStatus).toBe('pending');

    // Verified capture confirms multi-store checkout and consumes stock exactly once.
    storeFixture.simulateCapture(piId);
    const evt1 = storeFixture.createNormalizedEvent(
      piId,
      'payment_intent.succeeded',
      { providerEventId: 'evt_cap_1' },
    );
    await paymentsService.recordAndProcessProviderEvent(evt1);

    // Duplicate event ID & distinct event ID for same capture never double-consume stock.
    await paymentsService.recordAndProcessProviderEvent(evt1);
    await paymentsService.recordAndProcessProviderEvent(
      storeFixture.createNormalizedEvent(piId, 'charge.succeeded', {
        providerEventId: 'evt_cap_2',
        providerObjectType: 'payment_intent',
      }),
    );

    // Stale decline/processing arriving after capture never regress terminal state.
    const staleObs = {
      ...storeFixture.requireIntent(piId),
      ...storeFixture.toPaymentObservation(storeFixture.requireIntent(piId)),
      collectionStatus: 'processing' as const,
      capturedAmountMinor: null,
      lastErrorCode: 'card_declined',
    };
    await paymentsService.recordAndProcessProviderEvent(
      storeFixture.createNormalizedEvent(
        piId,
        'payment_intent.payment_failed',
        {
          providerEventId: 'evt_stale_fail',
          paymentObservation: staleObs,
        },
      ),
    );

    const finalPayment = await paymentsService.readCustomerPaymentByCheckout(
      ctx.customerId,
      ctx.checkout.id,
    );
    expect(finalPayment).toMatchObject({
      collectionStatus: 'captured',
      applicationStatus: 'applied',
      capturedAmountMinor: ctx.checkout.totalAmountMinor,
    });
    expect(
      (await ordersFacade.readCheckoutDetail(db, ctx.checkout.id))!.status,
    ).toBe('confirmed');
    expect(
      await inventoryService.read(ctx.storeA.organizationId, ctx.prodA.id),
    ).toMatchObject({ onHand: 4, reserved: 0, available: 4 });
    expect(
      await inventoryService.read(ctx.storeB.organizationId, ctx.prodB.id),
    ).toMatchObject({ onHand: 3, reserved: 0, available: 3 });
  });

  it('flags amount, currency, or provider-identity mismatches for durable review without confirming or refunding', async () => {
    const ctx = await seedMultiStorePendingCheckout();
    await paymentsService.initiatePayment(ctx.customerId, ctx.checkout.id);
    const [pRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.checkoutId, ctx.checkout.id));
    const piId = pRow!.providerPaymentId!;

    storeFixture.simulateCapture(piId, { capturedAmountMinor: 100 });
    await paymentsService.recordAndProcessProviderEvent(
      storeFixture.createNormalizedEvent(piId, 'payment_intent.succeeded'),
    );

    const [updated] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, pRow!.id));
    expect(updated!.reviewRequired).toBe(true);
    expect(updated!.reviewReasonCode).toBe('captured_amount_mismatch');
    expect(updated!.collectionStatus).toBe('awaiting_payment');
    expect(
      (await ordersFacade.readCheckoutDetail(db, ctx.checkout.id))!.status,
    ).toBe('pending_payment');
    expect(
      await db.$count(paymentRefunds, eq(paymentRefunds.paymentId, pRow!.id)),
    ).toBe(0);
    expect(storeFixture.createRefundCalls).toBe(0);
  });

  it('compensates verified late capture on expired/cancelled checkouts with at most one full refund', async () => {
    // A. Cancelled checkout receives late capture.
    const ctxCancel = await seedMultiStorePendingCheckout();
    await paymentsService.initiatePayment(
      ctxCancel.customerId,
      ctxCancel.checkout.id,
    );
    const [pCancel] = await db
      .select()
      .from(payments)
      .where(eq(payments.checkoutId, ctxCancel.checkout.id));

    await checkoutService.cancel(ctxCancel.customerId, ctxCancel.checkout.id);
    storeFixture.simulateCapture(pCancel!.providerPaymentId!);

    // Deliver two different capture events: must create only one refund.
    await paymentsService.recordAndProcessProviderEvent(
      storeFixture.createNormalizedEvent(
        pCancel!.providerPaymentId!,
        'payment_intent.succeeded',
        { providerEventId: 'evt_late_cancel_1' },
      ),
    );
    await paymentsService.recordAndProcessProviderEvent(
      storeFixture.createNormalizedEvent(
        pCancel!.providerPaymentId!,
        'payment_intent.succeeded',
        { providerEventId: 'evt_late_cancel_2' },
      ),
    );
    await reconciliationService.runSweep();

    expect(
      (await ordersFacade.readCheckoutDetail(db, ctxCancel.checkout.id))!
        .status,
    ).toBe('cancelled');
    expect(
      await inventoryService.read(
        ctxCancel.storeA.organizationId,
        ctxCancel.prodA.id,
      ),
    ).toMatchObject({ onHand: 6, reserved: 0, available: 6 });

    const cancelPay = await paymentsService.readCustomerPaymentByCheckout(
      ctxCancel.customerId,
      ctxCancel.checkout.id,
    );
    expect(cancelPay).toMatchObject({
      collectionStatus: 'captured',
      applicationStatus: 'rejected',
      rejectionReasonCode: 'checkout_cancelled',
      refund: {
        amountMinor: ctxCancel.checkout.totalAmountMinor,
        compensationReason: 'checkout_cancelled',
        status: 'succeeded',
      },
    });
    expect(storeFixture.createRefundCalls).toBe(1);

    // B. Capture arriving when deadline crosses while waiting on inventory row lock.
    const ctxLock = await seedMultiStorePendingCheckout({ ttlMs: 350 });
    await paymentsService.initiatePayment(
      ctxLock.customerId,
      ctxLock.checkout.id,
    );
    const [pLock] = await db
      .select()
      .from(payments)
      .where(eq(payments.checkoutId, ctxLock.checkout.id));

    storeFixture.simulateCapture(pLock!.providerPaymentId!);

    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        `SELECT product_id FROM inventory_items WHERE product_id = $1 FOR UPDATE`,
        [ctxLock.prodA.id],
      );

      const capturePromise = paymentsService.recordAndProcessProviderEvent(
        storeFixture.createNormalizedEvent(
          pLock!.providerPaymentId!,
          'payment_intent.succeeded',
        ),
      );

      await new Promise((resolve) => setTimeout(resolve, 450));
      await blocker.query('ROLLBACK');
      await capturePromise;
    } finally {
      blocker.release();
    }

    await reconciliationService.runSweep();

    const lockPay = await paymentsService.readCustomerPaymentByCheckout(
      ctxLock.customerId,
      ctxLock.checkout.id,
    );
    expect(lockPay).toMatchObject({
      collectionStatus: 'captured',
      applicationStatus: 'rejected',
      rejectionReasonCode: 'checkout_expired',
      refund: {
        status: 'succeeded',
        compensationReason: 'checkout_expired',
        amountMinor: ctxLock.checkout.totalAmountMinor,
      },
    });
    expect(
      (await ordersFacade.readCheckoutDetail(db, ctxLock.checkout.id))!.status,
    ).toBe('expired');
    expect(
      await inventoryService.read(
        ctxLock.storeA.organizationId,
        ctxLock.prodA.id,
      ),
    ).toMatchObject({ onHand: 6, reserved: 0, available: 6 });
  });

  it('rolls back inventory consumption on transient DB failure after confirm and retries reconciliation without refunding', async () => {
    const ctx = await seedMultiStorePendingCheckout();
    await paymentsService.initiatePayment(ctx.customerId, ctx.checkout.id);
    const [pRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.checkoutId, ctx.checkout.id));
    storeFixture.simulateCapture(pRow!.providerPaymentId!);

    const origUpdatePayment = paymentsRepo.updatePayment.bind(paymentsRepo);
    const spy = vi
      .spyOn(paymentsRepo, 'updatePayment')
      .mockImplementation(async (tx, id, patch) => {
        if (patch.applicationStatus === 'applied') {
          throw new Error(
            'Injected transient DB failure before applied commit',
          );
        }
        return origUpdatePayment(tx, id, patch);
      });

    try {
      await paymentsService.recordAndProcessProviderEvent(
        storeFixture.createNormalizedEvent(
          pRow!.providerPaymentId!,
          'payment_intent.succeeded',
        ),
      );
    } finally {
      spy.mockRestore();
    }

    // Failure rolled back confirmation and stock consumption; no false refund created.
    expect(
      (await ordersFacade.readCheckoutDetail(db, ctx.checkout.id))!.status,
    ).toBe('pending_payment');
    expect(
      await inventoryService.read(ctx.storeA.organizationId, ctx.prodA.id),
    ).toMatchObject({ onHand: 6, reserved: 2 });
    expect(
      await db.$count(paymentRefunds, eq(paymentRefunds.paymentId, pRow!.id)),
    ).toBe(0);

    // Reconciliation retries failed event cleanly to applied + confirmed after backoff elapses.
    await db
      .update(paymentProviderEvents)
      .set({ nextAttemptAt: new Date(Date.now() - 1000) })
      .where(
        eq(paymentProviderEvents.providerObjectId, pRow!.providerPaymentId!),
      );
    await reconciliationService.runSweep();
    expect(
      await paymentsService.readCustomerPaymentByCheckout(
        ctx.customerId,
        ctx.checkout.id,
      ),
    ).toMatchObject({
      collectionStatus: 'captured',
      applicationStatus: 'applied',
    });
    expect(
      (await ordersFacade.readCheckoutDetail(db, ctx.checkout.id))!.status,
    ).toBe('confirmed');
    expect(
      await inventoryService.read(ctx.storeA.organizationId, ctx.prodA.id),
    ).toMatchObject({ onHand: 4, reserved: 0 });
  });

  it('cancels provider intent asynchronously when local checkout cancels before capture', async () => {
    const ctx = await seedMultiStorePendingCheckout();
    await paymentsService.initiatePayment(ctx.customerId, ctx.checkout.id);
    const [pRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.checkoutId, ctx.checkout.id));

    await checkoutService.cancel(ctx.customerId, ctx.checkout.id);
    await db
      .update(payments)
      .set({ nextReconcileAt: new Date(Date.now() - 1000) })
      .where(eq(payments.id, pRow!.id));
    await reconciliationService.runSweep();

    expect(storeFixture.cancelIntentCalls).toBe(1);
    expect(
      storeFixture.requireIntent(pRow!.providerPaymentId!).collectionStatus,
    ).toBe('cancelled');
    expect(
      await paymentsService.readCustomerPaymentByCheckout(
        ctx.customerId,
        ctx.checkout.id,
      ),
    ).toMatchObject({
      collectionStatus: 'cancelled',
      applicationStatus: 'pending',
    });
  });

  it('reconciles capture if capture wins the race against checkout cancellation', async () => {
    const ctx = await seedMultiStorePendingCheckout();
    await paymentsService.initiatePayment(ctx.customerId, ctx.checkout.id);
    const [pRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.checkoutId, ctx.checkout.id));

    await checkoutService.cancel(ctx.customerId, ctx.checkout.id);
    // Provider captured silently before cancel webhook/worker arrives.
    storeFixture.simulateCapture(pRow!.providerPaymentId!);

    await db
      .update(payments)
      .set({ nextReconcileAt: new Date(Date.now() - 1000) })
      .where(eq(payments.id, pRow!.id));
    await reconciliationService.runSweep();

    const finalPay = await paymentsService.readCustomerPaymentByCheckout(
      ctx.customerId,
      ctx.checkout.id,
    );
    expect(finalPay).toMatchObject({
      collectionStatus: 'captured',
      applicationStatus: 'rejected',
      rejectionReasonCode: 'checkout_cancelled',
      refund: {
        status: 'succeeded',
        compensationReason: 'checkout_cancelled',
      },
    });
    const [checkoutRow] = await db
      .select({ status: checkouts.status })
      .from(checkouts)
      .where(eq(checkouts.id, ctx.checkout.id));
    expect(checkoutRow!.status).toBe('cancelled');
  });
});
