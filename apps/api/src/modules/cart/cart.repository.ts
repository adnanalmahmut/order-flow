import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq, lt, sql } from 'drizzle-orm';
import type {
  Database,
  DatabaseExecutor,
  DatabaseTransaction,
} from '../../infrastructure/database/database.types.js';
import type { CartSnapshot } from './cart.contract.js';
import { carts, cartItems } from './cart.tables.js';

const MAX_CART_REVISION = 2147483647;

@Injectable()
export class CartRepository {
  constructor(@InjectDrizzle() private readonly db: Database) {}

  withCart<T>(
    userId: string,
    work: (tx: DatabaseTransaction, cartId: string) => Promise<T>,
  ) {
    return this.db.transaction(async (tx) => {
      const { id } = await this.ensureAndLockCart(tx, userId);
      return work(tx, id);
    });
  }

  async lockCustomerCart(
    tx: DatabaseTransaction,
    userId: string,
  ): Promise<CartSnapshot> {
    const cart = await this.ensureAndLockCart(tx, userId);
    const lines = await this.lines(tx, cart.id);
    return { id: cart.id, revision: cart.revision, lines };
  }

  async readCustomerCart(
    executor: DatabaseExecutor,
    userId: string,
  ): Promise<CartSnapshot | null> {
    const [cart] = await executor
      .select({ id: carts.id, revision: carts.revision })
      .from(carts)
      .where(eq(carts.userId, userId));
    if (!cart) return null;
    const lines = await this.lines(executor, cart.id);
    return { id: cart.id, revision: cart.revision, lines };
  }

  async clearLockedCart(tx: DatabaseTransaction, cartId: string) {
    return this.remove(tx, cartId);
  }

  lines(executor: DatabaseExecutor, id: string) {
    return executor
      .select({
        id: cartItems.id,
        productId: cartItems.productId,
        quantity: cartItems.quantity,
        slot: cartItems.slot,
      })
      .from(cartItems)
      .where(eq(cartItems.cartId, id))
      .orderBy(cartItems.slot);
  }

  async put(
    tx: DatabaseTransaction,
    cartId: string,
    productId: string,
    quantity: number,
    slot: number,
  ) {
    await tx
      .insert(cartItems)
      .values({ id: randomUUID(), cartId, productId, quantity, slot })
      .onConflictDoUpdate({
        target: [cartItems.cartId, cartItems.productId],
        set: { quantity, updatedAt: new Date() },
      });
    await this.touch(tx, cartId);
  }

  async remove(tx: DatabaseTransaction, cartId: string, productId?: string) {
    const deleted = await tx
      .delete(cartItems)
      .where(
        and(
          eq(cartItems.cartId, cartId),
          productId ? eq(cartItems.productId, productId) : undefined,
        ),
      )
      .returning({ id: cartItems.id });
    if (deleted.length) await this.touch(tx, cartId);
    return deleted.length > 0;
  }

  private async ensureAndLockCart(tx: DatabaseTransaction, userId: string) {
    // Select FOR UPDATE first to avoid speculative ON CONFLICT inserts on existing carts.
    const [existing] = await tx
      .select({ id: carts.id, revision: carts.revision })
      .from(carts)
      .where(eq(carts.userId, userId))
      .for('update');
    if (existing) return existing;

    await tx
      .insert(carts)
      .values({ id: randomUUID(), userId })
      .onConflictDoNothing({ target: carts.userId });
    const [cart] = await tx
      .select({ id: carts.id, revision: carts.revision })
      .from(carts)
      .where(eq(carts.userId, userId))
      .for('update');
    if (!cart) throw new Error('Current cart unavailable');
    return cart;
  }

  private async touch(tx: DatabaseTransaction, id: string) {
    const [updated] = await tx
      .update(carts)
      .set({
        updatedAt: new Date(),
        revision: sql`${carts.revision} + 1`,
      })
      .where(and(eq(carts.id, id), lt(carts.revision, MAX_CART_REVISION)))
      .returning({ id: carts.id });
    if (!updated) throw new RangeError('Cart revision limit exceeded');
  }
}
