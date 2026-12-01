import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq } from 'drizzle-orm';
import type {
  Database,
  DatabaseTransaction,
} from '../../infrastructure/database/database.types.js';
import { carts, cartItems } from './cart.tables.js';

@Injectable()
export class CartRepository {
  constructor(@InjectDrizzle() private readonly db: Database) {}
  withCart<T>(
    userId: string,
    work: (tx: DatabaseTransaction, cartId: string) => Promise<T>,
  ) {
    return this.db.transaction(async (tx) => {
      await tx
        .insert(carts)
        .values({ id: randomUUID(), userId })
        .onConflictDoNothing({ target: carts.userId });
      // Every cart mutation takes this lock before reading lines or allocating a slot.
      const [cart] = await tx
        .select({ id: carts.id })
        .from(carts)
        .where(eq(carts.userId, userId))
        .for('update');
      if (!cart) throw new Error('Current cart unavailable');
      return work(tx, cart.id);
    });
  }
  lines(tx: DatabaseTransaction, id: string) {
    return tx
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
  private async touch(tx: DatabaseTransaction, id: string) {
    await tx
      .update(carts)
      .set({ updatedAt: new Date() })
      .where(eq(carts.id, id));
  }
}
