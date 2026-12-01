import { Injectable } from '@nestjs/common';
import type {
  DatabaseExecutor,
  DatabaseTransaction,
} from '../../infrastructure/database/database.types.js';
import { CartRepository } from './cart.repository.js';

@Injectable()
export class CartFacade {
  constructor(private readonly repository: CartRepository) {}

  lockForCheckout(tx: DatabaseTransaction, userId: string) {
    return this.repository.lockCustomerCart(tx, userId);
  }

  readSnapshot(executor: DatabaseExecutor, userId: string) {
    return this.repository.readCustomerCart(executor, userId);
  }

  clearInTransaction(tx: DatabaseTransaction, cartId: string) {
    return this.repository.clearLockedCart(tx, cartId);
  }
}
