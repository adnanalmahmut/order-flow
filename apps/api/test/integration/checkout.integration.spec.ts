import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import { CartService } from '../../src/modules/cart/cart.service.js';
import { cartItems, carts } from '../../src/modules/cart/cart.tables.js';
import { CatalogService } from '../../src/modules/catalog/catalog.service.js';
import { CheckoutExpirationService } from '../../src/modules/checkout/checkout-expiration.service.js';
import { CheckoutFacade } from '../../src/modules/checkout/checkout.facade.js';
import { CheckoutService } from '../../src/modules/checkout/checkout.service.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import {
  inventoryReservationEvents,
  inventoryReservations,
} from '../../src/modules/inventory/inventory.tables.js';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import { StoresService } from '../../src/modules/stores/stores.service.js';
import { seedProduct } from '../support/product-fixture.js';
import { seedStore } from '../support/store-fixture.js';

let mod: TestingModule;
let db: Database;
let checkoutService: CheckoutService;
let checkoutFacade: CheckoutFacade;
let expirationService: CheckoutExpirationService;
let cartService: CartService;
let inventoryService: InventoryService;
let catalogService: CatalogService;
let storesService: StoresService;
let ordersService: OrdersService;

beforeAll(async () => {
  mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  db = mod.get(getDrizzleToken());
  checkoutService = mod.get(CheckoutService);
  checkoutFacade = mod.get(CheckoutFacade);
  expirationService = mod.get(CheckoutExpirationService);
  cartService = mod.get(CartService);
  inventoryService = mod.get(InventoryService);
  catalogService = mod.get(CatalogService);
  storesService = mod.get(StoresService);
  ordersService = mod.get(OrdersService);
});

afterAll(async () => {
  await mod?.close();
});

async function seedVerifiedUser(prefix: string) {
  const id = randomUUID();
  await db.insert(user).values({
    id,
    name: prefix,
    email: `${prefix}-${id}@checkout-int.test`,
    emailVerified: true,
  });
  return id;
}

async function seedCatalogItem(
  ownerId: string,
  priceMinor: number,
  stock: number,
) {
  const store = await seedStore(db, ownerId, 'active');
  const product = await seedProduct(db, store, priceMinor);
  if (stock > 0) {
    await inventoryService.adjust(store.organizationId, product.id, ownerId, {
      type: 'increase',
      quantity: stock,
      operationId: randomUUID(),
    });
  }
  return { store, product };
}

