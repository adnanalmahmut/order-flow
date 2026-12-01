import { Injectable } from '@nestjs/common';
import type { DatabaseExecutor } from '../../infrastructure/database/database.types.js';
import { InventoryRepository } from './inventory.repository.js';
@Injectable()
export class InventoryFacade {
  constructor(private readonly repository: InventoryRepository) {}
  available(executor: DatabaseExecutor, productIds: readonly string[]) {
    return this.repository.available(executor, productIds);
  }
}
