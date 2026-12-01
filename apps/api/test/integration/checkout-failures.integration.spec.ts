import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import { CartRepository } from '../../src/modules/cart/cart.repository.js';
import { CartService } from '../../src/modules/cart/cart.service.js';
import { cartItems, carts } from '../../src/modules/cart/cart.tables.js';
import { CheckoutService } from '../../src/modules/checkout/checkout.service.js';
import { InventoryRepository } from '../../src/modules/inventory/inventory.repository.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import {
  inventoryReservationEvents,
  inventoryReservations,
} from '../../src/modules/inventory/inventory.tables.js';
import { OrdersRepository } from '../../src/modules/orders/orders.repository.js';
import {
  checkouts,
  orderItems,
  storeOrders,
} from '../../src/modules/orders/orders.tables.js';
import { seedProduct } from '../support/product-fixture.js';
import { seedStore } from '../support/store-fixture.js';

let mod: TestingModule;
let db: Database;
let checkoutService: CheckoutService;
let cartService: CartService;
let inventoryService: InventoryService;

beforeAll(async () => {
  mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  db = mod.get(getDrizzleToken());
  checkoutService = mod.get(CheckoutService);
  cartService = mod.get(CartService);
  inventoryService = mod.get(InventoryService);
});

afterAll(async () => {
  await mod?.close();
});

async function seedVerifiedUser(prefix: string) {
  const id = randomUUID();
  await db.insert(user).values({
    id,
    name: prefix,
    email: `${prefix}-${id}@fail-checkout.test`,
    emailVerified: true,
  });
  return id;
}