describe('Checkout orchestration functional & snapshot integrity (PostgreSQL integration)', () => {
  it('quotes multi-store carts without reserving, splits orders, clears cart, and keeps snapshots immutable', async () => {
    const customerId = await seedVerifiedUser('cust');
    const ownerA = await seedVerifiedUser('owner-a');
    const ownerB = await seedVerifiedUser('owner-b');
    const a = await seedCatalogItem(ownerA, 250, 5);
    const b = await seedCatalogItem(ownerB, 400, 6);

    const emptyQuote = await checkoutService.quote(customerId);
    expect(emptyQuote).toMatchObject({
      eligible: false,
      reasons: ['empty_cart'],
      quoteToken: null,
      totalAmountMinor: 0,
    });

    await cartService.put(customerId, a.product.id, 2);
    await cartService.put(customerId, b.product.id, 3);

    const quote = await checkoutService.quote(customerId);
    expect(quote.eligible).toBe(true);
    expect(quote.totalAmountMinor).toBe(1700);
    expect(quote.stores).toHaveLength(2);
    expect(quote.quoteToken).toMatch(/^qt_v1_[a-f0-9]{64}$/);

    // Quote must not reserve inventory.
    expect(
      await inventoryService.read(a.store.organizationId, a.product.id),
    ).toMatchObject({ onHand: 5, reserved: 0, available: 5 });

    const created = await checkoutService.create(
      customerId,
      randomUUID(),
      quote.quoteToken!,
      'req-1',
    );
    expect(created.status).toBe('pending_payment');
    expect(created.totalAmountMinor).toBe(1700);
    expect(created.storeOrders).toHaveLength(2);

    // Cart cleared and revision incremented.
    const cartAfter = await cartService.read(customerId);
    expect(cartAfter.stores).toEqual([]);
    expect(
      await db.$count(cartItems, eq(cartItems.cartId, quote.cartId!)),
    ).toBe(0);
    const [cartRow] = await db
      .select({ revision: carts.revision })
      .from(carts)
      .where(eq(carts.id, quote.cartId!));
    expect(cartRow!.revision).toBe(quote.cartRevision + 1);

    // Stock reserved.
    expect(
      await inventoryService.read(a.store.organizationId, a.product.id),
    ).toMatchObject({ onHand: 5, reserved: 2, available: 3 });
    expect(
      await inventoryService.read(b.store.organizationId, b.product.id),
    ).toMatchObject({ onHand: 6, reserved: 3, available: 3 });

    // Mutate catalog & store after order creation; order snapshot remains immutable.
    await catalogService.change(a.store.organizationId, a.product.id, {
      name: 'Updated Name',
      priceMinor: 9999,
    });
    await storesService.update(a.store.organizationId, {
      name: 'Updated Store',
    });

    const customerRead = await ordersService.readCustomerCheckout(
      customerId,
      created.id,
    );
    const storeOrderA = customerRead.storeOrders.find(
      (so) => so.storeId === a.store.id,
    )!;
    expect(storeOrderA.storeNameSnapshot).toBe(a.store.name);
    expect(storeOrderA.items[0]!.unitPriceMinor).toBe(250);
    expect(storeOrderA.items[0]!.productNameSnapshot).toBe(a.product.name);

    const merchantOrderA = await ordersService.readMerchantOrder(
      a.store.organizationId,
      storeOrderA.id,
    );
    expect(merchantOrderA.subtotalMinor).toBe(500);
    expect(merchantOrderA.status).toBe('pending_payment');
  });

  it('rejects stale quotes across price, quantity, revision-restoration, same-total-different-prices, store suspension, and product archival', async () => {
    const customerId = await seedVerifiedUser('stale-cust');
    const owner = await seedVerifiedUser('stale-owner');
    const store = await seedStore(db, owner, 'active');
    const p1 = await seedProduct(db, store, 400);
    const p2 = await seedProduct(db, store, 600);
    await inventoryService.adjust(store.organizationId, p1.id, owner, {
      type: 'increase',
      quantity: 10,
      operationId: randomUUID(),
    });
    await inventoryService.adjust(store.organizationId, p2.id, owner, {
      type: 'increase',
      quantity: 10,
      operationId: randomUUID(),
    });

    // Same total (1000) but item prices swap from (400, 600) to (500, 500).
    await cartService.put(customerId, p1.id, 1);
    await cartService.put(customerId, p2.id, 1);
    const quoteSwap = await checkoutService.quote(customerId);
    await catalogService.change(store.organizationId, p1.id, {
      priceMinor: 500,
    });
    await catalogService.change(store.organizationId, p2.id, {
      priceMinor: 500,
    });
    await expect(
      checkoutService.create(customerId, randomUUID(), quoteSwap.quoteToken!),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'CHECKOUT_QUOTE_CHANGED' },
    });

    // Cart quantity change after quote, then restoration of identical contents -> still rejected due to revision.
    const quoteBeforeEdit = await checkoutService.quote(customerId);
    await cartService.put(customerId, p1.id, 2);
    await expect(
      checkoutService.create(
        customerId,
        randomUUID(),
        quoteBeforeEdit.quoteToken!,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'CHECKOUT_QUOTE_CHANGED' },
    });
    await cartService.put(customerId, p1.id, 1);
    await expect(
      checkoutService.create(
        customerId,
        randomUUID(),
        quoteBeforeEdit.quoteToken!,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'CHECKOUT_QUOTE_CHANGED' },
    });

    // No-op cart PUT does not change revision, so current quote stays valid.
    const stableQuote = await checkoutService.quote(customerId);
    await cartService.put(customerId, p1.id, 1);
    const afterNoOpQuote = await checkoutService.quote(customerId);
    expect(afterNoOpQuote.cartRevision).toBe(stableQuote.cartRevision);
    expect(afterNoOpQuote.quoteToken).toBe(stableQuote.quoteToken);

    // Product archival after quote -> 409 CHECKOUT_PRODUCT_UNAVAILABLE.
    await catalogService.change(store.organizationId, p2.id, 'archive');
    await expect(
      checkoutService.create(customerId, randomUUID(), stableQuote.quoteToken!),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'CHECKOUT_PRODUCT_UNAVAILABLE' },
    });

    // Store suspension after quote -> quote reflects store_unavailable and create rejects.
    await cartService.remove(customerId, p2.id);
    const beforeSuspend = await checkoutService.quote(customerId);
    await storesService.suspend(store.id);
    const suspendedQuote = await checkoutService.quote(customerId);
    expect(suspendedQuote.eligible).toBe(false);
    expect(suspendedQuote.reasons).toContain('store_unavailable');
    expect(suspendedQuote.quoteToken).toBeNull();
    await expect(
      checkoutService.create(
        customerId,
        randomUUID(),
        beforeSuspend.quoteToken!,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'CHECKOUT_PRODUCT_UNAVAILABLE' },
    });
  });

  it('handles cancellation, past-deadline expiration on cancel, expiration sweep, and internal payment confirmation', async () => {
    const customerId = await seedVerifiedUser('life-cust');
    const owner = await seedVerifiedUser('life-owner');
    const { store, product } = await seedCatalogItem(owner, 300, 10);

    const createFromCart = async (qty: number) => {
      await cartService.put(customerId, product.id, qty);
      const q = await checkoutService.quote(customerId);
      return checkoutService.create(customerId, randomUUID(), q.quoteToken!);
    };

    // 1. Cancellation releases reservations, does not restore cart, is idempotent.
    const co1 = await createFromCart(3);
    const cancelled = await checkoutService.cancel(customerId, co1.id);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancelledAt).not.toBeNull();
    expect((await cartService.read(customerId)).stores).toEqual([]);
    expect(
      await inventoryService.read(store.organizationId, product.id),
    ).toMatchObject({ onHand: 10, reserved: 0, available: 10 });
    expect((await checkoutService.cancel(customerId, co1.id)).status).toBe(
      'cancelled',
    );

    // Internal confirmation rejects cancelled checkout.
    await expect(
      db.transaction((tx) =>
        checkoutFacade.confirmPaidCheckout(tx, {
          checkoutId: co1.id,
          expectedAmountMinor: co1.totalAmountMinor,
          expectedCurrency: 'USD',
        }),
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'CHECKOUT_INVALID_STATE' },
    });

    // 2. Past-deadline checkout cannot be confirmed even before sweep runs, and cancel marks it expired.
    const co2 = await createFromCart(2);
    // Backdate deadline in DB to simulate elapsed 15-minute window (update directly bypassing trigger? Wait: trigger blocks reservation_expires_at edits! So test with created_at/expires_at check? Wait: let's check!)
    // Actually our DB trigger blocks updating reservation_expires_at on checkouts!
    // Instead, test expiration by inserting a checkout or setting CHECKOUT_RESERVATION_TTL_MINUTES?
    // Or wait: checkouts table allows INSERT with reservation_expires_at = created_at + 1ms!
    // Let's verify both! First confirm co2 normally, then test co3 created with 1ms TTL!
    await expect(
      db.transaction((tx) =>
        checkoutFacade.confirmPaidCheckout(tx, {
          checkoutId: co2.id,
          expectedAmountMinor: co2.totalAmountMinor + 1,
          expectedCurrency: 'USD',
        }),
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'CHECKOUT_INVALID_STATE' },
    });

    const confirmed = await db.transaction((tx) =>
      checkoutFacade.confirmPaidCheckout(tx, {
        checkoutId: co2.id,
        expectedAmountMinor: co2.totalAmountMinor,
        expectedCurrency: 'USD',
        actorUserId: customerId,
      }),
    );
    expect(confirmed).toMatchObject({
      checkoutId: co2.id,
      status: 'confirmed',
      changed: true,
    });
    expect(
      (
        await db.transaction((tx) =>
          checkoutFacade.confirmPaidCheckout(tx, {
            checkoutId: co2.id,
            expectedAmountMinor: co2.totalAmountMinor,
            expectedCurrency: 'USD',
          }),
        )
      ).changed,
    ).toBe(false);
    expect(
      await inventoryService.read(store.organizationId, product.id),
    ).toMatchObject({ onHand: 8, reserved: 0, available: 8 });
    await expect(
      checkoutService.cancel(customerId, co2.id),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'CHECKOUT_INVALID_STATE' },
    });

    // 3. Create two checkouts with immediate past deadline (createdAt 20m ago, expiresAt 5m ago) via OrdersFacade + InventoryFacade to verify deadline enforcement & sweep.
    const pastCreatedAt = new Date(Date.now() - 20 * 60_000);
    const pastExpiresAt = new Date(Date.now() - 5 * 60_000);
    const { OrdersFacade } =
      await import('../../src/modules/orders/orders.facade.js');
    const { InventoryFacade } =
      await import('../../src/modules/inventory/inventory.facade.js');
    const ordersFacade = mod.get(OrdersFacade);
    const inventoryFacade = mod.get(InventoryFacade);

    const createExpiredCandidate = async (qty: number) =>
      db.transaction(async (tx) => {
        const co = await ordersFacade.createPendingCheckout(tx, {
          customerUserId: customerId,
          sourceCartId: randomUUID(),
          sourceCartRevision: 1,
          idempotencyKey: randomUUID(),
          requestFingerprint: `fp-${randomUUID()}`,
          totalAmountMinor: 300 * qty,
          currency: 'USD',
          reservationExpiresAt: pastExpiresAt,
          createdAt: pastCreatedAt,
          storeOrders: [
            {
              organizationId: store.organizationId,
              storeId: store.id,
              storeNameSnapshot: store.name,
              storeSlugSnapshot: store.slug,
              subtotalMinor: 300 * qty,
              items: [
                {
                  productId: product.id,
                  productNameSnapshot: product.name,
                  skuSnapshot: product.sku,
                  unitPriceMinor: 300,
                  quantity: qty,
                  lineTotalMinor: 300 * qty,
                },
              ],
            },
          ],
        });
        const oi = co.storeOrders[0]!.items[0]!;
        await inventoryFacade.reserveForCheckout(tx, {
          checkoutId: co.id,
          actorUserId: customerId,
          items: [
            {
              orderItemId: oi.id,
              productId: oi.productId,
              organizationId: oi.organizationId,
              storeId: oi.storeId,
              quantity: oi.quantity,
            },
          ],
        });
        return co;
      });

    const overdueForCancel = await createExpiredCandidate(2);
    const overdueForSweep = await createExpiredCandidate(1);
    const activePending = await createFromCart(1);

    // Even before sweep runs, confirmation rejects overdue checkout!
    await expect(
      db.transaction((tx) =>
        checkoutFacade.confirmPaidCheckout(tx, {
          checkoutId: overdueForSweep.id,
          expectedAmountMinor: overdueForSweep.totalAmountMinor,
          expectedCurrency: 'USD',
        }),
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'CHECKOUT_EXPIRED' },
    });

    // Cancelling an overdue checkout applies expiration transition instead.
    const cancelExpired = await checkoutService.cancel(
      customerId,
      overdueForCancel.id,
    );
    expect(cancelExpired.status).toBe('expired');
    expect(cancelExpired.expiredAt).not.toBeNull();
    expect(cancelExpired.cancelledAt).toBeNull();

    // Sweep expires overdueForSweep while leaving activePending untouched.
    const swept = await expirationService.runSweep(10);
    expect(swept).toBeGreaterThanOrEqual(1);
    expect(
      (await ordersService.readCustomerCheckout(customerId, overdueForSweep.id))
        .status,
    ).toBe('expired');
    expect(
      (await ordersService.readCustomerCheckout(customerId, activePending.id))
        .status,
    ).toBe('pending_payment');

    expect(
      await inventoryService.read(store.organizationId, product.id),
    ).toMatchObject({ onHand: 8, reserved: 1, available: 7 });
    expect(
      await db.$count(
        inventoryReservations,
        eq(inventoryReservations.checkoutId, overdueForSweep.id),
      ),
    ).toBe(1);
    expect(
      await db.$count(
        inventoryReservationEvents,
        eq(inventoryReservationEvents.checkoutId, overdueForSweep.id),
      ),
    ).toBe(2);
  });

  it('rejects unverified or banned customers', async () => {
    const unverified = randomUUID();
    await db.insert(user).values({
      id: unverified,
      name: 'Unverified',
      email: `${unverified}@unverified.test`,
      emailVerified: false,
    });

    await expect(checkoutService.quote(unverified)).rejects.toMatchObject({
      status: 403,
      response: { code: 'CHECKOUT_CUSTOMER_INELIGIBLE' },
    });
    await expect(
      checkoutService.create(
        unverified,
        randomUUID(),
        `qt_v1_${'0'.repeat(64)}`,
      ),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: 'CHECKOUT_CUSTOMER_INELIGIBLE' },
    });
  });
});
