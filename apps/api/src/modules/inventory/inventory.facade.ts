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
import {
  SPAN,
  Traced,
} from '../../infrastructure/observability/telemetry.tracing.js';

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

  @Traced(
    SPAN.inventoryReserve,
    (_tx: DatabaseTransaction, input: ReserveBatchInput) => ({
      'orderflow.checkout.id': input.checkoutId,
      'orderflow.inventory.lines': input.items.length,
    }),
  )
  reserveForCheckout(tx: DatabaseTransaction, input: ReserveBatchInput) {
    return this.repository.reserveForCheckout(tx, input);
  }

  @Traced(
    SPAN.inventoryRelease,
    (_tx: DatabaseTransaction, checkoutId: string) => ({
      'orderflow.checkout.id': checkoutId,
    }),
  )
  releaseForCheckout(
    tx: DatabaseTransaction,
    checkoutId: string,
    actorUserId: string | null = null,
  ) {
    return this.repository.releaseForCheckout(tx, checkoutId, actorUserId);
  }

  @Traced(
    SPAN.inventoryConsume,
    (_tx: DatabaseTransaction, checkoutId: string) => ({
      'orderflow.checkout.id': checkoutId,
    }),
  )
  consumeForCheckout(
    tx: DatabaseTransaction,
    checkoutId: string,
    actorUserId: string | null = null,
  ) {
    return this.repository.consumeForCheckout(tx, checkoutId, actorUserId);
  }
}