describe('Checkout failure injection atomicity (PostgreSQL integration)', () => {
  async function setupTwoStoreCart() {
    const customerId = await seedVerifiedUser('cust');
    const ownerA = await seedVerifiedUser('owner-a');
    const ownerB = await seedVerifiedUser('owner-b');
    const storeA = await seedStore(db, ownerA, 'active');
    const storeB = await seedStore(db, ownerB, 'active');
    const prodA = await seedProduct(db, storeA, 300);
    const prodB = await seedProduct(db, storeB, 400);

    await inventoryService.adjust(storeA.organizationId, prodA.id, ownerA, {
      type: 'increase',
      quantity: 5,
      operationId: randomUUID(),
    });
    await inventoryService.adjust(storeB.organizationId, prodB.id, ownerB, {
      type: 'increase',
      quantity: 5,
      operationId: randomUUID(),
    });

    await cartService.put(customerId, prodA.id, 2);
    await cartService.put(customerId, prodB.id, 1);
    const quote = await checkoutService.quote(customerId);
    expect(quote.eligible).toBe(true);
    expect(quote.quoteToken).toBeTruthy();

    return { customerId, ownerA, ownerB, storeA, storeB, prodA, prodB, quote };
  }

  async function assertConsistentUntouchedState(ctx: {
    customerId: string;
    storeA: { organizationId: string };
    storeB: { organizationId: string };
    prodA: { id: string };
    prodB: { id: string };
    quote: { cartId: string | null; cartRevision: number };
  }) {
    expect(
      await db.$count(checkouts, eq(checkouts.customerUserId, ctx.customerId)),
    ).toBe(0);
    expect(
      await db.$count(
        storeOrders,
        eq(storeOrders.organizationId, ctx.storeA.organizationId),
      ),
    ).toBe(0);
    expect(
      await db.$count(
        orderItems,
        eq(orderItems.organizationId, ctx.storeA.organizationId),
      ),
    ).toBe(0);
    expect(
      await db.$count(
        inventoryReservations,
        eq(inventoryReservations.productId, ctx.prodA.id),
      ),
    ).toBe(0);
    expect(
      await db.$count(
        inventoryReservationEvents,
        eq(inventoryReservationEvents.productId, ctx.prodA.id),
      ),
    ).toBe(0);

    expect(
      await inventoryService.read(ctx.storeA.organizationId, ctx.prodA.id),
    ).toMatchObject({ onHand: 5, reserved: 0, available: 5, version: 1 });
    expect(
      await inventoryService.read(ctx.storeB.organizationId, ctx.prodB.id),
    ).toMatchObject({ onHand: 5, reserved: 0, available: 5, version: 1 });

    expect(
      await db.$count(cartItems, eq(cartItems.cartId, ctx.quote.cartId!)),
    ).toBe(2);
    const [cartRow] = await db
      .select({ revision: carts.revision })
      .from(carts)
      .where(eq(carts.id, ctx.quote.cartId!));
    expect(cartRow!.revision).toBe(ctx.quote.cartRevision);
  }

  it('rolls back cleanly on failure after parent checkout insert / store order insert', async () => {
    const ctx = await setupTwoStoreCart();
    const ordersRepo = mod.get(OrdersRepository);
    const origInsert = ordersRepo.insertPendingCheckout.bind(ordersRepo);

    const spy = vi
      .spyOn(ordersRepo, 'insertPendingCheckout')
      .mockImplementationOnce(async (tx, input) => {
        await origInsert(tx, input);
        throw new Error(
          'Injected failure after checkout and store orders insert',
        );
      });

    try {
      await expect(
        checkoutService.create(
          ctx.customerId,
          randomUUID(),
          ctx.quote.quoteToken!,
        ),
      ).rejects.toThrow(
        'Injected failure after checkout and store orders insert',
      );
    } finally {
      spy.mockRestore();
    }

    await assertConsistentUntouchedState(ctx);
  });

  it('rolls back cleanly on failure after the first successful reservation (insufficient stock on 2nd item)', async () => {
    const ctx = await setupTwoStoreCart();
    // Decrease prodB so reservation fails on the second product after prodA checks.
    await inventoryService.adjust(
      ctx.storeB.organizationId,
      ctx.prodB.id,
      ctx.ownerB,
      { type: 'decrease', quantity: 5, operationId: randomUUID() },
    );

    await expect(
      checkoutService.create(
        ctx.customerId,
        randomUUID(),
        ctx.quote.quoteToken!,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'CHECKOUT_INSUFFICIENT_STOCK' },
    });

    expect(
      await db.$count(checkouts, eq(checkouts.customerUserId, ctx.customerId)),
    ).toBe(0);
    expect(
      await inventoryService.read(ctx.storeA.organizationId, ctx.prodA.id),
    ).toMatchObject({ onHand: 5, reserved: 0, available: 5, version: 1 });
    expect(
      await db.$count(cartItems, eq(cartItems.cartId, ctx.quote.cartId!)),
    ).toBe(2);
  });

  it('rolls back cleanly on failure after reservation / before clearing cart', async () => {
    const ctx = await setupTwoStoreCart();
    const invRepo = mod.get(InventoryRepository);
    const origReserve = invRepo.reserveForCheckout.bind(invRepo);

    const spy = vi
      .spyOn(invRepo, 'reserveForCheckout')
      .mockImplementationOnce(async (tx, input) => {
        await origReserve(tx, input);
        throw new Error(
          'Injected failure after reservations before clearing cart',
        );
      });

    try {
      await expect(
        checkoutService.create(
          ctx.customerId,
          randomUUID(),
          ctx.quote.quoteToken!,
        ),
      ).rejects.toThrow(
        'Injected failure after reservations before clearing cart',
      );
    } finally {
      spy.mockRestore();
    }

    await assertConsistentUntouchedState(ctx);
  });

  it('rolls back cleanly on failure after clearing cart before transaction commit', async () => {
    const ctx = await setupTwoStoreCart();
    const cartRepo = mod.get(CartRepository);
    const origClear = cartRepo.clearLockedCart.bind(cartRepo);

    const spy = vi
      .spyOn(cartRepo, 'clearLockedCart')
      .mockImplementationOnce(async (tx, cartId) => {
        await origClear(tx, cartId);
        throw new Error('Injected failure after cart clear before commit');
      });

    try {
      await expect(
        checkoutService.create(
          ctx.customerId,
          randomUUID(),
          ctx.quote.quoteToken!,
        ),
      ).rejects.toThrow('Injected failure after cart clear before commit');
    } finally {
      spy.mockRestore();
    }

    await assertConsistentUntouchedState(ctx);
  });
});
