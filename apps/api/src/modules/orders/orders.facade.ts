import { Injectable } from '@nestjs/common';
import type {
  DatabaseExecutor,
  DatabaseTransaction,
} from '../../infrastructure/database/database.types.js';
import type {
  CheckoutTerminalStatus,
  CreatePendingCheckoutInput,
} from './orders.contract.js';
import { OrdersRepository } from './orders.repository.js';

@Injectable()
export class OrdersFacade {
  constructor(private readonly repository: OrdersRepository) {}

  readDatabaseTime(executor: DatabaseExecutor) {
    return this.repository.readDatabaseTime(executor);
  }

  createPendingCheckout(
    tx: DatabaseTransaction,
    input: CreatePendingCheckoutInput,
  ) {
    return this.repository.insertPendingCheckout(tx, input);
  }

  findByIdempotencyKey(
    executor: DatabaseExecutor,
    customerUserId: string,
    idempotencyKey: string,
  ) {
    return this.repository.findByIdempotencyKey(
      executor,
      customerUserId,
      idempotencyKey,
    );
  }

  lockCheckout(tx: DatabaseTransaction, checkoutId: string) {
    return this.repository.lockCheckout(tx, checkoutId);
  }

  observeExpirationBacklog(executor: DatabaseExecutor, cap: number) {
    return this.repository.observeExpirationBacklog(executor, cap);
  }

  lockNextExpiredPending(
    tx: DatabaseTransaction,
    excludeIds: readonly string[] = [],
  ) {
    return this.repository.lockNextExpiredPending(tx, excludeIds);
  }

  readOrderItems(executor: DatabaseExecutor, checkoutId: string) {
    return this.repository.readOrderItems(executor, checkoutId);
  }

  readCheckoutDetail(executor: DatabaseExecutor, checkoutId: string) {
    return this.repository.readCheckoutDetail(executor, checkoutId);
  }

  transitionStatus(
    tx: DatabaseTransaction,
    checkoutId: string,
    toStatus: CheckoutTerminalStatus,
    at: Date,
  ) {
    return this.repository.transitionStatus(tx, checkoutId, toStatus, at);
  }
}
