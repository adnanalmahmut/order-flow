import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import type { z } from 'zod';
import type {
  adjustmentSchema,
  inventoryQuery,
  movementQuery,
} from './inventory.schemas.js';
import { InventoryRepository } from './inventory.repository.js';
@Injectable()
export class InventoryService {
  constructor(
    private readonly repo: InventoryRepository,
    private readonly logger: PinoLogger,
  ) {}
  list(org: string, query: z.infer<typeof inventoryQuery>) {
    return this.repo.list(org, query);
  }
  read(org: string, id: string) {
    return this.repo.read(org, id);
  }
  history(org: string, id: string, query: z.infer<typeof movementQuery>) {
    return this.repo.history(org, id, query);
  }
  async adjust(
    org: string,
    id: string,
    actor: string,
    input: z.infer<typeof adjustmentSchema>,
  ) {
    const { result, created } = await this.repo.adjust(org, id, actor, input);
    if (created)
      this.logger.info({
        event: 'inventory_adjusted',
        productId: id,
        movementId: result.id,
        version: result.version,
      });
    return result;
  }
}
