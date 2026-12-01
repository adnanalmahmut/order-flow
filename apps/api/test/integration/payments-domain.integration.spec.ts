import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import { OrdersFacade } from '../../src/modules/orders/orders.facade.js';
import {
  paymentGatewayOperations,
  paymentProviderEvents,
  paymentRefunds,
  payments,
} from '../../src/modules/payments/payments.tables.js';
import { seedProduct } from '../support/product-fixture.js';
import { seedStore } from '../support/store-fixture.js';

let mod: TestingModule;
let db: Database;
let ordersFacade: OrdersFacade;
let inventoryService: InventoryService;

beforeAll(async () => {
  mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  db = mod.get(getDrizzleToken());
  ordersFacade = mod.get(OrdersFacade);
  inventoryService = mod.get(InventoryService);
});

afterAll(async () => {
  await mod?.close();
});

async function seedUser(prefix: string) {
  const id = randomUUID();
  await db.insert(user).values({
    id,
    name: prefix,
    email: `${prefix}-${id}@payments-domain.test`,
    emailVerified: true,
  });
  return id;
}

async function seedPendingCheckout(
  customerUserId: string,
  unitPriceMinor = 1500,
) {
  const ownerId = await seedUser('owner');
  const store = await seedStore(db, ownerId, 'active');
  const product = await seedProduct(db, store, unitPriceMinor);
  await inventoryService.adjust(store.organizationId, product.id, ownerId, {
    type: 'increase',
    quantity: 5,
    operationId: randomUUID(),
  });

  return db.transaction(async (tx) => {
    const dbNow = await ordersFacade.readDatabaseTime(tx);
    return ordersFacade.createPendingCheckout(tx, {
      customerUserId,
      sourceCartId: randomUUID(),
      sourceCartRevision: 1,
      idempotencyKey: randomUUID(),
      requestFingerprint: `fp-${randomUUID()}`,
      totalAmountMinor: unitPriceMinor,
      currency: 'USD',
      reservationExpiresAt: new Date(dbNow.getTime() + 15 * 60_000),
      createdAt: dbNow,
      storeOrders: [
        {
          organizationId: store.organizationId,
          storeId: store.id,
          storeNameSnapshot: store.name,
          storeSlugSnapshot: store.slug,
          subtotalMinor: unitPriceMinor,
          items: [
            {
              productId: product.id,
              productNameSnapshot: product.name,
              skuSnapshot: product.sku,
              unitPriceMinor,
              quantity: 1,
              lineTotalMinor: unitPriceMinor,
            },
          ],
        },
      ],
    });
  });
}

