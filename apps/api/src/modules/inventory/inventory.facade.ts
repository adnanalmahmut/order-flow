import { Injectable } from '@nestjs/common';
import type {
  DatabaseExecutor,
  DatabaseTransaction,
} from '../../infrastructure/database/database.types.js';
import type {
  ReserveBatchInput,
  StockCheckItemInput,
} from './inventory.contract.js';
import { InventoryRepository } from './inventory.repository.js';

@Injectable()
export class InventoryFacade {
  constructor(private readonly repository: InventoryRepository) {}

  available(executor: DatabaseExecutor, productIds: readonly string[]) {
    return this.repository.available(executor, productIds);
  }

  lockAndCheckAvailability(
    tx: DatabaseTransaction,
    items: readonly StockCheckItemInput[],
  ) {
    return this.repository.lockAndCheckAvailability(tx, items);
  }

  reserveForCheckout(tx: DatabaseTransaction, input: ReserveBatchInput) {
    return this.repository.reserveForCheckout(tx, input);
  }

  releaseForCheckout(
    tx: DatabaseTransaction,
    checkoutId: string,
    actorUserId: string | null = null,
  ) {
    return this.repository.releaseForCheckout(tx, checkoutId, actorUserId);
  }

  consumeForCheckout(
    tx: DatabaseTransaction,
    checkoutId: string,
    actorUserId: string | null = null,
  ) {
    return this.repository.consumeForCheckout(tx, checkoutId, actorUserId);
  }
}