describe('Payments domain database constraints & triggers (PostgreSQL integration)', () => {
  it('enforces one payment per checkout, matching checkout identity/amount/currency, scoped provider IDs, and monetary bounds', async () => {
    const customerA = await seedUser('pay-cust-a');
    const customerB = await seedUser('pay-cust-b');
    const co1 = await seedPendingCheckout(customerA, 1500);
    const co2 = await seedPendingCheckout(customerA, 2200);
    const coTooSmall = await seedPendingCheckout(customerA, 49);
    const coTooLarge = await seedPendingCheckout(customerA, 100_000_000);

    // Rejects wrong customer or wrong amount via composite payment_checkout_fk.
    await expect(
      db.insert(payments).values({
        id: randomUUID(),
        checkoutId: co1.id,
        customerUserId: customerB,
        provider: 'simulated',
        providerScope: 'sim_default',
        expectedAmountMinor: 1500,
        currency: 'USD',
      }),
    ).rejects.toMatchObject({ cause: { code: '23503' } });

    await expect(
      db.insert(payments).values({
        id: randomUUID(),
        checkoutId: co1.id,
        customerUserId: customerA,
        provider: 'simulated',
        providerScope: 'sim_default',
        expectedAmountMinor: 1501,
        currency: 'USD',
      }),
    ).rejects.toMatchObject({ cause: { code: '23503' } });

    // Rejects unsupported minor-unit range [50, 99_999_999] even if checkout exists.
    await expect(
      db.insert(payments).values({
        id: randomUUID(),
        checkoutId: coTooSmall.id,
        customerUserId: customerA,
        provider: 'simulated',
        providerScope: 'sim_default',
        expectedAmountMinor: 49,
        currency: 'USD',
      }),
    ).rejects.toMatchObject({ cause: { code: '23514' } });

    await expect(
      db.insert(payments).values({
        id: randomUUID(),
        checkoutId: coTooLarge.id,
        customerUserId: customerA,
        provider: 'simulated',
        providerScope: 'sim_default',
        expectedAmountMinor: 100_000_000,
        currency: 'USD',
      }),
    ).rejects.toMatchObject({ cause: { code: '23514' } });

    const payment1Id = randomUUID();
    await db.insert(payments).values({
      id: payment1Id,
      checkoutId: co1.id,
      customerUserId: customerA,
      provider: 'stripe_test',
      providerScope: 'acct_test_1',
      providerPaymentId: 'pi_shared_1',
      expectedAmountMinor: 1500,
      currency: 'USD',
      collectionStatus: 'awaiting_payment',
    });

    // At most one payment per checkout.
    await expect(
      db.insert(payments).values({
        id: randomUUID(),
        checkoutId: co1.id,
        customerUserId: customerA,
        provider: 'stripe_test',
        providerScope: 'acct_test_1',
        expectedAmountMinor: 1500,
        currency: 'USD',
      }),
    ).rejects.toMatchObject({ cause: { code: '23505' } });

    // Duplicate providerPaymentId within same provider + scope fails.
    await expect(
      db.insert(payments).values({
        id: randomUUID(),
        checkoutId: co2.id,
        customerUserId: customerA,
        provider: 'stripe_test',
        providerScope: 'acct_test_1',
        providerPaymentId: 'pi_shared_1',
        expectedAmountMinor: 2200,
        currency: 'USD',
        collectionStatus: 'awaiting_payment',
      }),
    ).rejects.toMatchObject({ cause: { code: '23505' } });

    // Same providerPaymentId under another providerScope is isolated and allowed.
    await db.insert(payments).values({
      id: randomUUID(),
      checkoutId: co2.id,
      customerUserId: customerA,
      provider: 'stripe_test',
      providerScope: 'acct_test_2',
      providerPaymentId: 'pi_shared_1',
      expectedAmountMinor: 2200,
      currency: 'USD',
      collectionStatus: 'awaiting_payment',
    });

    // Restrictive FK preserves customer financial history.
    await expect(
      db.delete(user).where(eq(user.id, customerA)),
    ).rejects.toMatchObject({ cause: { code: '23503' } });

    await expect(
      db.delete(payments).where(eq(payments.id, payment1Id)),
    ).rejects.toMatchObject({ cause: { code: '23514' } });
  });

  it('enforces payment capture, application, refund, operation, and event immutability and transitions', async () => {
    const customerId = await seedUser('lifecycle-cust');
    const co = await seedPendingCheckout(customerId, 2500);
    const paymentId = randomUUID();
    const now = new Date();

    await db.insert(payments).values({
      id: paymentId,
      checkoutId: co.id,
      customerUserId: customerId,
      provider: 'simulated',
      providerScope: 'sim_default',
      expectedAmountMinor: 2500,
      currency: 'USD',
      collectionStatus: 'provisioning',
    });

    // Cannot apply before capture.
    await expect(
      db
        .update(payments)
        .set({ applicationStatus: 'applied', appliedAt: now })
        .where(eq(payments.id, paymentId)),
    ).rejects.toMatchObject({ cause: { code: '23514' } });

    // Assign providerPaymentId and advance to awaiting_payment.
    await db
      .update(payments)
      .set({
        providerPaymentId: 'pi_sim_life_1',
        collectionStatus: 'awaiting_payment',
        reconcileFenceToken: 1,
      })
      .where(eq(payments.id, paymentId));

    // Provider scope and assigned providerPaymentId are immutable.
    await expect(
      db
        .update(payments)
        .set({ providerScope: 'other_scope' })
        .where(eq(payments.id, paymentId)),
    ).rejects.toMatchObject({ cause: { code: '23514' } });
    await expect(
      db
        .update(payments)
        .set({ providerPaymentId: 'pi_sim_life_2' })
        .where(eq(payments.id, paymentId)),
    ).rejects.toMatchObject({ cause: { code: '23514' } });

    // Cannot regress to provisioning or decrement fence token.
    await expect(
      db
        .update(payments)
        .set({ collectionStatus: 'provisioning' })
        .where(eq(payments.id, paymentId)),
    ).rejects.toMatchObject({ cause: { code: '23514' } });
    await expect(
      db
        .update(payments)
        .set({ reconcileFenceToken: 0 })
        .where(eq(payments.id, paymentId)),
    ).rejects.toMatchObject({ cause: { code: '23514' } });

    // Capture full amount then reject for late expiration compensation.
    await db
      .update(payments)
      .set({
        collectionStatus: 'captured',
        capturedAmountMinor: 2500,
        capturedAt: now,
      })
      .where(eq(payments.id, paymentId));

    // Terminal captured state cannot change or transition to cancelled.
    await expect(
      db
        .update(payments)
        .set({ collectionStatus: 'cancelled', cancelledAt: new Date() })
        .where(eq(payments.id, paymentId)),
    ).rejects.toMatchObject({ cause: { code: '23514' } });

    await db
      .update(payments)
      .set({
        applicationStatus: 'rejected',
        rejectionReasonCode: 'checkout_expired',
      })
      .where(eq(payments.id, paymentId));

    // Terminal application status cannot change.
    await expect(
      db
        .update(payments)
        .set({
          applicationStatus: 'applied',
          appliedAt: new Date(),
          rejectionReasonCode: null,
        })
        .where(eq(payments.id, paymentId)),
    ).rejects.toMatchObject({ cause: { code: '23514' } });

    // Compensating refund amount must match payment expectedAmountMinor exactly.
    const refundId = randomUUID();
    await expect(
      db.insert(paymentRefunds).values({
        id: refundId,
        paymentId,
        provider: 'simulated',
        providerScope: 'sim_default',
        amountMinor: 2499,
        currency: 'USD',
        compensationReason: 'checkout_expired',
      }),
    ).rejects.toMatchObject({ cause: { code: '23503' } });

    await db.insert(paymentRefunds).values({
      id: refundId,
      paymentId,
      provider: 'simulated',
      providerScope: 'sim_default',
      amountMinor: 2500,
      currency: 'USD',
      compensationReason: 'checkout_expired',
      status: 'requested',
    });

    // Only one compensating refund per payment.
    await expect(
      db.insert(paymentRefunds).values({
        id: randomUUID(),
        paymentId,
        provider: 'simulated',
        providerScope: 'sim_default',
        amountMinor: 2500,
        currency: 'USD',
        compensationReason: 'checkout_expired',
      }),
    ).rejects.toMatchObject({ cause: { code: '23505' } });

    // Succeed refund then verify terminal immutability + no delete.
    await db
      .update(paymentRefunds)
      .set({
        status: 'succeeded',
        providerRefundId: 're_sim_1',
        succeededAt: now,
      })
      .where(eq(paymentRefunds.id, refundId));

    await expect(
      db
        .update(paymentRefunds)
        .set({ status: 'failed', failureCode: 'late_error' })
        .where(eq(paymentRefunds.id, refundId)),
    ).rejects.toMatchObject({ cause: { code: '23514' } });

    await expect(
      db.delete(paymentRefunds).where(eq(paymentRefunds.id, refundId)),
    ).rejects.toMatchObject({ cause: { code: '23514' } });

    // Gateway operation uniqueness, refund FK link, and immutability.
    const opId = randomUUID();
    await expect(
      db.insert(paymentGatewayOperations).values({
        id: randomUUID(),
        paymentId,
        operationType: 'create_intent',
        refundId, // invalid for non-refund op
        idempotencyKey: `idem-${randomUUID()}`,
        requestFingerprint: 'fp-1',
      }),
    ).rejects.toMatchObject({ cause: { code: '23514' } });

    const idemKey = `idem-${randomUUID()}`;
    await db.insert(paymentGatewayOperations).values({
      id: opId,
      paymentId,
      operationType: 'create_compensating_refund',
      refundId,
      idempotencyKey: idemKey,
      requestFingerprint: 'fp-refund-1',
      status: 'in_progress',
      attemptCount: 1,
      firstAttemptAt: now,
      fenceToken: 1,
    });

    await expect(
      db.insert(paymentGatewayOperations).values({
        id: randomUUID(),
        paymentId,
        operationType: 'create_compensating_refund',
        refundId,
        idempotencyKey: `idem-${randomUUID()}`,
        requestFingerprint: 'fp-refund-1',
      }),
    ).rejects.toMatchObject({ cause: { code: '23505' } });

    await expect(
      db.insert(paymentGatewayOperations).values({
        id: randomUUID(),
        paymentId,
        operationType: 'cancel_intent',
        refundId: null,
        idempotencyKey: idemKey, // duplicate key
        requestFingerprint: 'fp-cancel-1',
      }),
    ).rejects.toMatchObject({ cause: { code: '23505' } });

    await db
      .update(paymentGatewayOperations)
      .set({ status: 'succeeded' })
      .where(eq(paymentGatewayOperations.id, opId));

    await expect(
      db
        .update(paymentGatewayOperations)
        .set({ status: 'uncertain' })
        .where(eq(paymentGatewayOperations.id, opId)),
    ).rejects.toMatchObject({ cause: { code: '23514' } });

    // Provider event retention before payment link, deduplication, and terminal immutability.
    const earlyEventId = randomUUID();
    await db.insert(paymentProviderEvents).values({
      id: earlyEventId,
      provider: 'simulated',
      providerScope: 'sim_default',
      providerEventId: 'evt_early_1',
      eventType: 'payment_intent.succeeded',
      providerObjectType: 'payment_intent',
      providerObjectId: 'pi_sim_life_1',
      paymentId: null,
      correlationCheckoutId: co.id,
      processingStatus: 'received',
    });

    await expect(
      db.insert(paymentProviderEvents).values({
        id: randomUUID(),
        provider: 'simulated',
        providerScope: 'sim_default',
        providerEventId: 'evt_early_1',
        eventType: 'payment_intent.succeeded',
        providerObjectType: 'payment_intent',
        providerObjectId: 'pi_sim_life_1',
      }),
    ).rejects.toMatchObject({ cause: { code: '23505' } });

    await db
      .update(paymentProviderEvents)
      .set({ paymentId, processingStatus: 'processed', processedAt: now })
      .where(eq(paymentProviderEvents.id, earlyEventId));

    await expect(
      db
        .update(paymentProviderEvents)
        .set({ processingStatus: 'failed', processedAt: null })
        .where(eq(paymentProviderEvents.id, earlyEventId)),
    ).rejects.toMatchObject({ cause: { code: '23514' } });

    await expect(
      db
        .delete(paymentProviderEvents)
        .where(eq(paymentProviderEvents.id, earlyEventId)),
    ).rejects.toMatchObject({ cause: { code: '23514' } });
  });
});
